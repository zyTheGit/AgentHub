import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { type AdviseReport, runAdvise } from '../../src/core/advise/index.js';
import { upsertManagedBlock } from '../../src/core/markers.js';
import { addProject, detectProjectStack, getHubPaths, initHub } from '../../src/core/sot/index.js';

async function exists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function runCliJson(argv: string[]): Promise<string> {
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  try {
    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(argv);
    return logs.join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

describe('ahub advise, enhanced stack detection & target inheritance', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-advise-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    delete process.env.AGENT_HUB_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    await initHub({ home: hubHome });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevConfigRoot === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    }
    if (prevHubHome === undefined) {
      delete process.env.AGENT_HUB_HOME;
    } else {
      process.env.AGENT_HUB_HOME = prevHubHome;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('detects Rust/Tauri, pure Python, pure TS with tech signals, and inherits targets.global in addProject', async () => {
    const tauriDir = path.join(tmpRoot, 'desktop-app');
    const pyDir = path.join(tmpRoot, 'py-cli');
    const tsDir = path.join(tmpRoot, 'ts-lib');
    await mkdir(path.join(tauriDir, 'src-tauri'), { recursive: true });
    await mkdir(path.join(pyDir, 'src'), { recursive: true });
    await mkdir(path.join(tsDir, 'src'), { recursive: true });

    await writeFile(
      path.join(tauriDir, 'package.json'),
      JSON.stringify({ name: 'desktop-app', dependencies: { '@tauri-apps/api': '^2.0.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(tauriDir, 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "desktop-app"\n',
      'utf8',
    );
    await writeFile(path.join(pyDir, 'src', 'main.py'), 'print("hello")\n', 'utf8');
    await writeFile(
      path.join(tsDir, 'package.json'),
      JSON.stringify({ name: 'ts-lib', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await writeFile(path.join(tsDir, 'tsconfig.json'), '{"compilerOptions":{}}\n', 'utf8');

    const tauriDetected = await detectProjectStack(tauriDir);
    expect(tauriDetected.hub).toBe('personal');
    expect(tauriDetected.profile).toBe('personal-rust-tauri');
    expect(tauriDetected.confidence).toBe('high');
    expect(tauriDetected.signals.hasTauri).toBe(true);
    expect(tauriDetected.signals.hasRust).toBe(true);
    expect(tauriDetected.signals.hasNode).toBe(true);

    const pyDetected = await detectProjectStack(pyDir);
    expect(pyDetected.profile).toBe('personal-dev');
    expect(pyDetected.confidence).toBe('medium');
    expect(pyDetected.signals.hasPython).toBe(true);
    expect(pyDetected.signals.hasTypeScript).toBe(false);

    const tsDetected = await detectProjectStack(tsDir);
    expect(tsDetected.profile).toBe('personal-dev');
    expect(tsDetected.signals.hasTypeScript).toBe(true);
    expect(tsDetected.signals.hasPython).toBe(false);

    // Narrow global targets to ['agy', 'qoder'] -> addProject inherits instead of all 6 defaults
    const paths = getHubPaths(hubHome);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {},
      }),
      'utf8',
    );

    const added = await addProject(hubHome, { path: tauriDir });
    expect(added.binding.profile).toBe('personal-rust-tauri');
    expect(added.binding.targets).toEqual(['agy', 'qoder']);
  });

  it('detects profile/targets/git_exclude/overlay drift, irrelevant always-on rules, content duplicates without flagging managed blocks, budget overflow & unregistered overlays', async () => {
    const paths = getHubPaths(hubHome);
    const appDir = path.join(tmpRoot, 'my-tauri-app');
    const compDir = path.join(tmpRoot, 'comp-svc');
    await mkdir(path.join(appDir, 'src-tauri'), { recursive: true });
    await mkdir(compDir, { recursive: true });

    await writeFile(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'my-tauri-app', dependencies: { '@tauri-apps/api': '^2.0.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(appDir, 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "my-tauri-app"\n',
      'utf8',
    );
    await writeFile(
      path.join(compDir, 'go.mod'),
      'module github.com/acme-corp/comp-svc\n\ngo 1.23\n',
      'utf8',
    );

    // System rule
    await writeFile(
      path.join(paths.personalDir, 'global', 'rules', '00-core-habits.md'),
      [
        '# 核心研发习惯',
        '',
        '## 1. 凭据与 Git 安全红线',
        '- 严禁在任何代码或配置文件中硬编码内网地址、数据库密码或个人凭证，一律采用环境变量占位符。',
        '- 严禁未经用户明确同意擅自执行 git push 或覆盖远程分支指针。',
        '',
      ].join('\n'),
      'utf8',
    );

    // Profiles: personal-dev has an always-on python-uv.md rule; personal-rust-tauri exists; company-be-java exists
    const devProfDir = path.join(paths.personalDir, 'profiles', 'personal-dev');
    const devRulesDir = path.join(devProfDir, 'rules');
    await mkdir(devRulesDir, { recursive: true });
    const pyRulePath = path.join(devRulesDir, 'python-uv.md');
    await writeFile(
      pyRulePath,
      [
        '# Python 工程规范（uv + pytest）',
        '',
        '- 个人 Python 项目一律使用 uv 管理虚拟环境与依赖锁定，禁止直接调用全局 pip 安装包。',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(devProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'personal-dev', rules: ['python-uv.md'] }),
      'utf8',
    );

    const rustProfDir = path.join(paths.personalDir, 'profiles', 'personal-rust-tauri');
    await mkdir(path.join(rustProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(rustProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'personal-rust-tauri', rules: [] }),
      'utf8',
    );

    const apiProfDir = path.join(paths.companyDir, 'profiles', 'company-api-service');
    await mkdir(path.join(apiProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(apiProfDir, 'profile.yaml'),
      stringifyYaml({
        id: 'company-api-service',
        rules: [],
        detect: { file_contains: [{ file: 'go.mod', contains: 'github.com/acme-corp/' }] },
      }),
      'utf8',
    );

    // Overlay for my-tauri-app diverges from binding.profile & has overlay.md
    const appOverlayDir = path.join(paths.personalDir, 'overlays', 'my-tauri-app');
    await mkdir(appOverlayDir, { recursive: true });
    await writeFile(
      path.join(appOverlayDir, 'overlay.yaml'),
      stringifyYaml({
        name: 'my-tauri-app',
        hub: 'personal',
        profile: 'personal-rust-tauri',
        targets: ['agy', 'qoder', 'claude'],
        git_exclude: false,
      }),
      'utf8',
    );
    await writeFile(path.join(appOverlayDir, 'overlay.md'), '# Desktop App\n', 'utf8');

    // Extra unregistered overlay in Hub
    const orphanOverlayDir = path.join(paths.personalDir, 'overlays', 'orphan-tool');
    await mkdir(orphanOverlayDir, { recursive: true });
    await writeFile(
      path.join(orphanOverlayDir, 'overlay.yaml'),
      stringifyYaml({ name: 'orphan-tool', hub: 'personal', profile: 'personal-dev' }),
      'utf8',
    );

    // Handwritten AGENTS.md with BOTH a managed block (must NOT false-positive) AND a duplicate handwritten paragraph + >24KB overflow in compDir
    await writeFile(
      path.join(appDir, 'AGENTS.md'),
      upsertManagedBlock(
        [
          '# 本仓手工说明',
          '',
          '- 严禁在任何代码或配置文件中硬编码内网地址、数据库密码或个人凭证，一律采用环境变量占位符。',
          '',
        ].join('\n'),
        '## [profile] python-uv.md (personal:personal-dev)\n\n旧版托管正文。',
      ),
      'utf8',
    );
    await writeFile(
      path.join(compDir, 'AGENTS.md'),
      `# Hand-written legacy instructions\n\n${'a'.repeat(24_500)}\n`,
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {
          'my-tauri-app': {
            hub: 'personal',
            path: appDir,
            profile: 'personal-dev', // mismatches real Tauri stack AND overlay.yaml
            targets: ['agy', 'qoder', 'claude'], // drifts from global ['agy', 'qoder']
            git_exclude: false,
          },
          'comp-svc': {
            hub: 'company',
            path: compDir,
            profile: 'company-api-service',
            targets: ['agy', 'qoder'],
            git_exclude: false, // company project must warn GIT_EXCLUDE_MISMATCH
          },
        },
      }),
      'utf8',
    );

    // 1. Run advise on appDir directly with personal-dev profile first by targeting a dedicated test, or inspect findings
    // Notice my-tauri-app overlay.yaml specifies profile: personal-rust-tauri while binding says personal-dev, so overlay divergence triggers.
    const report = await runAdvise(hubHome);
    const appAdvice = report.projects.find((p) => p.name === 'my-tauri-app');
    const compAdvice = report.projects.find((p) => p.name === 'comp-svc');
    expect(appAdvice).toBeDefined();
    expect(compAdvice).toBeDefined();

    const appCodes = new Set(appAdvice?.findings.map((f) => f.code));
    expect(appCodes.has('TARGETS_DRIFT')).toBe(true);
    expect(appCodes.has('OVERLAY_BINDING_DIVERGENCE')).toBe(true);
    expect(appCodes.has('DUPLICATE_RULE_CONTENT')).toBe(true);
    expect(appAdvice?.duplicates[0]?.rightSource).toBe('手写 AGENTS.md');
    expect(appAdvice?.duplicates[0]?.leftSource).toBe('[System] 00-core-habits.md');
    // Ensure managed block text itself did not trigger duplicate with [System]
    expect(
      appAdvice?.duplicates.some(
        (d) => d.rightSource === '手写 AGENTS.md' && d.rightPreview.includes('旧版托管正文'),
      ),
    ).toBe(false);

    const compCodes = new Set(compAdvice?.findings.map((f) => f.code));
    expect(compCodes.has('GIT_EXCLUDE_MISMATCH')).toBe(true);
    expect(compCodes.has('BUDGET_EXCEEDED')).toBe(true);
    // Default advise strictly respects machine.local.yaml and omits unregisteredOverlays
    expect(report.unregisteredOverlays).toBeUndefined();

    const withOverlays = await runAdvise(hubHome, { includeOverlays: true });
    expect(withOverlays.unregisteredOverlays?.map((o) => o.name)).toContain('orphan-tool');

    // 2. Test PROFILE_MISMATCH & IRRELEVANT_ALWAYS_ON_RULE on pure personal-dev binding (no overlay override)
    await writeFile(
      path.join(appOverlayDir, 'overlay.yaml'),
      stringifyYaml({
        name: 'my-tauri-app',
        hub: 'personal',
        profile: 'personal-dev',
        targets: ['agy', 'qoder'],
      }),
      'utf8',
    );
    const mismatchReport = await runAdvise(hubHome, { target: 'my-tauri-app' });
    const mismatchCodes = new Set(mismatchReport.projects[0]?.findings.map((f) => f.code));
    expect(mismatchCodes.has('PROFILE_MISMATCH')).toBe(true);
    expect(mismatchCodes.has('IRRELEVANT_ALWAYS_ON_RULE')).toBe(true);

    // 3. Converting python-uv.md to activation: scoped eliminates IRRELEVANT_ALWAYS_ON_RULE
    await writeFile(
      pyRulePath,
      [
        '---',
        'activation: scoped',
        'globs:',
        '  - "**/*.py"',
        '---',
        '',
        '# Python 工程规范（uv + pytest）',
        '',
        '- 个人 Python 项目一律使用 uv 管理虚拟环境与依赖锁定，禁止直接调用全局 pip 安装包。',
        '',
      ].join('\n'),
      'utf8',
    );
    const scopedReport = await runAdvise(hubHome, { target: 'my-tauri-app' });
    const scopedCodes = new Set(scopedReport.projects[0]?.findings.map((f) => f.code));
    expect(scopedCodes.has('IRRELEVANT_ALWAYS_ON_RULE')).toBe(false);
  });

  it('analyzes unregistered local directory read-only and outputs valid CLI JSON', async () => {
    const newRepo = path.join(tmpRoot, 'brand-new-tauri');
    await mkdir(path.join(newRepo, 'src-tauri'), { recursive: true });
    await writeFile(
      path.join(newRepo, 'package.json'),
      JSON.stringify({ name: 'brand-new-tauri', dependencies: { '@tauri-apps/cli': '^2.0.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(newRepo, 'src-tauri', 'tauri.conf.json'),
      JSON.stringify({ productName: 'brand-new-tauri' }),
      'utf8',
    );

    const paths = getHubPaths(hubHome);
    const rustProfDir = path.join(paths.personalDir, 'profiles', 'personal-rust-tauri');
    await mkdir(path.join(rustProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(rustProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'personal-rust-tauri', rules: ['rust-tauri.md'] }),
      'utf8',
    );
    await writeFile(
      path.join(rustProfDir, 'rules', 'rust-tauri.md'),
      '# Rust Tauri\n\n- 前后端通信仅通过显式声明的 Command。\n',
      'utf8',
    );

    const beforeMachine = await readFile(paths.machineConfigPath, 'utf8');

    const jsonOut = await runCliJson([
      'node',
      'ahub',
      '--home',
      hubHome,
      'advise',
      newRepo,
      '--json',
    ]);
    const parsed = JSON.parse(jsonOut) as AdviseReport;

    expect(parsed.projects).toHaveLength(1);
    expect(parsed.projects[0]?.registered).toBe(false);
    expect(parsed.projects[0]?.recommended.profile).toBe('personal-rust-tauri');
    expect(parsed.projects[0]?.budget.alwaysOnBytes).toBeGreaterThan(0);
    expect(parsed.projects[0]?.findings.some((f) => f.code === 'UNMANAGED_PROJECT_HINT')).toBe(
      true,
    );

    // Zero writes to machine.local.yaml or target directory
    const afterMachine = await readFile(paths.machineConfigPath, 'utf8');
    expect(afterMachine).toBe(beforeMachine);
    expect(await exists(path.join(newRepo, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(paths.personalDir, 'overlays', 'brand-new-tauri'))).toBe(false);
  });
});

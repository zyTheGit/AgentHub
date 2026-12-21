import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { runDoctorCi } from '../../src/core/doctor/index.js';
import {
  getHubPaths,
  getRepoLocalPaths,
  initGlobalHome,
  resolveProject,
  resolveRepoLocalProject,
} from '../../src/core/sot/index.js';
import { cleanLocalProjections, syncLocalProject, syncProject } from '../../src/core/sync/index.js';
import { RepoConfigSchema } from '../../src/schema/index.js';

async function runCli(argv: string[]): Promise<string[]> {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(' '));
  });
  try {
    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(argv);
    return logs;
  } finally {
    spy.mockRestore();
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('Repo-local .agenthub/ mode, 4-layer composition & ahub doctor --ci', () => {
  let tmpRoot: string;
  let projectDir: string;
  let prevHubHome: string | undefined;
  let prevConfigRoot: string | undefined;
  let prevExitCode: number | string | null | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-repo-local-'));
    projectDir = path.join(tmpRoot, 'my-repo');
    await mkdir(projectDir, { recursive: true });

    prevHubHome = process.env.AGENT_HUB_HOME;
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevExitCode = process.exitCode;
    process.exitCode = undefined;

    // 指向不存在的目录，确保零 Global Home 依赖
    process.env.AGENT_HUB_HOME = path.join(tmpRoot, 'nonexistent-hub-home');
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpRoot, 'nonexistent-config-root');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = prevExitCode;
    if (prevHubHome === undefined) {
      delete process.env.AGENT_HUB_HOME;
    } else {
      process.env.AGENT_HUB_HOME = prevHubHome;
    }
    if (prevConfigRoot === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('validates RepoConfigSchema with BundleSpec fields', () => {
    const parsed = RepoConfigSchema.parse({
      version: 1,
      targets: ['claude', 'cursor'],
      rules: ['00-arch.md'],
      skills: ['tdd'],
      mcp: ['github'],
      settings: { permissions: { allow: ['Bash(npm test*)'] } },
      ignore: ['.local/**'],
    });
    expect(parsed.version).toBe(1);
    expect(parsed.targets).toEqual(['claude', 'cursor']);
    expect(parsed.rules).toEqual(['00-arch.md']);
    expect(parsed.ignore).toEqual(['.local/**']);
  });

  it('runs standalone init -> sync -> doctor --ci with zero Global Home and preserves handwritten AGENTS.md', async () => {
    const handwrittenHeader = '# My Handcrafted Project Guide\n\nKeep this section intact.\n';
    await writeFile(path.join(projectDir, 'AGENTS.md'), handwrittenHeader, 'utf8');

    await runCli(['node', 'ahub', 'init', projectDir, '--targets', 'codex,claude']);

    const localPaths = getRepoLocalPaths(projectDir);
    expect(await exists(localPaths.configPath)).toBe(true);
    expect(await exists(path.join(localPaths.rulesDir, '00-project.md'))).toBe(true);

    const resolved = await resolveRepoLocalProject(projectDir);
    expect(resolved.targets).toEqual(['codex', 'claude']);
    expect(resolved.ruleSegments.map((s) => s.layer)).toEqual(['repo-local']);

    const prevCwd = process.cwd();
    try {
      process.chdir(projectDir);
      await runCli(['node', 'ahub', 'sync']);
      expect(await exists(localPaths.manifestPath)).toBe(true);
      expect(await exists(localPaths.fingerprintsPath)).toBe(true);

      const agentsMd = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
      expect(agentsMd).toContain('# My Handcrafted Project Guide');
      expect(agentsMd).toContain('Keep this section intact.');
      expect(agentsMd).toContain('<!-- BEGIN AGENTHUB -->');
      expect(agentsMd).toContain('<!-- END AGENTHUB -->');

      await runCli(['node', 'ahub', 'doctor', '--ci']);
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('detects manual edits inside managed blocks, rule drift, broken scripts, secrets & 24KB budget in doctor --ci', async () => {
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'vitest' } }),
      'utf8',
    );
    await runCli(['node', 'ahub', 'init', projectDir, '--targets', 'codex']);
    await syncLocalProject(projectDir);

    // 1. 手工篡改 AGENTS.md 托管块内部
    const agentsPath = path.join(projectDir, 'AGENTS.md');
    const originalAgents = await readFile(agentsPath, 'utf8');
    const tampered = originalAgents.replace(
      '<!-- END AGENTHUB -->',
      'tampered-line\n<!-- END AGENTHUB -->',
    );
    await writeFile(agentsPath, tampered, 'utf8');

    const prevCwd = process.cwd();
    try {
      process.chdir(projectDir);
      await runCli(['node', 'ahub', 'doctor', '--ci']);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
      process.chdir(prevCwd);
    }

    const editReport = await runDoctorCi(projectDir);
    expect(editReport.summary.passed).toBe(false);
    expect(editReport.issues.some((i) => i.code === 'CI_MANUAL_EDIT_IN_MANAGED_BLOCK')).toBe(true);

    // 2. 恢复并重新同步，然后测试规则漂移 + broken npm script + secret file + 24KB 门禁
    await writeFile(agentsPath, originalAgents, 'utf8');
    await syncLocalProject(projectDir);

    const localPaths = getRepoLocalPaths(projectDir);
    await writeFile(
      path.join(localPaths.rulesDir, '00-project.md'),
      `# Rules\nRun \`npm run nonexistent-script\` before commit.\n\n${'x'.repeat(25 * 1024)}\n`,
      'utf8',
    );
    await mkdir(path.join(localPaths.skillsDir, 'bad-skill'), { recursive: true });
    await writeFile(path.join(localPaths.skillsDir, 'bad-skill', '.env'), 'SECRET=123\n', 'utf8');

    const driftReport = await runDoctorCi(projectDir);
    expect(driftReport.summary.passed).toBe(false);
    const codes = driftReport.issues.map((i) => i.code);
    expect(codes).toContain('CI_MANAGED_BLOCK_DRIFT');
    expect(codes).toContain('CI_BROKEN_NPM_SCRIPT');
    expect(codes).toContain('CI_SECRET_FILE');
    expect(codes).toContain('CI_CONTEXT_BYTE_LIMIT_EXCEEDED');
  });

  it('runs a meaningful light audit when the repo has no .agenthub/ config', async () => {
    // 无 .agenthub/ 的单仓：不报 CI_CONFIG_INVALID，而是执行通用门禁审计
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'unmanaged-demo', scripts: { test: 'vitest', build: 'tsc' } }),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# Unmanaged Repo\n\nBefore commit, run `npm run nonexistent-script`.\n',
      'utf8',
    );
    await writeFile(path.join(projectDir, '.env'), 'TOKEN=plaintext-secret\n', 'utf8');

    const report = await runDoctorCi(projectDir);
    const codes = report.issues.map((i) => i.code);
    expect(codes).not.toContain('CI_CONFIG_INVALID');
    expect(codes).toContain('CI_REPO_LOCAL_CONFIG_ABSENT');
    expect(codes).toContain('CI_BROKEN_NPM_SCRIPT');
    expect(codes).toContain('CI_SECRET_FILE');
    expect(report.summary.passed).toBe(false);

    // 清理问题后应通过（仅保留 info）
    await rm(path.join(projectDir, '.env'));
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# Unmanaged Repo\n\nBefore commit, run `npm run test`.\n',
      'utf8',
    );
    const clean = await runDoctorCi(projectDir);
    expect(clean.summary.passed).toBe(true);
    expect(clean.issues.every((i) => i.level === 'info')).toBe(true);
  });

  it('does not treat pnpm built-in subcommands as undefined npm scripts but still flags real broken scripts', async () => {
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'unmanaged-demo', scripts: { test: 'vitest', build: 'tsc' } }),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      [
        '# Unmanaged Repo',
        '',
        'Install with `pnpm install`, add tooling with `pnpm add -D foo`,',
        'run ad-hoc commands with `pnpm exec tsc` or `pnpm dlx some-tool`.',
        '',
      ].join('\n'),
      'utf8',
    );

    const builtinsOnly = await runDoctorCi(projectDir);
    expect(builtinsOnly.issues.map((i) => i.code)).not.toContain('CI_BROKEN_NPM_SCRIPT');

    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# Unmanaged Repo\n\nBefore commit, run `npm run missing-script`.\n',
      'utf8',
    );
    const broken = await runDoctorCi(projectDir);
    expect(broken.issues.map((i) => i.code)).toContain('CI_BROKEN_NPM_SCRIPT');
  });

  it('warns on zero-match asset declarations in repo-local doctor --ci', async () => {
    await runCli(['node', 'ahub', 'init', projectDir, '--targets', 'codex']);
    const localPaths = getRepoLocalPaths(projectDir);
    await writeFile(
      path.join(localPaths.rulesDir, '00-project.md'),
      '# Project Rule\nKeep it minimal.\n',
      'utf8',
    );
    await writeFile(
      localPaths.configPath,
      stringifyYaml({
        version: 1,
        targets: ['codex'],
        rules: ['00-project.md', 'missing/*', 'typo-rule.md'],
        skills: ['ghost-skill'],
      }),
      'utf8',
    );
    await syncLocalProject(projectDir);

    const report = await runDoctorCi(projectDir);
    const unmatched = report.issues.filter((i) => i.code === 'ASSET_REF_NO_MATCH');
    expect(unmatched.length).toBeGreaterThan(0);
    expect(unmatched.every((i) => i.level === 'warn')).toBe(true);
    const messages = unmatched.map((i) => i.message).join('\n');
    expect(messages).toContain('missing/*');
    expect(messages).toContain('typo-rule.md');
    expect(messages).toContain('ghost-skill');
    expect(messages).not.toContain('00-project.md');
  });

  it('detaches local projections via ahub detach --local while keeping handwritten content intact', async () => {
    const handwritten = '# Handwritten Intro\n\nCustom notes outside managed block.\n';
    await writeFile(path.join(projectDir, 'AGENTS.md'), handwritten, 'utf8');

    await runCli(['node', 'ahub', 'init', projectDir, '--targets', 'codex']);
    await syncLocalProject(projectDir);

    const localPaths = getRepoLocalPaths(projectDir);
    expect(await exists(localPaths.manifestPath)).toBe(true);

    const prevCwd = process.cwd();
    try {
      process.chdir(projectDir);
      await runCli(['node', 'ahub', 'detach', '--local']);
    } finally {
      process.chdir(prevCwd);
    }

    expect(await exists(localPaths.manifestPath)).toBe(false);
    expect(await exists(localPaths.fingerprintsPath)).toBe(false);

    const afterAgents = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(afterAgents).toContain('# Handwritten Intro');
    expect(afterAgents).toContain('Custom notes outside managed block.');
    expect(afterAgents).not.toContain('<!-- BEGIN AGENTHUB -->');

    // 再验证 cleanLocalProjections 在无 manifest 时幂等返回
    const secondClean = await cleanLocalProjections(projectDir);
    expect(secondClean.removedFiles).toEqual([]);
  });

  it('composes 4 layers orthogonally (System -> Repo-local -> Profile -> Overlay) with git_exclude routing', async () => {
    const homeDir = path.join(tmpRoot, 'hub-home');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);

    await initGlobalHome({ home: homeDir, targets: ['claude', 'codex'] });

    // Layer 0 (Global): 扁平静态资产池新增全局 skill 与全局 MCP
    await mkdir(path.join(homeDir, 'skills', 'sys-skill'), { recursive: true });
    await writeFile(
      path.join(homeDir, 'skills', 'sys-skill', 'SKILL.md'),
      '---\nname: sys-skill\ndescription: global skill\n---\n',
      'utf8',
    );
    const globalPaths = getHubPaths(homeDir);
    await writeFile(
      globalPaths.configPath,
      stringifyYaml({
        version: 1,
        rules: ['core/*'],
        skills: ['sys-skill'],
        mcp: ['sharedMcp'],
      }),
      'utf8',
    );
    await writeFile(
      globalPaths.mcpPath,
      stringifyYaml({
        servers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared-mcp'] },
        },
      }),
      'utf8',
    );

    // Layer 1 (Repo-local): .agenthub/
    await runCli(['node', 'ahub', 'init', projectDir, '--targets', 'claude,codex']);
    const localPaths = getRepoLocalPaths(projectDir);
    await writeFile(
      path.join(localPaths.rulesDir, '00-project.md'),
      '# Repo Local Rule\nShared team baseline.\n',
      'utf8',
    );
    await writeFile(
      localPaths.mcpPath,
      stringifyYaml({
        servers: {
          repoMcp: { command: 'npx', args: ['-y', 'repo-mcp'] },
        },
      }),
      'utf8',
    );
    await writeFile(
      localPaths.configPath,
      stringifyYaml({
        version: 1,
        targets: ['claude', 'codex'],
        rules: ['00-project.md'],
        mcp: ['repoMcp'],
      }),
      'utf8',
    );

    // Layer 2 (单文件 Profile) + Layer 3 (单文件项目补丁 with git_exclude: true)
    await writeFile(
      path.join(globalPaths.rulesDir, '10-ts.md'),
      '# TS Profile Rule\nUse strict TypeScript.\n',
      'utf8',
    );
    await writeFile(
      path.join(globalPaths.profilesDir, 'ts-cli.yaml'),
      stringifyYaml({
        version: 1,
        id: 'ts-cli',
        rules: ['10-ts.md'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(globalPaths.rulesDir, '20-local-only.md'),
      '# Overlay Rule\nMachine-local preference.\n',
      'utf8',
    );
    await writeFile(
      path.join(globalPaths.projectsDir, 'my-repo.yaml'),
      stringifyYaml({
        version: 1,
        name: 'my-repo',
        profile: 'ts-cli',
        git_exclude: true,
        rules: ['20-local-only.md'],
      }),
      'utf8',
    );

    // 注册项目到 machine.yaml 并初始化 .git/info/
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(homeDir, '.local', 'machine.yaml'),
      stringifyYaml({
        version: 1,
        global_targets: ['claude', 'codex'],
        skill_link_mode: 'junction',
        projects: {
          'my-repo': {
            path: projectDir,
            profile: 'ts-cli',
            targets: ['claude', 'codex'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    const resolved = await resolveProject(homeDir, 'my-repo');
    // Layer 0 不内联进项目规则，Layer 1 -> Layer 2 -> Layer 3 顺序合成
    expect(resolved.ruleSegments.map((s) => s.layer)).toEqual(['repo-local', 'profile', 'overlay']);
    expect(resolved.gitExclude).toBe(true);
    expect(Object.keys(resolved.mcpServers)).toEqual(['repoMcp']);

    const syncReport = await syncProject(homeDir, 'my-repo', { userHomeDir: fakeUserHome });
    expect(syncReport.excludeUpdated).toBe(true);
    const excludeContent = await readFile(path.join(projectDir, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeContent).toContain('AGENTS.md');
  });
});

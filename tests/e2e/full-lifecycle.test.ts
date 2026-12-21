import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { runDoctor } from '../../src/core/doctor/index.js';
import { extractManagedBlock } from '../../src/core/markers.js';
import {
  getHubPaths,
  initGlobalHome,
  loadMachineConfig,
  restoreHub,
} from '../../src/core/sot/index.js';
import {
  buildAgyProjectPluginId,
  syncAllProjects,
  syncSystemAndAllProjects,
} from '../../src/core/sync/index.js';

async function exists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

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

describe('AgentHub full lifecycle E2E (flat Global Home)', () => {
  let tempRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let fakeConfigRoot: string;

  let webProjectDir: string;
  let apiProjectDir: string;
  let tsProjectDir: string;

  let prevConfigRootEnv: string | undefined;
  let prevHubHomeEnv: string | undefined;

  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agenthub-e2e-'));
    hubHome = path.join(tempRoot, 'hub');
    fakeUserHome = path.join(tempRoot, 'user-home');
    fakeConfigRoot = path.join(fakeUserHome, '.config', 'agent-hub');

    await mkdir(fakeUserHome, { recursive: true });

    prevConfigRootEnv = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHomeEnv = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = fakeConfigRoot;
    delete process.env.AGENT_HUB_HOME;

    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);

    // 准备 3 个模拟业务/个人项目（含 .git 目录以验证 .git/info/exclude）
    webProjectDir = path.join(tempRoot, 'projects', 'acme-shop-web');
    await mkdir(path.join(webProjectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(webProjectDir, 'package.json'),
      JSON.stringify(
        {
          name: 'acme-shop-web',
          version: '1.0.0',
          scripts: { build: 'next build' },
          dependencies: {
            react: '^19.0.0',
            '@acme/ui-kit': '^2.0.0',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    apiProjectDir = path.join(tempRoot, 'projects', 'acme-order-api');
    await mkdir(path.join(apiProjectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(apiProjectDir, 'go.mod'),
      `module github.com/acme-corp/acme-order-api

go 1.23
`,
      'utf8',
    );

    tsProjectDir = path.join(tempRoot, 'projects', 'personal-ts-app');
    await mkdir(path.join(tsProjectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(tsProjectDir, 'package.json'),
      JSON.stringify(
        {
          name: 'personal-ts-app',
          version: '0.1.0',
          scripts: { build: 'tsc --noEmit' },
          devDependencies: { typescript: '^5.9.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (prevConfigRootEnv === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRootEnv;
    }
    if (prevHubHomeEnv === undefined) {
      delete process.env.AGENT_HUB_HOME;
    } else {
      process.env.AGENT_HUB_HOME = prevHubHomeEnv;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('completes init -> project add (auto-sync) -> sync -> idempotency -> doctor -> restore -> detach', async () => {
    // 1. ahub init --global (flat Global Home)
    const initRes = await initGlobalHome({ home: hubHome });
    expect(initRes.homeDir).toBe(hubHome.replace(/\\/g, '/'));
    expect(await exists(path.join(hubHome, 'config.yaml'))).toBe(true);
    expect(await exists(path.join(hubHome, 'rules', 'core', '00-core-habits.md'))).toBe(true);
    expect(await exists(path.join(hubHome, 'profiles', 'default.yaml'))).toBe(true);
    expect(await exists(path.join(hubHome, 'README.md'))).toBe(true);
    expect(await exists(path.join(hubHome, '.local', 'machine.yaml'))).toBe(true);
    expect(await exists(initRes.bootstrapPath)).toBe(true);

    const paths = getHubPaths(hubHome);
    expect(await exists(path.join(hubHome, 'hubs'))).toBe(false);

    // 扁平统一资产池：规则 / 技能 / MCP
    await writeFile(
      path.join(paths.rulesDir, '10-web.md'),
      '# Web App\n\n- Use unified Design Tokens and route lazy-loading conventions.\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.rulesDir, '10-api.md'),
      '# API Service\n\n- Never concatenate raw SQL strings in Handler layer.\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.rulesDir, '10-ts.md'),
      '# Personal TS Rule\n\n- Prefer strict typing.\n',
      'utf8',
    );
    await mkdir(path.join(paths.skillsDir, 'fe-helper'), { recursive: true });
    await writeFile(
      path.join(paths.skillsDir, 'fe-helper', 'SKILL.md'),
      '---\nname: fe-helper\ndescription: Frontend helper skill\n---\n\n# fe-helper\n',
      'utf8',
    );
    await mkdir(path.join(paths.skillsDir, 'ts-helper'), { recursive: true });
    await writeFile(
      path.join(paths.skillsDir, 'ts-helper', 'SKILL.md'),
      '---\nname: ts-helper\ndescription: TS helper skill\n---\n\n# ts-helper\n',
      'utf8',
    );
    const apiTokenPlaceholder = `\${API_TOKEN}`;
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          context7: {
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
            env: { API_TOKEN: apiTokenPlaceholder },
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    // 单文件扁平 profiles/<id>.yaml
    await writeFile(
      path.join(paths.profilesDir, 'work-web-app.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-web-app',
        description: 'Frontend Web App baseline',
        rules: ['10-web.md'],
        skills: ['fe-helper'],
        mcp: ['context7'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'work-api-service.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-api-service',
        description: 'Backend API service baseline',
        rules: ['10-api.md'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'personal-dev.yaml'),
      stringifyYaml({
        version: 1,
        id: 'personal-dev',
        description: 'General TypeScript dev stack',
        rules: ['10-ts.md'],
        skills: ['ts-helper'],
      }),
      'utf8',
    );

    // 项目补丁：web 项目启用 git_exclude: true
    await writeFile(
      path.join(paths.projectsDir, 'acme-shop-web.yaml'),
      stringifyYaml({
        version: 1,
        name: 'acme-shop-web',
        profile: 'work-web-app',
        git_exclude: true,
      }),
      'utf8',
    );

    // 2. project add via CLI：自动触发首次同步
    const webAddLogs = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'project',
      'add',
      webProjectDir,
      '--profile',
      'work-web-app',
    ]);
    expect(webAddLogs.some((l) => l.includes('成功纳管项目: acme-shop-web'))).toBe(true);
    expect(webAddLogs.some((l) => l.includes('首次同步完成'))).toBe(true);
    expect(await exists(path.join(webProjectDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(paths.stateDir, 'manifests', 'acme-shop-web.json'))).toBe(true);
    expect(await exists(path.join(paths.stateDir, 'snapshots'))).toBe(true);

    const apiAddLogs = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'project',
      'add',
      apiProjectDir,
      '--profile',
      'work-api-service',
    ]);
    expect(apiAddLogs.some((l) => l.includes('成功纳管项目: acme-order-api'))).toBe(true);
    expect(apiAddLogs.some((l) => l.includes('首次同步完成'))).toBe(true);

    const tsAddLogs = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'project',
      'add',
      tsProjectDir,
      '--profile',
      'personal-dev',
    ]);
    expect(tsAddLogs.some((l) => l.includes('成功纳管项目: personal-ts-app'))).toBe(true);

    const addedMachine = await loadMachineConfig(paths.machineConfigPath);
    expect(addedMachine.projects['acme-shop-web']?.profile).toBe('work-web-app');
    expect(addedMachine.projects['acme-order-api']?.profile).toBe('work-api-service');
    expect(addedMachine.projects['personal-ts-app']?.profile).toBe('personal-dev');
    expect(await exists(path.join(paths.projectsDir, 'acme-order-api.yaml'))).toBe(true);
    expect(await exists(path.join(paths.projectsDir, 'personal-ts-app.yaml'))).toBe(true);

    // 3. syncSystemAndAllProjects
    const { systemReport, projectReports: firstSyncReports } = await syncSystemAndAllProjects(
      hubHome,
      { userHomeDir: fakeUserHome },
    );
    expect(systemReport.scope).toBe('global');
    expect(firstSyncReports).toHaveLength(3);

    expect(
      await exists(
        path.join(
          fakeUserHome,
          '.gemini',
          'config',
          'plugins',
          'agenthub-global',
          'rules',
          'AGENTS.md',
        ),
      ),
    ).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder', 'AGENTS.md'))).toBe(true);

    const webPluginId = buildAgyProjectPluginId('global', 'acme-shop-web');
    for (const relPath of [
      'AGENTS.md',
      'CLAUDE.md',
      '.trae/rules/01-10-web.md',
      '.trae/rules/project_rules.md',
      '.mcp.json',
      '.pi/settings.json',
      '.qoder/settings.local.json',
      '.trae/mcp.json',
      '.codex/config.toml',
      `.agents/plugins/${webPluginId}/plugin.json`,
      `.agents/plugins/${webPluginId}/mcp_config.json`,
      '.claude/skills/fe-helper/SKILL.md',
      '.agents/skills/fe-helper/SKILL.md',
      '.qoder/skills/fe-helper/SKILL.md',
    ]) {
      expect(await exists(path.join(webProjectDir, relPath)), `${relPath} should exist`).toBe(true);
    }

    expect(await exists(path.join(webProjectDir, '.claude', 'rules', '01-10-web.md'))).toBe(false);
    expect(await exists(path.join(webProjectDir, '.agents', 'rules', '01-10-web.md'))).toBe(false);
    expect(await exists(path.join(webProjectDir, '.qoder', 'rules', '01-10-web.md'))).toBe(false);

    const webMcpJson = await readFile(path.join(webProjectDir, '.mcp.json'), 'utf8');
    expect(webMcpJson).toContain(apiTokenPlaceholder);
    const agyGlobalMcpPath = path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json');
    if (await exists(agyGlobalMcpPath)) {
      const globalMcp = await readFile(agyGlobalMcpPath, 'utf8');
      expect(globalMcp).not.toContain('context7');
    }

    const webExclude = await readFile(path.join(webProjectDir, '.git', 'info', 'exclude'), 'utf8');
    expect(extractManagedBlock(webExclude, '# BEGIN AGENTHUB', '# END AGENTHUB').found).toBe(true);
    expect(webExclude).toContain('AGENTS.md');

    const tsAgentsMd = await readFile(path.join(tsProjectDir, 'AGENTS.md'), 'utf8');
    expect(tsAgentsMd).toContain('personal-ts-app 项目覆盖规则');
    expect(tsAgentsMd).not.toContain('## [global]');
    expect(tsAgentsMd).not.toContain('Core Habits (Global Baseline)');
    expect(
      await exists(path.join(tsProjectDir, '.claude', 'skills', 'ts-helper', 'SKILL.md')),
    ).toBe(true);

    // 5. Idempotency
    const secondSyncReports = await syncAllProjects(hubHome, { userHomeDir: fakeUserHome });
    for (const report of secondSyncReports) {
      expect(report.writtenFiles).toEqual([]);
      expect(report.excludeUpdated).toBe(false);
    }

    // 6. doctor verification
    const fakeScriptRulePath = path.join(paths.rulesDir, '99-fake-script.md');
    await writeFile(
      fakeScriptRulePath,
      '# Test Gate\n\n- 提交前必须运行 `npm run test`。\n',
      'utf8',
    );
    const personalProfilePath = path.join(paths.profilesDir, 'personal-dev.yaml');
    await writeFile(
      personalProfilePath,
      stringifyYaml({
        version: 1,
        id: 'personal-dev',
        description: 'General TypeScript dev stack',
        rules: ['10-ts.md', '99-fake-script.md'],
        skills: ['ts-helper'],
      }),
      'utf8',
    );
    await syncAllProjects(hubHome, { userHomeDir: fakeUserHome });

    const doctorWithFakeScript = await runDoctor(hubHome, { userHomeDir: fakeUserHome });
    expect(
      doctorWithFakeScript.issues.some(
        (i) => i.code === 'SCRIPT_NOT_FOUND_IN_PACKAGE_JSON' && i.project === 'personal-ts-app',
      ),
    ).toBe(true);

    // 移除虚假引用后重新同步体检
    await rm(fakeScriptRulePath, { force: true });
    await writeFile(
      personalProfilePath,
      stringifyYaml({
        version: 1,
        id: 'personal-dev',
        description: 'General TypeScript dev stack',
        rules: ['10-ts.md'],
        skills: ['ts-helper'],
      }),
      'utf8',
    );
    await syncSystemAndAllProjects(hubHome, { userHomeDir: fakeUserHome });

    const cleanDoctor = await runDoctor(hubHome, { userHomeDir: fakeUserHome });
    expect(cleanDoctor.summary.errors).toBe(0);
    expect(cleanDoctor.summary.passed).toBe(true);
    expect(cleanDoctor.issues.some((i) => i.code === 'SCRIPT_NOT_FOUND_IN_PACKAGE_JSON')).toBe(
      false,
    );
    expect(
      cleanDoctor.issues.some((i) =>
        [
          'SYSTEM_RULES_INLINED',
          'DUPLICATE_ALWAYS_ON_RULES',
          'DUPLICATE_CROSS_LAYER_SKILL',
        ].includes(i.code),
      ),
    ).toBe(false);

    // 7. 模拟换新电脑：清空 .local 后执行 restoreHub + 绑定新机路径 + syncAllProjects 完整恢复
    await rm(paths.localDir, { recursive: true, force: true });
    await rm(path.join(tsProjectDir, 'AGENTS.md'), { force: true });
    await rm(path.join(tsProjectDir, 'CLAUDE.md'), { force: true });
    await rm(path.join(tsProjectDir, '.claude'), { recursive: true, force: true });

    const restoreRes = await restoreHub({ home: hubHome });
    expect(restoreRes.projectCount).toBe(3);
    expect(restoreRes.missingProjectPaths).toHaveLength(3);

    // 模拟新电脑上为恢复出的项目绑定本地物理路径
    const restoredMachine = await loadMachineConfig(paths.machineConfigPath);
    const reboundMachine = {
      ...restoredMachine,
      projects: {
        ...restoredMachine.projects,
        'acme-shop-web': { ...restoredMachine.projects['acme-shop-web'], path: webProjectDir },
        'acme-order-api': {
          ...restoredMachine.projects['acme-order-api'],
          path: apiProjectDir,
        },
        'personal-ts-app': { ...restoredMachine.projects['personal-ts-app'], path: tsProjectDir },
      },
    };
    await writeFile(paths.machineConfigPath, stringifyYaml(reboundMachine), 'utf8');

    const restoredSyncReports = await syncAllProjects(hubHome);
    expect(restoredSyncReports).toHaveLength(3);
    expect(await exists(path.join(tsProjectDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(tsProjectDir, 'CLAUDE.md'))).toBe(true);
    expect(
      await exists(path.join(tsProjectDir, '.claude', 'skills', 'ts-helper', 'SKILL.md')),
    ).toBe(true);

    const parsedYaml = parseYaml(await readFile(paths.machineConfigPath, 'utf8')) as {
      projects: Record<string, { path: string }>;
    };
    expect(Object.keys(parsedYaml.projects)).toHaveLength(3);
    expect((await stat(path.join(webProjectDir, 'AGENTS.md'))).isFile()).toBe(true);

    // 8. 验证统一 ahub detach 命令解绑单项目并清理托管产物
    await runCli(['node', 'ahub', '--home', hubHome, 'detach', 'personal-ts-app']);

    const afterDetach = await loadMachineConfig(paths.machineConfigPath);
    expect(afterDetach.projects['personal-ts-app']).toBeUndefined();
    expect(await exists(path.join(tsProjectDir, 'AGENTS.md'))).toBe(false);
  });
});

import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { runDoctor } from '../../src/core/doctor/index.js';
import { extractManagedBlock } from '../../src/core/markers.js';
import {
  addProject,
  getHubPaths,
  initHub,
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

describe('AgentHub full lifecycle E2E', () => {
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

  it('completes init -> project add -> sync -> idempotency -> doctor -> restore -> detach', async () => {
    // 1. hub init (自定义 home)
    const initRes = await initHub({ home: hubHome });
    expect(initRes.homeDir).toBe(hubHome.replace(/\\/g, '/'));
    expect(await exists(path.join(hubHome, 'personal', 'hub.yaml'))).toBe(true);
    expect(await exists(path.join(hubHome, 'company', 'hub.yaml'))).toBe(true);
    expect(await exists(path.join(hubHome, 'README.md'))).toBe(true);
    expect(await exists(path.join(hubHome, 'personal', 'README.md'))).toBe(true);
    expect(await exists(path.join(hubHome, 'company', 'README.md'))).toBe(true);
    expect(await exists(path.join(hubHome, '.local', 'machine.local.yaml'))).toBe(true);
    expect(await exists(initRes.bootstrapPath)).toBe(true);

    const paths = getHubPaths(hubHome);

    // 补充 company profiles、skills 与 MCP 注册表以便完整验证投影链路
    await mkdir(path.join(paths.companyDir, 'profiles', 'company-web-app', 'rules'), {
      recursive: true,
    });
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-web-app', 'profile.yaml'),
      stringifyYaml({
        id: 'company-web-app',
        description: '企业前端 Web 应用规范',
        extends: [],
        rules: [],
        skills: ['fe-helper'],
        mcp: ['company'],
        detect: { dependencies: ['@acme/ui-kit'] },
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-web-app', 'rules', '10-web.md'),
      '# Web App\n\n- 使用统一 Design Tokens 与路由懒加载约定。\n',
      'utf8',
    );

    await mkdir(path.join(paths.companyDir, 'profiles', 'company-api-service', 'rules'), {
      recursive: true,
    });
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-api-service', 'profile.yaml'),
      stringifyYaml({
        id: 'company-api-service',
        description: '企业后端 API 服务规范',
        extends: [],
        rules: [],
        skills: [],
        detect: {
          file_contains: [{ file: 'go.mod', contains: 'github.com/acme-corp/' }],
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-api-service', 'rules', '10-api.md'),
      '# API Service\n\n- Handler 层禁止直接拼接 SQL 语句。\n',
      'utf8',
    );

    await mkdir(path.join(paths.companyDir, 'skills', 'fe-helper'), { recursive: true });
    await writeFile(
      path.join(paths.companyDir, 'skills', 'fe-helper', 'SKILL.md'),
      '---\nname: fe-helper\ndescription: 公司前端辅助技能\n---\n\n# fe-helper\n',
      'utf8',
    );

    await mkdir(path.join(paths.personalDir, 'skills', 'ts-helper'), { recursive: true });
    await writeFile(
      path.join(paths.personalDir, 'skills', 'ts-helper', 'SKILL.md'),
      '---\nname: ts-helper\ndescription: TS 辅助技能\n---\n\n# ts-helper\n',
      'utf8',
    );

    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({
        id: 'personal-dev',
        description: '个人通用开发技术栈',
        extends: ['global'],
        rules: [],
        skills: ['ts-helper'],
      }),
      'utf8',
    );

    const apiTokenPlaceholder = `\${API_TOKEN}`;
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'company.yaml'),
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

    // 2. project add（显式绑定前端 Web / 后端 API / TS 个人项目）
    const addedWeb = await addProject(hubHome, {
      path: webProjectDir,
      hub: 'company',
      profile: 'company-web-app',
    });
    expect(addedWeb.binding.hub).toBe('company');
    expect(addedWeb.binding.profile).toBe('company-web-app');

    const addedApi = await addProject(hubHome, {
      path: apiProjectDir,
      hub: 'company',
      profile: 'company-api-service',
    });
    expect(addedApi.binding.hub).toBe('company');
    expect(addedApi.binding.profile).toBe('company-api-service');

    const addedTs = await addProject(hubHome, {
      path: tsProjectDir,
      hub: 'personal',
      profile: 'personal-dev',
    });
    expect(addedTs.binding.hub).toBe('personal');
    expect(addedTs.binding.profile).toBe('personal-dev');

    // 3. syncSystemAndAllProjects（验证双层零重叠全端产物生成）
    const { systemReport, projectReports: firstSyncReports } = await syncSystemAndAllProjects(
      hubHome,
      { userHomeDir: fakeUserHome },
    );
    expect(systemReport.scope).toBe('global');
    expect(firstSyncReports).toHaveLength(3);

    // 验证系统级规则产物落盘（AGY 独占插件 + Qoder 用户级 AGENTS.md）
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

    // 验证公司前端项目产物（Always-On 单槽位写 AGENTS.md，不向 .claude/.agents/.qoder/rules 复制常驻规则）
    const webPluginId = buildAgyProjectPluginId('company', 'acme-shop-web');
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

    // 验证常驻规则未双写到模块化条件目录
    expect(await exists(path.join(webProjectDir, '.claude', 'rules', '01-10-web.md'))).toBe(false);
    expect(await exists(path.join(webProjectDir, '.agents', 'rules', '01-10-web.md'))).toBe(false);
    expect(await exists(path.join(webProjectDir, '.qoder', 'rules', '01-10-web.md'))).toBe(false);

    // 验证环境变量占位符保留，且公司项目 MCP 绝不泄漏至全局 ~/.gemini/config/mcp_config.json
    const webMcpJson = await readFile(path.join(webProjectDir, '.mcp.json'), 'utf8');
    expect(webMcpJson).toContain(apiTokenPlaceholder);
    const agyGlobalMcpPath = path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json');
    if (await exists(agyGlobalMcpPath)) {
      const globalMcp = await readFile(agyGlobalMcpPath, 'utf8');
      expect(globalMcp).not.toContain('context7');
    }

    // 验证 .git/info/exclude 托管块（company 项目启用，personal 项目未启用）
    const webExclude = await readFile(path.join(webProjectDir, '.git', 'info', 'exclude'), 'utf8');
    expect(extractManagedBlock(webExclude, '# BEGIN AGENTHUB', '# END AGENTHUB').found).toBe(true);
    expect(webExclude).toContain('AGENTS.md');

    // 验证 TS 个人项目包含 overlay 规则，且未重复内联系统级 [global] 规则
    const tsAgentsMd = await readFile(path.join(tsProjectDir, 'AGENTS.md'), 'utf8');
    expect(tsAgentsMd).toContain('personal-ts-app 项目覆盖规则');
    expect(tsAgentsMd).not.toContain('## [global]');
    expect(
      await exists(path.join(tsProjectDir, '.claude', 'skills', 'ts-helper', 'SKILL.md')),
    ).toBe(true);

    // 5. 幂等性验证（二次 syncAllProjects 无多余修改）
    const secondSyncReports = await syncAllProjects(hubHome, { userHomeDir: fakeUserHome });
    for (const report of secondSyncReports) {
      expect(report.writtenFiles).toEqual([]);
      expect(report.excludeUpdated).toBe(false);
    }

    // 6. doctor 验证（检出规则中虚假 npm run test 引用，修正后 0 error 且 0 重复注入）
    const fakeScriptRulePath = path.join(
      paths.personalDir,
      'profiles',
      'personal-dev',
      'rules',
      '99-fake-script.md',
    );
    await writeFile(
      fakeScriptRulePath,
      '# Test Gate\n\n- 提交前必须运行 `npm run test`。\n',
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
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const detachCli = buildCli();
    detachCli.exitOverride();
    await detachCli.parseAsync(['node', 'ahub', '--home', hubHome, 'detach', 'personal-ts-app']);
    logSpy.mockRestore();

    const afterDetach = await loadMachineConfig(paths.machineConfigPath);
    expect(afterDetach.projects['personal-ts-app']).toBeUndefined();
    expect(await exists(path.join(tsProjectDir, 'AGENTS.md'))).toBe(false);
  });
});

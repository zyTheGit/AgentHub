import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import type { AgentHubError } from '../../src/core/errors.js';
import {
  addLearningCard,
  listPendingCards,
  removeLearningCard,
} from '../../src/core/learn/index.js';
import { addProject, getHubPaths, initHub, loadMachineConfig } from '../../src/core/sot/index.js';
import {
  type HubRemoveTarget,
  removeHub,
  SKILL_MANIFEST_FILE,
  syncAllProjects,
  syncGlobal,
  syncProject,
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

function captureHelp(cmd: ReturnType<typeof buildCli>): string {
  let out = '';
  cmd.configureOutput({
    writeOut: (str) => {
      out += str;
    },
  });
  cmd.outputHelp();
  return out;
}

describe('remove commands & cleanup', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let fakeConfigRoot: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-remove-test-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    fakeConfigRoot = path.join(fakeUserHome, '.config', 'agent-hub');
    await mkdir(fakeUserHome, { recursive: true });

    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = fakeConfigRoot;
    delete process.env.AGENT_HUB_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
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

  it('displays remove/rm subcommands and options in CLI help output', () => {
    const program = buildCli();
    const rootHelp = captureHelp(program);
    expect(rootHelp).toContain('remove|rm');
    expect(rootHelp).toContain('ahub remove <项目名> -c');
    expect(rootHelp).toContain('ahub hub remove <hub> -c');
    expect(rootHelp).toContain('ahub learn remove <card-id>');

    const removeCmd = program.commands.find((c) => c.name() === 'remove');
    expect(removeCmd).toBeDefined();
    expect(removeCmd?.aliases()).toContain('rm');
    expect(removeCmd ? captureHelp(removeCmd) : '').toContain('--clean');

    const projectCmd = program.commands.find((c) => c.name() === 'project');
    const projectRemoveCmd = projectCmd?.commands.find((c) => c.name() === 'remove');
    expect(projectCmd ? captureHelp(projectCmd) : '').toContain('remove|rm');
    expect(projectRemoveCmd ? captureHelp(projectRemoveCmd) : '').toContain('--clean');

    const hubCmd = program.commands.find((c) => c.name() === 'hub');
    const hubRemoveCmd = hubCmd?.commands.find((c) => c.name() === 'remove');
    expect(hubCmd ? captureHelp(hubCmd) : '').toContain('remove|rm');
    expect(hubRemoveCmd?.aliases()).toContain('rm');
    const hubRemoveHelp = hubRemoveCmd ? captureHelp(hubRemoveCmd) : '';
    expect(hubRemoveHelp).toContain('--clean');
    expect(hubRemoveHelp).toContain('--dry-run');

    const learnCmd = program.commands.find((c) => c.name() === 'learn');
    const learnRemoveCmd = learnCmd?.commands.find((c) => c.name() === 'remove');
    expect(learnCmd ? captureHelp(learnCmd) : '').toContain('remove|rm');
    expect(learnRemoveCmd?.aliases()).toContain('rm');
    expect(learnRemoveCmd ? captureHelp(learnRemoveCmd) : '').toContain('<card-id>');
  });

  it('top-level ahub remove --clean cleans MCP projections, overlay targets, and fingerprints while preserving user content', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const skillDir = path.join(paths.personalDir, 'skills', 'demo-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo skill\n---\n# Demo\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({
        id: 'personal-dev',
        description: 'personal dev',
        extends: ['global'],
        skills: ['demo-skill'],
        mcp: ['personal'],
      }),
      'utf8',
    );
    await mkdir(path.join(paths.personalDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(paths.personalDir, 'mcp', 'personal.yaml'),
      stringifyYaml({
        servers: {
          managedMcp: {
            command: 'npx',
            args: ['-y', 'managed-mcp'],
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(hubHome, 'custom-targets.yaml'),
      stringifyYaml({
        targets: {
          cursor: {
            description: 'Cursor IDE',
            rules: { single_file: '.cursorrules', dir: '.cursor/rules', ext: '.mdc' },
            mcp: { path: '.cursor/mcp.json', format: 'json_mcp_servers' },
            skills_dir: '.cursor/skills',
          },
        },
      }),
      'utf8',
    );

    const projectDir = path.join(tmpRoot, 'demo-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# User Custom Project Guide\n\nKeep me forever!\n',
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            'user-custom-server': { command: 'user-cmd', args: ['--opt'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await mkdir(path.join(projectDir, '.pi'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.pi', 'settings.json'),
      JSON.stringify({ theme: 'dark' }, null, 2),
      'utf8',
    );
    await mkdir(path.join(projectDir, '.codex'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.codex', 'config.toml'),
      '# User Header\nmodel = "gpt-5"\n\n# User Footer\ntimeout = 60\n',
      'utf8',
    );

    await addProject(hubHome, { path: projectDir, hub: 'personal', profile: 'personal-dev' });

    // overlay.yaml 扩展添加 cursor 自定义目标，而 machine.local.yaml 保持默认 6 端
    const overlayYamlPath = path.join(paths.personalDir, 'overlays', 'demo-app', 'overlay.yaml');
    await writeFile(
      overlayYamlPath,
      stringifyYaml({
        name: 'demo-app',
        hub: 'personal',
        profile: 'personal-dev',
        targets: ['claude', 'codex', 'pi', 'qoder', 'trae', 'cursor'],
        git_exclude: true,
      }),
      'utf8',
    );

    await syncProject(hubHome, 'demo-app');
    const fpPath = path.join(paths.stateDir, 'fingerprints', 'demo-app.json');
    expect(await exists(fpPath)).toBe(true);
    expect(await exists(path.join(projectDir, '.cursorrules'))).toBe(true);
    expect(await exists(path.join(projectDir, '.cursor', 'mcp.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.qoder', 'settings.local.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.trae', 'mcp.json'))).toBe(true);

    const logs = await runCli(['node', 'ahub', '--home', hubHome, 'remove', 'demo-app', '--clean']);
    expect(logs.some((line) => line.includes('解绑项目: demo-app'))).toBe(true);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['demo-app']).toBeUndefined();
    expect(await exists(fpPath)).toBe(false);

    const agentsAfter = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(agentsAfter).toContain('# User Custom Project Guide');
    expect(agentsAfter).toContain('Keep me forever!');
    expect(agentsAfter).not.toContain('BEGIN AGENTHUB');

    const claudeMcpAfter = JSON.parse(
      await readFile(path.join(projectDir, '.mcp.json'), 'utf8'),
    ) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeMcpAfter.mcpServers['user-custom-server']).toBeDefined();
    expect(claudeMcpAfter.mcpServers.managedMcp).toBeUndefined();

    const piAfter = JSON.parse(
      await readFile(path.join(projectDir, '.pi', 'settings.json'), 'utf8'),
    ) as { theme?: string; mcpServers?: unknown };
    expect(piAfter.theme).toBe('dark');
    expect(piAfter.mcpServers).toBeUndefined();

    const codexAfter = await readFile(path.join(projectDir, '.codex', 'config.toml'), 'utf8');
    expect(codexAfter).toContain('model = "gpt-5"');
    expect(codexAfter).toContain('timeout = 60');
    expect(codexAfter).not.toContain('# BEGIN AGENTHUB');

    expect(await exists(path.join(projectDir, '.qoder'))).toBe(false);
    expect(await exists(path.join(projectDir, '.trae'))).toBe(false);
    expect(await exists(path.join(projectDir, '.cursor'))).toBe(false);
    expect(await exists(path.join(projectDir, '.cursorrules'))).toBe(false);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);

    // Hub SoT 资产保持完好
    expect(await exists(overlayYamlPath)).toBe(true);
    expect(await exists(path.join(skillDir, 'SKILL.md'))).toBe(true);
  });

  it('supports removing a project by directory path via ahub remove <path> -c', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const projectDir = path.join(tmpRoot, 'path-target-app');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'path-target-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(hubHome, 'custom-targets.yaml'),
      stringifyYaml({
        targets: {
          windsurf: {
            rules: { single_file: '.windsurfrules' },
          },
        },
      }),
      'utf8',
    );

    await addProject(hubHome, {
      path: projectDir,
      name: 'custom-logical-name',
      hub: 'personal',
      profile: 'personal-dev',
    });
    await writeFile(
      path.join(paths.personalDir, 'overlays', 'custom-logical-name', 'overlay.yaml'),
      stringifyYaml({
        name: 'custom-logical-name',
        hub: 'personal',
        profile: 'personal-dev',
        targets: ['claude', 'windsurf'],
      }),
      'utf8',
    );

    await syncProject(hubHome, 'custom-logical-name');
    expect(await exists(path.join(projectDir, '.windsurfrules'))).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'rm', projectDir, '-c']);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['custom-logical-name']).toBeUndefined();
    expect(await exists(path.join(projectDir, '.windsurfrules'))).toBe(false);
    expect(
      await exists(path.join(paths.stateDir, 'fingerprints', 'custom-logical-name.json')),
    ).toBe(false);
  });

  it('supports ahub remove --purge-overlay to completely clean overlays directory', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projectDir = path.join(tmpRoot, 'purge-overlay-app');
    await mkdir(projectDir, { recursive: true });

    await addProject(hubHome, {
      path: projectDir,
      name: 'purge-app',
      hub: 'personal',
      profile: 'personal-dev',
    });

    const overlayDir = path.join(paths.personalDir, 'overlays', 'purge-app');
    expect(await exists(overlayDir)).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'rm', 'purge-app', '--purge-overlay']);

    expect(await exists(overlayDir)).toBe(false);
  });

  it('hub remove supports dry-run, hub-scoped isolation (company vs personal), safe symlink removal, and hub remove all', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);

    // 准备 personal 技能（在 global/profile.yaml 显式声明，废除盲扫）与全局 MCP（含与 company 同名的 sharedMcp）
    const personalSkillDir = path.join(paths.personalDir, 'skills', 'personal-skill');
    await mkdir(personalSkillDir, { recursive: true });
    await writeFile(
      path.join(personalSkillDir, 'SKILL.md'),
      '---\nname: personal-skill\ndescription: personal\n---\n# Personal\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({
        id: 'global',
        rules: ['00-core-habits'],
        skills: ['personal-skill'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'mcp.yaml'),
      stringifyYaml({
        servers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared-mcp'], enabled: true },
          personalOnlyMcp: { command: 'npx', args: ['-y', 'personal-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // 准备 company 技能、Profile 与 MCP
    const companySkillDir = path.join(paths.companyDir, 'skills', 'company-skill');
    await mkdir(companySkillDir, { recursive: true });
    await writeFile(
      path.join(companySkillDir, 'SKILL.md'),
      '---\nname: company-skill\ndescription: company\n---\n# Company\n',
      'utf8',
    );
    await mkdir(path.join(paths.companyDir, 'profiles', 'company-web-app', 'rules'), {
      recursive: true,
    });
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-web-app', 'profile.yaml'),
      stringifyYaml({
        id: 'company-web-app',
        description: 'company web',
        extends: [],
        skills: ['company-skill'],
        mcp: ['company'],
        detect: { dependencies: ['@acme/ui-kit'] },
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'profiles', 'company-web-app', 'rules', '01-fe.md'),
      '# Company Web Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'company.yaml'),
      stringifyYaml({
        servers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared-mcp'], enabled: true },
          companyOnlyMcp: { command: 'npx', args: ['-y', 'company-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // 准备 1 个 personal 项目与 1 个 company 项目
    const personalProjDir = path.join(tmpRoot, 'personal-app');
    await mkdir(personalProjDir, { recursive: true });
    await writeFile(
      path.join(personalProjDir, 'package.json'),
      JSON.stringify({ name: 'personal-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );

    const companyProjDir = path.join(tmpRoot, 'company-app');
    await mkdir(path.join(companyProjDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(companyProjDir, 'package.json'),
      JSON.stringify({
        name: 'company-app',
        dependencies: { react: '^19.0.0', '@acme/ui-kit': '^2.0.0' },
      }),
      'utf8',
    );

    await addProject(hubHome, { path: personalProjDir, hub: 'personal', profile: 'personal-dev' });
    await addProject(hubHome, { path: companyProjDir, hub: 'company' });

    // 用户手写的全局 MCP 与手工全局 Skill
    const geminiMcpPath = path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json');
    await mkdir(path.dirname(geminiMcpPath), { recursive: true });
    await writeFile(
      geminiMcpPath,
      JSON.stringify({ mcpServers: { userManualMcp: { command: 'custom-bin' } } }, null, 2),
      'utf8',
    );
    const manualGlobalSkill = path.join(fakeUserHome, '.claude', 'skills', 'user-manual-skill');
    await mkdir(manualGlobalSkill, { recursive: true });
    await writeFile(path.join(manualGlobalSkill, 'SKILL.md'), '# Manual Skill\n', 'utf8');

    // 全局同步 + 全项目同步
    await syncGlobal(hubHome);
    await syncAllProjects(hubHome);

    // 在全局 ~/.claude/skills/ 与 ~/.qoder/skills/ 分别模拟 company 软链与 copy-manifest 落盘
    const companyGlobalSymlink = path.join(fakeUserHome, '.claude', 'skills', 'company-skill');
    try {
      await symlink(
        companySkillDir,
        companyGlobalSymlink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      await mkdir(companyGlobalSymlink, { recursive: true });
      await writeFile(
        path.join(companyGlobalSymlink, SKILL_MANIFEST_FILE),
        JSON.stringify({ version: 1, skillName: 'company-skill', sourceDir: companySkillDir }),
        'utf8',
      );
    }

    const companyGlobalCopy = path.join(fakeUserHome, '.qoder', 'skills', 'company-skill');
    await mkdir(companyGlobalCopy, { recursive: true });
    await writeFile(path.join(companyGlobalCopy, 'SKILL.md'), '# Company\n', 'utf8');
    await writeFile(
      path.join(companyGlobalCopy, SKILL_MANIFEST_FILE),
      JSON.stringify({ version: 1, skillName: 'company-skill', sourceDir: companySkillDir }),
      'utf8',
    );

    // 1. Dry-run 不应修改磁盘
    const dryRes = await removeHub(hubHome, 'company', { clean: true, dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.removedProjects).toHaveLength(1);
    expect(dryRes.removedProjects[0]?.name).toBe('company-app');
    expect(dryRes.globalCleanReport?.removedSkillLinks.length).toBeGreaterThanOrEqual(2);
    expect(await exists(path.join(companyProjDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(companyGlobalSymlink)).toBe(true);
    expect(await exists(companyGlobalCopy)).toBe(true);

    // 2. CLI 执行 hub remove company --clean
    await runCli(['node', 'ahub', '--home', hubHome, 'hub', 'remove', 'company', '--clean']);

    const machineAfterCompany = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfterCompany.projects['company-app']).toBeUndefined();
    expect(machineAfterCompany.projects['personal-app']).toBeDefined();

    // company 项目与公司全局产物已清理，SoT 源码完好
    expect(await exists(path.join(companyProjDir, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(companyProjDir, '.mcp.json'))).toBe(false);
    expect(await exists(companyGlobalSymlink)).toBe(false);
    expect(await exists(companyGlobalCopy)).toBe(false);
    expect(await exists(path.join(companySkillDir, 'SKILL.md'))).toBe(true);

    // personal 资产、共享 MCP、用户手动资产与 bootstrap.json 均完好保留
    expect(await exists(path.join(personalProjDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.claude', 'skills', 'personal-skill'))).toBe(true);
    expect(await exists(path.join(manualGlobalSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(fakeConfigRoot, 'bootstrap.json'))).toBe(true);

    const geminiAfterCompany = JSON.parse(await readFile(geminiMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(geminiAfterCompany.mcpServers.companyOnlyMcp).toBeUndefined();
    expect(geminiAfterCompany.mcpServers.sharedMcp).toBeDefined();
    expect(geminiAfterCompany.mcpServers.personalOnlyMcp).toBeDefined();
    expect(geminiAfterCompany.mcpServers.userManualMcp).toBeDefined();

    // 3. CLI 执行 hub rm all --clean
    await runCli(['node', 'ahub', '--home', hubHome, 'hub', 'rm', 'all', '--clean']);

    const machineParsed = parseYaml(await readFile(paths.machineConfigPath, 'utf8')) as {
      projects: Record<string, unknown>;
    };
    expect(Object.keys(machineParsed.projects)).toEqual([]);
    expect(await exists(path.join(personalProjDir, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.claude', 'skills', 'personal-skill'))).toBe(
      false,
    );
    expect(await exists(path.join(paths.stateDir, 'fingerprints', '__global__.json'))).toBe(false);
    expect(await exists(path.join(fakeConfigRoot, 'bootstrap.json'))).toBe(false);

    // 用户手写 MCP 与手工 Skill、双 Hub SoT 目录仍保留
    const geminiAfterAll = JSON.parse(await readFile(geminiMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(geminiAfterAll.mcpServers)).toEqual(['userManualMcp']);
    expect(await exists(path.join(manualGlobalSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(personalSkillDir, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(companySkillDir, 'SKILL.md'))).toBe(true);

    // 4. 非法 target 抛出 INVALID_HUB_TARGET
    await expect(removeHub(hubHome, 'invalid' as HubRemoveTarget)).rejects.toMatchObject({
      code: 'INVALID_HUB_TARGET',
      exitCode: 2,
    } satisfies Partial<AgentHubError>);
  });

  it('ahub learn remove / rm deletes pending cards and guards against missing or invalid IDs', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const card1 = await addLearningCard(hubHome, {
      title: '卡片一',
      trigger: '场景一',
      rule: '规则一',
    });
    const card2 = await addLearningCard(hubHome, {
      title: '卡片二',
      trigger: '场景二',
      rule: '规则二',
    });

    expect(await listPendingCards(hubHome)).toHaveLength(2);

    await runCli(['node', 'ahub', '--home', hubHome, 'learn', 'remove', card1.id]);
    expect(await exists(path.join(paths.pendingDir, `${card1.id}.yaml`))).toBe(false);
    expect((await listPendingCards(hubHome)).map((c) => c.id)).toEqual([card2.id]);

    await runCli(['node', 'ahub', '--home', hubHome, 'learn', 'rm', card2.id]);
    expect(await exists(path.join(paths.pendingDir, `${card2.id}.yaml`))).toBe(false);
    expect(await listPendingCards(hubHome)).toEqual([]);

    await expect(removeLearningCard(hubHome, 'non-existent-card')).rejects.toMatchObject({
      code: 'CARD_NOT_FOUND',
      exitCode: 1,
    } satisfies Partial<AgentHubError>);

    await expect(removeLearningCard(hubHome, '../escape')).rejects.toMatchObject({
      code: 'INVALID_CARD_ID',
      exitCode: 2,
    } satisfies Partial<AgentHubError>);
  });
});

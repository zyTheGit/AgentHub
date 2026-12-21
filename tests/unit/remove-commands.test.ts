import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import type { AgentHubError } from '../../src/core/errors.js';
import {
  addProject,
  getHubPaths,
  initGlobalHome,
  loadMachineConfig,
} from '../../src/core/sot/index.js';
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

async function writeSkill(dir: string, name: string, description = name): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
    'utf8',
  );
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

  it('displays unified detach command and options in CLI help output without legacy remove/learn/advise/template', () => {
    const program = buildCli();
    const rootHelp = captureHelp(program);
    expect(rootHelp).toContain('detach');
    expect(rootHelp).toContain('ahub detach <项目名>');
    expect(rootHelp).toContain('ahub detach --hub <id>');

    const detachCmd = program.commands.find((c) => c.name() === 'detach');
    expect(detachCmd).toBeDefined();
    const detachHelp = detachCmd ? captureHelp(detachCmd) : '';
    expect(detachHelp).toContain('--hub <id>');
    expect(detachHelp).toContain('--dry-run');
    expect(detachHelp).toContain('--purge-overlay');

    expect(program.commands.find((c) => c.name() === 'remove')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'learn')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'advise')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'template')).toBeUndefined();

    const projectCmd = program.commands.find((c) => c.name() === 'project');
    expect(projectCmd?.commands.find((c) => c.name() === 'remove')).toBeUndefined();

    const hubCmd = program.commands.find((c) => c.name() === 'hub');
    expect(hubCmd?.commands.find((c) => c.name() === 'remove')).toBeUndefined();
    expect(hubCmd?.commands.find((c) => c.name() === 'detach')).toBeUndefined();
  });

  it('detach cleans MCP projections, project override targets, and fingerprints while preserving user content', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const skillDir = path.join(paths.skillsDir, 'demo-skill');
    await writeSkill(skillDir, 'demo-skill', 'demo skill');
    await writeFile(
      path.join(paths.profilesDir, 'default.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        description: 'default dev',
        skills: ['demo-skill'],
        mcp: ['managedMcp'],
      }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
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
        version: 1,
        targets: {
          'my-cursor': {
            extends: 'cursor',
            home_root: '~/.my-cursor',
            description: 'Custom Cursor Variant',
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

    await addProject(hubHome, { path: projectDir, profile: 'default' });

    const projectYamlPath = path.join(paths.projectsDir, 'demo-app.yaml');
    await writeFile(
      projectYamlPath,
      stringifyYaml({
        version: 1,
        name: 'demo-app',
        profile: 'default',
        targets: ['claude', 'codex', 'pi', 'qoder', 'trae', 'cursor', 'gemini'],
        git_exclude: true,
      }),
      'utf8',
    );

    await syncProject(hubHome, 'demo-app');
    const fpPath = path.join(paths.stateDir, 'fingerprints', 'demo-app.json');
    expect(await exists(fpPath)).toBe(true);
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(true);
    expect(await exists(path.join(projectDir, '.cursor', 'mcp.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.qoder', 'settings.local.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.trae', 'mcp.json'))).toBe(true);

    const dryLogs = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'detach',
      'demo-app',
      '--dry-run',
    ]);
    expect(dryLogs.some((line) => line.includes('[Dry-Run]'))).toBe(true);
    expect(await exists(fpPath)).toBe(true);

    const logs = await runCli(['node', 'ahub', '--home', hubHome, 'detach', 'demo-app']);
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
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(false);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);

    // 扁平项目补丁文件保持完好
    expect(await exists(projectYamlPath)).toBe(true);
    expect(await exists(path.join(skillDir, 'SKILL.md'))).toBe(true);
  });

  it('supports removing a project by directory path via ahub detach <path>', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const projectDir = path.join(tmpRoot, 'path-target-app');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'path-target-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await addProject(hubHome, {
      path: projectDir,
      name: 'custom-logical-name',
      profile: 'default',
    });
    await writeFile(
      path.join(paths.projectsDir, 'custom-logical-name.yaml'),
      stringifyYaml({
        version: 1,
        name: 'custom-logical-name',
        profile: 'default',
        targets: ['claude', 'gemini'],
      }),
      'utf8',
    );

    await syncProject(hubHome, 'custom-logical-name');
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'detach', projectDir]);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['custom-logical-name']).toBeUndefined();
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(false);
    expect(
      await exists(path.join(paths.stateDir, 'fingerprints', 'custom-logical-name.json')),
    ).toBe(false);
  });

  it('supports ahub detach --purge-overlay to clean the flat project override file', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projectDir = path.join(tmpRoot, 'purge-overlay-app');
    await mkdir(projectDir, { recursive: true });

    await addProject(hubHome, {
      path: projectDir,
      name: 'purge-app',
      profile: 'default',
    });

    const projectFile = path.join(paths.projectsDir, 'purge-app.yaml');
    expect(await exists(projectFile)).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'detach', 'purge-app', '--purge-overlay']);

    expect(await exists(projectFile)).toBe(false);
  });

  it('hub remove supports dry-run, hub-scoped isolation (work vs personal), safe symlink removal, and hub remove all', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const personalDir = path.join(paths.hubsDir, 'personal');
    const workDir = path.join(paths.hubsDir, 'work');
    await mkdir(path.join(personalDir, 'profiles', 'personal-dev'), { recursive: true });
    await writeFile(
      path.join(personalDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      'utf8',
    );
    await mkdir(workDir, { recursive: true });
    await writeFile(
      path.join(workDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'work', isolated: true }),
      'utf8',
    );

    const personalSkillDir = path.join(paths.skillsDir, 'personal-skill');
    await writeSkill(personalSkillDir, 'personal-skill', 'personal');
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: [],
        skills: ['personal-skill'],
      }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared-mcp'], enabled: true },
          personalOnlyMcp: { command: 'npx', args: ['-y', 'personal-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    const workSkillDir = path.join(workDir, 'skills', 'work-skill');
    await writeSkill(workSkillDir, 'work-skill', 'work');
    const rootWorkSkillDir = path.join(paths.skillsDir, 'work-skill');
    await writeSkill(rootWorkSkillDir, 'work-skill', 'work');
    await mkdir(path.join(workDir, 'profiles', 'work-web-app', 'rules'), {
      recursive: true,
    });
    await writeFile(
      path.join(workDir, 'profiles', 'work-web-app', 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-web-app',
        description: 'work web',
        extends: [],
        skills: ['work-skill'],
        mcp: ['work'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(workDir, 'profiles', 'work-web-app', 'rules', '01-fe.md'),
      '# Work Web Rule\n',
      'utf8',
    );
    await mkdir(path.join(workDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(workDir, 'mcp', 'work.yaml'),
      stringifyYaml({
        servers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared-mcp'], enabled: true },
          workOnlyMcp: { command: 'npx', args: ['-y', 'work-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // 扁平 Profile（供 flat sync 使用）
    await writeFile(
      path.join(paths.profilesDir, 'personal-dev.yaml'),
      stringifyYaml({ version: 1, id: 'personal-dev', rules: [] }),
      'utf8',
    );
    await writeFile(path.join(paths.rulesDir, '01-fe.md'), '# Work Web Rule\n', 'utf8');
    await writeFile(
      path.join(paths.profilesDir, 'work-web-app.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-web-app',
        rules: ['01-fe.md'],
        skills: ['work-skill'],
      }),
      'utf8',
    );

    const personalProjDir = path.join(tmpRoot, 'personal-app');
    await mkdir(personalProjDir, { recursive: true });
    await writeFile(
      path.join(personalProjDir, 'package.json'),
      JSON.stringify({ name: 'personal-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );

    const workProjDir = path.join(tmpRoot, 'work-app');
    await mkdir(path.join(workProjDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(workProjDir, 'package.json'),
      JSON.stringify({
        name: 'work-app',
        dependencies: { react: '^19.0.0', '@acme/ui-kit': '^2.0.0' },
      }),
      'utf8',
    );

    // 旧版多 Hub 绑定字段保留给 removeHub/detach --hub（#12 移除前的过渡覆盖）
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['claude', 'codex', 'pi', 'agy', 'qoder', 'trae'],
        skill_link_mode: 'junction',
        projects: {
          'personal-app': {
            hub: 'personal',
            path: personalProjDir,
            profile: 'personal-dev',
            targets: ['claude', 'codex', 'pi', 'agy', 'qoder', 'trae'],
            git_exclude: false,
          },
          'work-app': {
            hub: 'work',
            path: workProjDir,
            profile: 'work-web-app',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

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

    await syncGlobal(hubHome);
    await syncAllProjects(hubHome);

    const workGlobalSymlink = path.join(fakeUserHome, '.claude', 'skills', 'work-skill');
    try {
      await symlink(
        workSkillDir,
        workGlobalSymlink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch {
      await mkdir(workGlobalSymlink, { recursive: true });
      await writeFile(
        path.join(workGlobalSymlink, SKILL_MANIFEST_FILE),
        JSON.stringify({ version: 1, skillName: 'work-skill', sourceDir: workSkillDir }),
        'utf8',
      );
    }

    const workGlobalCopy = path.join(fakeUserHome, '.qoder', 'skills', 'work-skill');
    await mkdir(workGlobalCopy, { recursive: true });
    await writeFile(path.join(workGlobalCopy, 'SKILL.md'), '# Work\n', 'utf8');
    await writeFile(
      path.join(workGlobalCopy, SKILL_MANIFEST_FILE),
      JSON.stringify({ version: 1, skillName: 'work-skill', sourceDir: workSkillDir }),
      'utf8',
    );

    // 1. Dry-run 不应修改磁盘
    const dryRes = await removeHub(hubHome, 'work', { clean: true, dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.removedProjects).toHaveLength(1);
    expect(dryRes.removedProjects[0]?.name).toBe('work-app');
    expect(dryRes.globalCleanReport?.removedSkillLinks.length).toBeGreaterThanOrEqual(2);
    expect(await exists(path.join(workProjDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(workGlobalSymlink)).toBe(true);
    expect(await exists(workGlobalCopy)).toBe(true);

    // 2. CLI 执行 detach --hub work
    await runCli(['node', 'ahub', '--home', hubHome, 'detach', '--hub', 'work']);

    const machineAfterWork = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfterWork.projects['work-app']).toBeUndefined();
    expect(machineAfterWork.projects['personal-app']).toBeDefined();

    // work 项目与全局产物已清理，SoT 源码完好
    expect(await exists(path.join(workProjDir, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(workProjDir, '.mcp.json'))).toBe(false);
    expect(await exists(workGlobalSymlink)).toBe(false);
    expect(await exists(workGlobalCopy)).toBe(false);
    expect(await exists(path.join(workSkillDir, 'SKILL.md'))).toBe(true);

    // personal 资产、共享 MCP、用户手动资产与 bootstrap.json 均完好保留
    expect(await exists(path.join(personalProjDir, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.claude', 'skills', 'personal-skill'))).toBe(true);
    expect(await exists(path.join(manualGlobalSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(fakeConfigRoot, 'bootstrap.json'))).toBe(true);

    const geminiAfterWork = JSON.parse(await readFile(geminiMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(geminiAfterWork.mcpServers.workOnlyMcp).toBeUndefined();
    expect(geminiAfterWork.mcpServers.sharedMcp).toBeDefined();
    expect(geminiAfterWork.mcpServers.personalOnlyMcp).toBeDefined();
    expect(geminiAfterWork.mcpServers.userManualMcp).toBeDefined();

    // 3. CLI 执行 detach --hub all
    await runCli(['node', 'ahub', '--home', hubHome, 'detach', '--hub', 'all']);

    const machineParsed = parseYaml(await readFile(paths.machineConfigPath, 'utf8')) as {
      projects: Record<string, unknown>;
    };
    expect(Object.keys(machineParsed.projects)).toEqual([]);
    expect(await exists(path.join(personalProjDir, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(paths.stateDir, 'fingerprints', '__global__.json'))).toBe(false);
    expect(await exists(path.join(fakeConfigRoot, 'bootstrap.json'))).toBe(false);

    // 用户手写 MCP 与手工 Skill、双 Hub SoT 目录仍保留
    const geminiAfterAll = JSON.parse(await readFile(geminiMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(geminiAfterAll.mcpServers)).toEqual(['userManualMcp']);
    expect(await exists(path.join(manualGlobalSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(personalSkillDir, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(workSkillDir, 'SKILL.md'))).toBe(true);

    // 4. 非法 target 抛出 INVALID_HUB_TARGET
    await expect(removeHub(hubHome, 'not-a-hub' as HubRemoveTarget)).rejects.toMatchObject({
      code: 'INVALID_HUB_TARGET',
      exitCode: 2,
    } satisfies Partial<AgentHubError>);
  });
});

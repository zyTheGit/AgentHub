import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import type { AgentHubError } from '../../src/core/errors.js';
import {
  addProject,
  getHubPaths,
  getRepoLocalPaths,
  initGlobalHome,
  loadMachineConfig,
} from '../../src/core/sot/index.js';
import {
  getManifestPath,
  listSnapshots,
  syncLocalProject,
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

async function writeSkill(dir: string, name: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`,
    'utf8',
  );
}

describe('ahub detach: manifest-precise surgical removal, dry-run & revert', () => {
  let tmpRoot: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-detach-'));
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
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

  it('detaches managed blocks, JSON keys/sets and skill links while preserving all handwritten content, supports dry-run and byte-level revert', async () => {
    const home = path.join(tmpRoot, 'home');
    await initGlobalHome({ home, targets: ['claude', 'cursor', 'codex', 'agy'] });
    const paths = getHubPaths(home);

    await writeSkill(path.join(paths.skillsDir, 'detach-skill'), 'detach-skill');
    await writeFile(
      path.join(paths.rulesDir, '10-base.md'),
      '# Base Rule\nManaged rule body.\n',
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          'managed-mcp': { command: 'npx', args: ['-y', 'managed-mcp'], enabled: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'default.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        rules: ['10-base.md'],
        skills: ['detach-skill'],
        mcp: ['managed-mcp'],
        settings: {
          permissions: {
            allow: ['Bash(managed-cmd *)'],
            ask: ['Bash(managed-ask *)'],
          },
          hooks: {
            PreToolUse: ['managed-hook'],
          },
        },
        ignore: ['.managed-cache/**'],
      }),
      'utf8',
    );

    const projectDir = path.join(tmpRoot, 'detach-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'detach-app' }),
      'utf8',
    );
    const handwrittenAgents = '# Handwritten Project Guide\n\nKeep every handwritten line.\n';
    await writeFile(path.join(projectDir, 'AGENTS.md'), handwrittenAgents, 'utf8');
    await mkdir(path.join(projectDir, '.claude'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          env: { USER_ENV: 'keep-me' },
          model: 'claude-sonnet-4',
          permissions: { allow: ['Bash(user-cmd)'] },
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            'private-server': { command: 'node', args: ['private.js'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.cursorignore'),
      '# user cursorignore\nnode_modules/\n',
      'utf8',
    );

    await writeFile(
      path.join(paths.projectsDir, 'detach-app.yaml'),
      stringifyYaml({
        version: 1,
        name: 'detach-app',
        profile: 'default',
        targets: ['claude', 'cursor', 'codex', 'agy'],
        git_exclude: false,
      }),
      'utf8',
    );
    await addProject(home, {
      path: projectDir,
      name: 'detach-app',
      profile: 'default',
      gitExclude: false,
    });

    await syncProject(home, 'detach-app', { userHomeDir: fakeUserHome });

    const agentsPath = path.join(projectDir, 'AGENTS.md');
    const settingsPath = path.join(projectDir, '.claude', 'settings.json');
    const mcpPath = path.join(projectDir, '.mcp.json');
    const cursorIgnorePath = path.join(projectDir, '.cursorignore');
    const skillLinkPath = path.join(projectDir, '.claude', 'skills', 'detach-skill');
    const manifestPath = getManifestPath(home, 'project', 'detach-app');
    const fingerprintPath = path.join(paths.stateDir, 'fingerprints', 'detach-app.json');

    // 同步后：托管块与手写内容共存，纯托管文件/链接存在
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
    expect(await exists(skillLinkPath)).toBe(true);
    expect(await exists(fingerprintPath)).toBe(true);
    const syncedSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env: Record<string, string>;
      model: string;
      permissions: { allow: string[]; ask?: string[] };
      hooks?: Record<string, unknown>;
    };
    expect(syncedSettings.permissions.allow).toContain('Bash(user-cmd)');
    expect(syncedSettings.permissions.allow).toContain('Bash(managed-cmd *)');
    expect(syncedSettings.permissions.ask).toContain('Bash(managed-ask *)');
    expect(syncedSettings.hooks?.PreToolUse).toBeDefined();
    const syncedMcp = JSON.parse(await readFile(mcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(syncedMcp.mcpServers['private-server']).toBeDefined();
    expect(syncedMcp.mcpServers['managed-mcp']).toBeDefined();
    expect(await readFile(cursorIgnorePath, 'utf8')).toContain('.managed-cache/**');

    const bytesBeforeDetach = {
      agents: await readFile(agentsPath),
      settings: await readFile(settingsPath),
      mcp: await readFile(mcpPath),
      cursorIgnore: await readFile(cursorIgnorePath),
      machine: await readFile(paths.machineConfigPath),
      manifest: await readFile(manifestPath),
      fingerprint: await readFile(fingerprintPath),
    };
    const snapshotsBefore = await listSnapshots(home);

    // 1. --dry-run 零写盘：不写快照、不改文件/Manifest/machine.yaml
    const dryLogs = await runCli([
      'node',
      'ahub',
      '--home',
      home,
      'detach',
      'detach-app',
      '--dry-run',
    ]);
    expect(dryLogs.some((l) => l.includes('[Dry-Run]'))).toBe(true);
    expect(await readFile(agentsPath)).toEqual(bytesBeforeDetach.agents);
    expect(await readFile(settingsPath)).toEqual(bytesBeforeDetach.settings);
    expect(await readFile(mcpPath)).toEqual(bytesBeforeDetach.mcp);
    expect(await readFile(paths.machineConfigPath)).toEqual(bytesBeforeDetach.machine);
    expect(await readFile(manifestPath)).toEqual(bytesBeforeDetach.manifest);
    expect(await listSnapshots(home)).toHaveLength(snapshotsBefore.length);

    // 2. 真实 detach
    const detachLogs = await runCli(['node', 'ahub', '--home', home, 'detach', 'detach-app']);
    expect(detachLogs.some((l) => l.includes('解绑项目: detach-app'))).toBe(true);
    expect(detachLogs.some((l) => l.includes('projects/detach-app.yaml 已保留'))).toBe(true);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['detach-app']).toBeUndefined();
    expect(await exists(path.join(paths.projectsDir, 'detach-app.yaml'))).toBe(true);
    expect(await exists(manifestPath)).toBe(false);
    expect(await exists(fingerprintPath)).toBe(false);

    // 托管块外手写内容 100% 保留，仅托管内容被剥离
    const agentsAfter = await readFile(agentsPath, 'utf8');
    expect(agentsAfter).toContain('# Handwritten Project Guide');
    expect(agentsAfter).toContain('Keep every handwritten line.');
    expect(agentsAfter).not.toContain('BEGIN AGENTHUB');
    expect(agentsAfter).not.toContain('Managed rule body.');

    const settingsAfter = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      env?: Record<string, string>;
      model?: string;
      permissions?: { allow?: string[]; ask?: string[] };
      hooks?: Record<string, unknown>;
    };
    expect(settingsAfter.env).toEqual({ USER_ENV: 'keep-me' });
    expect(settingsAfter.model).toBe('claude-sonnet-4');
    expect(settingsAfter.permissions?.allow).toEqual(['Bash(user-cmd)']);
    expect(settingsAfter.permissions?.ask).toBeUndefined();
    expect(settingsAfter.hooks).toBeUndefined();

    const mcpAfter = JSON.parse(await readFile(mcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpAfter.mcpServers['private-server']).toBeDefined();
    expect(mcpAfter.mcpServers['managed-mcp']).toBeUndefined();

    const cursorIgnoreAfter = await readFile(cursorIgnorePath, 'utf8');
    expect(cursorIgnoreAfter).toContain('# user cursorignore');
    expect(cursorIgnoreAfter).toContain('node_modules/');
    expect(cursorIgnoreAfter).not.toContain('BEGIN AGENTHUB');
    expect(cursorIgnoreAfter).not.toContain('.managed-cache/**');

    expect(await exists(skillLinkPath)).toBe(false);
    expect(await exists(path.join(paths.skillsDir, 'detach-skill', 'SKILL.md'))).toBe(true);
    // 纯空壳文件自动清理
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);

    const detachSnaps = await listSnapshots(home);
    expect(detachSnaps[0]?.operation).toBe('detach');

    // 3. ahub revert 字节级回滚
    const revertLogs = await runCli(['node', 'ahub', '--home', home, 'revert']);
    expect(revertLogs.some((l) => l.includes('已原子回滚事务'))).toBe(true);
    expect(await readFile(agentsPath)).toEqual(bytesBeforeDetach.agents);
    expect(await readFile(settingsPath)).toEqual(bytesBeforeDetach.settings);
    expect(await readFile(mcpPath)).toEqual(bytesBeforeDetach.mcp);
    expect(await readFile(cursorIgnorePath)).toEqual(bytesBeforeDetach.cursorIgnore);
    expect(await readFile(paths.machineConfigPath)).toEqual(bytesBeforeDetach.machine);
    expect(await readFile(manifestPath)).toEqual(bytesBeforeDetach.manifest);
    expect(await readFile(fingerprintPath)).toEqual(bytesBeforeDetach.fingerprint);
    expect(await exists(skillLinkPath)).toBe(true);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
  });

  it('detaches managed .git/info/exclude block while keeping handwritten exclude entries', async () => {
    const home = path.join(tmpRoot, 'exclude-home');
    await initGlobalHome({ home, targets: ['claude'] });
    const paths = getHubPaths(home);

    const projectDir = path.join(tmpRoot, 'exclude-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'exclude-app' }),
      'utf8',
    );
    const excludePath = path.join(projectDir, '.git', 'info', 'exclude');
    await writeFile(excludePath, '# user exclude\n*.tmp\n', 'utf8');

    await writeFile(
      path.join(paths.projectsDir, 'exclude-app.yaml'),
      stringifyYaml({
        version: 1,
        name: 'exclude-app',
        profile: 'default',
        targets: ['claude'],
        git_exclude: true,
      }),
      'utf8',
    );
    await addProject(home, {
      path: projectDir,
      name: 'exclude-app',
      profile: 'default',
      gitExclude: true,
    });
    await syncProject(home, 'exclude-app', { userHomeDir: fakeUserHome });
    expect(await readFile(excludePath, 'utf8')).toContain('# BEGIN AGENTHUB');
    expect(await readFile(excludePath, 'utf8')).toContain('# user exclude');

    await runCli(['node', 'ahub', '--home', home, 'detach', 'exclude-app']);

    const excludeAfter = await readFile(excludePath, 'utf8');
    expect(excludeAfter).toContain('# user exclude');
    expect(excludeAfter).toContain('*.tmp');
    expect(excludeAfter).not.toContain('# BEGIN AGENTHUB');
  });

  it('detaches repo-local .agenthub/ projections via --local with zero-write dry-run and revert rollback', async () => {
    const projectDir = path.join(tmpRoot, 'local-repo');
    await mkdir(path.join(projectDir, '.agenthub', 'rules'), { recursive: true });
    await mkdir(path.join(projectDir, '.agenthub', 'skills', 'local-skill'), { recursive: true });

    const handwrittenAgents = '# Local Handwritten Guide\nKeep me intact.\n';
    await writeFile(path.join(projectDir, 'AGENTS.md'), handwrittenAgents, 'utf8');
    await mkdir(path.join(projectDir, '.claude'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          env: { LOCAL_USER_ENV: 'keep' },
          model: 'claude-sonnet-4',
          permissions: { allow: ['Bash(user-local)'] },
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'private-server': { command: 'node' } } }, null, 2),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.agenthub', 'skills', 'local-skill', 'SKILL.md'),
      '---\nname: local-skill\ndescription: local skill\n---\n# local\n',
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.agenthub', 'rules', '00-project.md'),
      '# Local Rule\nManaged local body.\n',
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.agenthub', 'mcp.yaml'),
      stringifyYaml({
        servers: { 'local-managed': { command: 'npx', args: ['-y', 'local-managed'] } },
      }),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.agenthub', 'config.yaml'),
      stringifyYaml({
        version: 1,
        targets: ['claude', 'codex'],
        rules: ['00-project.md'],
        skills: ['local-skill'],
        mcp: ['local-managed'],
        settings: { permissions: { allow: ['Bash(local-managed *)'] } },
      }),
      'utf8',
    );

    await syncLocalProject(projectDir, { userHomeDir: fakeUserHome });
    const localPaths = getRepoLocalPaths(projectDir);

    const agentsPath = path.join(projectDir, 'AGENTS.md');
    const settingsPath = path.join(projectDir, '.claude', 'settings.json');
    const mcpPath = path.join(projectDir, '.mcp.json');
    const skillLinkPath = path.join(projectDir, '.claude', 'skills', 'local-skill');
    expect(await exists(localPaths.manifestPath)).toBe(true);
    expect(await exists(localPaths.fingerprintsPath)).toBe(true);
    expect(await exists(skillLinkPath)).toBe(true);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(true);

    const bytesBefore = {
      agents: await readFile(agentsPath),
      settings: await readFile(settingsPath),
      mcp: await readFile(mcpPath),
      manifest: await readFile(localPaths.manifestPath),
      fingerprints: await readFile(localPaths.fingerprintsPath),
    };
    expect(await listSnapshots(localPaths.configDir)).toHaveLength(0);

    const prevCwd = process.cwd();
    try {
      process.chdir(projectDir);

      // --dry-run 零写盘
      const dryOut = await runCli(['node', 'ahub', 'detach', '--local', '--dry-run']);
      expect(dryOut.some((l) => l.includes('[Dry-Run]'))).toBe(true);
      expect(await readFile(agentsPath)).toEqual(bytesBefore.agents);
      expect(await readFile(settingsPath)).toEqual(bytesBefore.settings);
      expect(await readFile(localPaths.manifestPath)).toEqual(bytesBefore.manifest);
      expect(await listSnapshots(localPaths.configDir)).toHaveLength(0);

      // 真实 --local detach
      const detachOut = await runCli(['node', 'ahub', 'detach', '--local']);
      expect(detachOut.some((l) => l.includes('已剥离当前仓库 .agenthub/ 托管投影'))).toBe(true);
      expect(await exists(localPaths.manifestPath)).toBe(false);
      expect(await exists(localPaths.fingerprintsPath)).toBe(false);

      const agentsAfter = await readFile(agentsPath, 'utf8');
      expect(agentsAfter).toContain('# Local Handwritten Guide');
      expect(agentsAfter).toContain('Keep me intact.');
      expect(agentsAfter).not.toContain('BEGIN AGENTHUB');
      expect(agentsAfter).not.toContain('Managed local body.');

      const settingsAfter = JSON.parse(await readFile(settingsPath, 'utf8')) as {
        env?: Record<string, string>;
        model?: string;
        permissions?: { allow?: string[] };
      };
      expect(settingsAfter.env).toEqual({ LOCAL_USER_ENV: 'keep' });
      expect(settingsAfter.model).toBe('claude-sonnet-4');
      expect(settingsAfter.permissions?.allow).toEqual(['Bash(user-local)']);

      const mcpAfter = JSON.parse(await readFile(mcpPath, 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      expect(mcpAfter.mcpServers['private-server']).toBeDefined();
      expect(mcpAfter.mcpServers['local-managed']).toBeUndefined();
      expect(await exists(skillLinkPath)).toBe(false);
      expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);

      const localSnaps = await listSnapshots(localPaths.configDir);
      expect(localSnaps).toHaveLength(1);
      expect(localSnaps[0]?.operation).toBe('detach');

      // ahub revert 从当前目录 .agenthub 快照回滚
      const revertOut = await runCli(['node', 'ahub', 'revert']);
      expect(revertOut.some((l) => l.includes('已原子回滚事务'))).toBe(true);
      expect(await readFile(agentsPath)).toEqual(bytesBefore.agents);
      expect(await readFile(settingsPath)).toEqual(bytesBefore.settings);
      expect(await readFile(mcpPath)).toEqual(bytesBefore.mcp);
      expect(await readFile(localPaths.manifestPath)).toEqual(bytesBefore.manifest);
      expect(await readFile(localPaths.fingerprintsPath)).toEqual(bytesBefore.fingerprints);
      expect(await exists(skillLinkPath)).toBe(true);
      expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('validates detach usage: project and --local are mutually exclusive and legacy hub options are gone', async () => {
    await expect(runCli(['node', 'ahub', 'detach'])).rejects.toMatchObject({
      code: 'INVALID_USAGE',
      exitCode: 2,
    } satisfies Partial<AgentHubError>);

    await expect(runCli(['node', 'ahub', 'detach', 'my-app', '--local'])).rejects.toMatchObject({
      code: 'INVALID_USAGE',
      exitCode: 2,
    } satisfies Partial<AgentHubError>);

    await expect(
      runCli(['node', 'ahub', 'detach', 'my-app', '--hub', 'work']),
    ).rejects.toThrowError();
    await expect(runCli(['node', 'ahub', 'hub', 'restore'])).rejects.toThrowError();
  });
});

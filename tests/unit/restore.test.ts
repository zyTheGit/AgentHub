import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { AgentHubError } from '../../src/core/errors.js';
import {
  getHubPaths,
  initGlobalHome,
  loadMachineConfig,
  restoreHub,
} from '../../src/core/sot/index.js';
import { syncProject } from '../../src/core/sync/index.js';
import { DEFAULT_TARGETS } from '../../src/schema/index.js';

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function runCli(argv: string[]): Promise<{ logs: string[]; warns: string[] }> {
  const logs: string[] = [];
  const warns: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(' '));
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warns.push(args.map((a) => String(a)).join(' '));
  });
  try {
    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(argv);
    return { logs, warns };
  } finally {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  }
}

describe('ahub restore: rebuild flat Global Home machine state', () => {
  let tmpRoot: string;
  let fakeUserHome: string;
  let configRoot: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;
  let prevToken: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-restore-'));
    fakeUserHome = path.join(tmpRoot, 'user-home');
    configRoot = path.join(fakeUserHome, '.config', 'agent-hub');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    prevToken = process.env.AHUB_TEST_RESTORE_TOKEN;
    process.env.AGENT_HUB_CONFIG_ROOT = configRoot;
    delete process.env.AGENT_HUB_HOME;
    delete process.env.AHUB_TEST_RESTORE_TOKEN;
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
    if (prevToken === undefined) {
      delete process.env.AHUB_TEST_RESTORE_TOKEN;
    } else {
      process.env.AHUB_TEST_RESTORE_TOKEN = prevToken;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('rebuilds bindings from projects/*.yaml on a fresh clone and reports missing paths and MCP env vars with scope', async () => {
    const home = path.join(tmpRoot, 'clone-home');
    await initGlobalHome({ home, targets: ['claude', 'codex'] });
    const paths = getHubPaths(home);

    await writeFile(
      path.join(paths.profilesDir, 'backend.yaml'),
      stringifyYaml({
        version: 1,
        id: 'backend',
        rules: [],
        mcp: ['project-tool'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.projectsDir, 'alpha.yaml'),
      stringifyYaml({
        version: 1,
        name: 'alpha',
        profile: 'backend',
        targets: ['claude'],
        git_exclude: true,
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.projectsDir, 'beta.yaml'),
      stringifyYaml({ version: 1, profile: 'default' }),
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'], mcp: ['sys-tool'] }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          'sys-tool': {
            command: 'npx',
            args: ['-y', 'sys-tool'],
            env: { API_KEY: '${SYS_KEY}' },
            enabled: true,
          },
          'project-tool': {
            command: 'npx',
            args: ['-y', 'project-tool'],
            env: { API_KEY: '${PROJ_KEY}' },
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    await rm(paths.localDir, { recursive: true, force: true });

    const restored = await restoreHub({ home, env: {} });

    expect(restored.homeDir).toBe(home.replace(/\\/g, '/'));
    expect(restored.projectCount).toBe(2);
    expect(restored.rebuiltBindings).toEqual(['alpha', 'beta']);
    expect(restored.missingProjectPaths).toEqual([
      { name: 'alpha', path: '' },
      { name: 'beta', path: '' },
    ]);
    expect(restored.missingEnvVars).toEqual([
      { name: 'PROJ_KEY', serverName: 'project-tool', scope: 'project', projectName: 'alpha' },
      { name: 'SYS_KEY', serverName: 'sys-tool', scope: 'system' },
    ]);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.global_targets).toEqual([...DEFAULT_TARGETS]);
    expect(machine.skill_link_mode).toBe('junction');
    expect(machine.projects['alpha']).toEqual({
      path: '',
      profile: 'backend',
      targets: ['claude'],
      git_exclude: true,
    });
    expect(machine.projects['beta']).toEqual({
      path: '',
      profile: 'default',
      targets: [...DEFAULT_TARGETS],
      git_exclude: false,
    });

    const machineText = await readFile(paths.machineConfigPath, 'utf8');
    expect(machineText).not.toContain('external_hubs');
    expect(machineText).not.toContain('hub:');
    expect(await exists(paths.stateDir)).toBe(true);
    expect(await exists(restored.bootstrapPath)).toBe(true);
    expect(JSON.parse(await readFile(restored.bootstrapPath, 'utf8'))).toEqual({
      home: home.replace(/\\/g, '/'),
    });
  });

  it('preserves existing machine settings/paths/targets and fills only missing binding fields', async () => {
    const home = path.join(tmpRoot, 'existing-home');
    await initGlobalHome({ home, targets: ['claude'] });
    const paths = getHubPaths(home);

    const alphaDir = path.join(tmpRoot, 'existing-alpha').replace(/\\/g, '/');
    const betaDir = path.join(tmpRoot, 'missing-beta').replace(/\\/g, '/');
    await mkdir(alphaDir, { recursive: true });

    await writeFile(
      path.join(paths.projectsDir, 'alpha.yaml'),
      stringifyYaml({ version: 1, profile: 'default', targets: ['qoder'], git_exclude: true }),
      'utf8',
    );
    await writeFile(
      path.join(paths.projectsDir, 'beta.yaml'),
      stringifyYaml({ version: 1, profile: 'default', targets: ['qoder'], git_exclude: true }),
      'utf8',
    );
    await writeFile(
      path.join(paths.projectsDir, 'gamma.yaml'),
      stringifyYaml({ version: 1, profile: 'default', targets: ['codex'], git_exclude: true }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'claude'],
        skill_link_mode: 'copy',
        external_hubs: { legacy: './old' },
        projects: {
          alpha: {
            hub: 'legacy',
            path: alphaDir,
            profile: 'default',
            targets: ['claude'],
            git_exclude: false,
          },
          beta: {
            path: betaDir,
            profile: 'default',
          },
        },
      }),
      'utf8',
    );

    const restored = await restoreHub({ home, env: {} });
    expect(restored.rebuiltBindings).toEqual(['beta', 'gamma']);
    expect(restored.missingProjectPaths).toEqual([
      { name: 'beta', path: betaDir },
      { name: 'gamma', path: '' },
    ]);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.global_targets).toEqual(['agy', 'claude']);
    expect(machine.skill_link_mode).toBe('copy');
    expect(machine.projects['alpha']).toMatchObject({
      path: alphaDir,
      targets: ['claude'],
      git_exclude: false,
    });
    expect(machine.projects['beta']).toMatchObject({
      path: betaDir,
      targets: ['qoder'],
      git_exclude: true,
    });
    expect(machine.projects['gamma']).toMatchObject({
      path: '',
      targets: ['codex'],
      git_exclude: true,
    });

    const machineText = await readFile(paths.machineConfigPath, 'utf8');
    expect(machineText).not.toContain('external_hubs');
    expect(machineText).not.toContain('hub:');
  });

  it('CLI auto-syncs system scope by default and supports --no-sync with clear warnings', async () => {
    const home = path.join(tmpRoot, 'cli-home');
    await initGlobalHome({ home, targets: ['claude'] });
    const paths = getHubPaths(home);
    await writeFile(
      path.join(paths.projectsDir, 'cli-app.yaml'),
      stringifyYaml({ version: 1, profile: 'default' }),
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'], mcp: ['sys-tool'] }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          'sys-tool': {
            command: 'npx',
            args: ['-y', 'sys-tool'],
            env: { TOKEN: '${AHUB_TEST_RESTORE_TOKEN}' },
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    await rm(paths.localDir, { recursive: true, force: true });

    const autoOut = await runCli(['node', 'ahub', '--home', home, 'restore']);
    expect(autoOut.logs.some((l) => l.includes('Global Home 还原成功'))).toBe(true);
    expect(autoOut.logs.some((l) => l.includes('已注册项目数: 1'))).toBe(true);
    expect(autoOut.logs.some((l) => l.includes('已重建本机绑定'))).toBe(true);
    expect(autoOut.logs.some((l) => l.includes('[System] 系统级配置已自动同步'))).toBe(true);
    expect(autoOut.warns.some((l) => l.includes('cli-app'))).toBe(true);
    expect(autoOut.warns.some((l) => l.includes('AHUB_TEST_RESTORE_TOKEN'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.claude', 'CLAUDE.md'))).toBe(true);
    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.projects['cli-app']).toBeDefined();

    await rm(path.join(fakeUserHome, '.qoder'), { recursive: true, force: true });

    // --no-sync：第二台机器/另一组 target 不触碰用户主目录
    const home2 = path.join(tmpRoot, 'cli-home-nosync');
    await initGlobalHome({ home: home2, targets: ['qoder'] });
    const paths2 = getHubPaths(home2);
    await writeFile(
      path.join(paths2.projectsDir, 'no-sync-app.yaml'),
      stringifyYaml({ version: 1, profile: 'default' }),
      'utf8',
    );
    await rm(paths2.localDir, { recursive: true, force: true });

    const noSyncOut = await runCli(['node', 'ahub', '--home', home2, 'restore', '--no-sync']);
    expect(noSyncOut.logs.some((l) => l.includes('Global Home 还原成功'))).toBe(true);
    expect(noSyncOut.logs.some((l) => l.includes('系统级配置已自动同步'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.qoder', 'AGENTS.md'))).toBe(false);
    expect(await exists(paths2.machineConfigPath)).toBe(true);
  });

  it('throws an actionable HUB_NOT_FOUND error when the home has no flat configuration', async () => {
    const emptyHome = path.join(tmpRoot, 'empty-home');
    await mkdir(emptyHome, { recursive: true });
    const err = await restoreHub({ home: emptyHome }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentHubError);
    const hubErr = err as AgentHubError;
    expect(hubErr.code).toBe('HUB_NOT_FOUND');
    expect(hubErr.exitCode).toBe(2);
    expect(hubErr.hint ?? '').toContain('config.yaml');
  });

  it('supports clone -> restore -> bind local path -> sync project closure', async () => {
    const home = path.join(tmpRoot, 'closure-home');
    await initGlobalHome({ home, targets: ['claude'] });
    const paths = getHubPaths(home);
    await writeFile(
      path.join(paths.projectsDir, 'closure-app.yaml'),
      stringifyYaml({
        version: 1,
        profile: 'default',
        inline_rules: '# Closure Inline Rule\nKeep project override.',
      }),
      'utf8',
    );
    await rm(paths.localDir, { recursive: true, force: true });

    await restoreHub({ home, env: {} });
    const projectDir = path.join(tmpRoot, 'closure-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(projectDir, 'AGENTS.md'), '# Handwritten Header\n', 'utf8');

    const machine = await loadMachineConfig(paths.machineConfigPath);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        ...machine,
        projects: {
          ...machine.projects,
          'closure-app': {
            ...machine.projects['closure-app'],
            path: projectDir,
          },
        },
      }),
      'utf8',
    );

    const report = await syncProject(home, 'closure-app', { userHomeDir: fakeUserHome });
    expect(report.scope).toBe('project');
    const agents = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# Handwritten Header');
    expect(agents).toContain('Closure Inline Rule');
  });
});

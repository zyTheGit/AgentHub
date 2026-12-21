import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { AgentHubError } from '../../src/core/errors.js';
import { assertSymlinkInsideHub, initGlobalHome } from '../../src/core/sot/global-init.js';
import { getHubPaths } from '../../src/core/sot/home.js';
import { loadGlobalConfig, loadMachineConfig } from '../../src/core/sot/loader.js';
import { runProcess } from '../../src/infra/shell.js';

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

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function git(args: string[], cwd?: string): Promise<void> {
  const result = await runProcess('git', args, {
    cwd,
    env: { GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
}

async function createSourceRepo(repoDir: string): Promise<void> {
  await git(['init', '-q', '-b', 'main', repoDir]);
  await git(['config', 'user.name', 'AgentHub Test'], repoDir);
  await git(['config', 'user.email', 'test@example.com'], repoDir);

  await mkdir(path.join(repoDir, 'rules'), { recursive: true });
  await mkdir(path.join(repoDir, 'profiles'), { recursive: true });
  await mkdir(path.join(repoDir, 'projects'), { recursive: true });
  await writeFile(
    path.join(repoDir, 'config.yaml'),
    stringifyYaml({ version: 1, description: 'main baseline', rules: ['remote-main.md'] }),
    'utf8',
  );
  await writeFile(path.join(repoDir, 'rules', 'remote-main.md'), '# Remote Main Rule\n', 'utf8');
  await writeFile(path.join(repoDir, 'mcp.yaml'), stringifyYaml({ servers: {} }), 'utf8');
  await writeFile(
    path.join(repoDir, 'profiles', 'base.yaml'),
    stringifyYaml({ version: 1, id: 'base', rules: ['remote-main.md'] }),
    'utf8',
  );
  await writeFile(
    path.join(repoDir, 'projects', 'sample-app.yaml'),
    stringifyYaml({ version: 1, name: 'sample-app', profile: 'base', inline_rules: '- from main' }),
    'utf8',
  );
  await git(['add', '-A'], repoDir);
  await git(['commit', '-qm', 'main baseline'], repoDir);

  await git(['checkout', '-qb', 'flat-hub-test'], repoDir);
  await mkdir(path.join(repoDir, 'agents'), { recursive: true });
  await writeFile(path.join(repoDir, 'agents', 'reviewer.md'), '# Reviewer Agent\n', 'utf8');
  await writeFile(path.join(repoDir, 'rules', 'branch-only.md'), '# Branch Only Rule\n', 'utf8');
  await writeFile(
    path.join(repoDir, 'config.yaml'),
    stringifyYaml({
      version: 1,
      description: 'branch flat baseline',
      rules: ['remote-main.md', 'branch-only.md'],
    }),
    'utf8',
  );
  await git(['add', '-A'], repoDir);
  await git(['commit', '-qm', 'branch flat baseline'], repoDir);
  await git(['checkout', '-q', 'main'], repoDir);
}

describe('Flat Global Home init: skeleton & remote repo sync', () => {
  let tmpRoot: string;
  let fakeUserHome: string;
  let configRoot: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-flat-init-'));
    fakeUserHome = path.join(tmpRoot, 'user-home');
    configRoot = path.join(tmpRoot, 'config-root');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = configRoot;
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

  it('scaffolds the flat skeleton via `ahub init --global` with bootstrap.json', async () => {
    const home = path.join(tmpRoot, 'flat-home');
    const logs = await runCli([
      'node',
      'ahub',
      '-H',
      home,
      'init',
      '--global',
      '--targets',
      'agy,claude',
    ]);
    expect(logs.some((l) => l.includes('Global Home 初始化成功'))).toBe(true);
    expect(logs.some((l) => l.includes('扁平骨架'))).toBe(true);

    const paths = getHubPaths(home);
    expect(await exists(paths.configPath)).toBe(true);
    expect(await exists(path.join(paths.rulesDir, 'core', '00-core-habits.md'))).toBe(true);
    expect(await exists(paths.mcpPath)).toBe(true);
    expect(await exists(path.join(home, 'README.md'))).toBe(true);
    expect(await exists(paths.machineConfigPath)).toBe(true);
    for (const dir of [
      paths.rulesDir,
      paths.skillsDir,
      paths.agentsDir,
      paths.profilesDir,
      paths.projectsDir,
      paths.localDir,
      paths.stateDir,
    ]) {
      expect(await exists(dir)).toBe(true);
    }
    expect(await exists(path.join(home, 'system'))).toBe(false);
    expect(await exists(path.join(home, 'hubs'))).toBe(false);

    const global = await loadGlobalConfig(home);
    expect(global.exists).toBe(true);
    expect(global.config?.version).toBe(1);
    expect(global.config?.rules).toEqual(['core/*']);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.global_targets).toEqual(['agy', 'claude']);
    expect(machine.skill_link_mode).toBe('junction');
    expect(machine.projects).toEqual({});
    const machineText = await readFile(paths.machineConfigPath, 'utf8');
    expect(machineText).not.toContain('external_hubs');
    expect(machineText).not.toContain('hub:');

    const readme = await readFile(path.join(home, 'README.md'), 'utf8');
    expect(readme).toContain('config.yaml');
    expect(readme).toContain('rules/');
    expect(readme).toContain('profiles/<id>.yaml');
    expect(readme).toContain('projects/<name>.yaml');
    expect(readme).not.toContain('system/');
    expect(readme).not.toContain('hubs/');
    expect(readme).not.toContain('isolated');

    const bootstrapPath = path.join(configRoot, 'bootstrap.json');
    expect(await exists(bootstrapPath)).toBe(true);
    const bootstrap = JSON.parse(await readFile(bootstrapPath, 'utf8')) as { home: string };
    expect(bootstrap.home).toBe(home.replace(/\\/g, '/'));
  });

  it('writes bootstrap.json inside the default home when home equals config root', async () => {
    const defaultHome = path.join(tmpRoot, 'default-home');
    process.env.AGENT_HUB_HOME = defaultHome;
    process.env.AGENT_HUB_CONFIG_ROOT = defaultHome;

    const result = await initGlobalHome({ targets: ['claude'] });
    expect(result.homeDir).toBe(defaultHome.replace(/\\/g, '/'));
    expect(result.bootstrapPath.replace(/\\/g, '/')).toBe(
      path.join(defaultHome, 'bootstrap.json').replace(/\\/g, '/'),
    );
    expect(await exists(result.bootstrapPath)).toBe(true);
    expect(result.createdFiles.some((f) => f.endsWith('/config.yaml'))).toBe(true);
  });

  it('keeps existing files without --force and overwrites managed files with --force', async () => {
    const home = path.join(tmpRoot, 'skeleton-force');
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, 'config.yaml'),
      'version: 1\ndescription: custom old\n',
      'utf8',
    );
    await writeFile(path.join(home, 'keep-me.txt'), 'untouched\n', 'utf8');

    const first = await initGlobalHome({ home, targets: ['claude'] });
    expect(first.createdFiles.length).toBeGreaterThan(0);
    expect(first.updatedFiles).toEqual([]);
    expect(await readFile(path.join(home, 'config.yaml'), 'utf8')).toContain('custom old');
    expect(await exists(path.join(getHubPaths(home).rulesDir, 'core', '00-core-habits.md'))).toBe(
      true,
    );

    const forced = await initGlobalHome({ home, force: true, targets: ['claude'] });
    expect(forced.updatedFiles.some((f) => f.endsWith('/config.yaml'))).toBe(true);
    const configAfter = await readFile(path.join(home, 'config.yaml'), 'utf8');
    expect(configAfter).toContain('core/*');
    expect(configAfter).not.toContain('custom old');
    expect(await readFile(path.join(home, 'keep-me.txt'), 'utf8')).toBe('untouched\n');
  });

  it('clones a local git repo on the default branch and completes local state', async () => {
    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    const home = path.join(tmpRoot, 'repo-home');

    const logs = await runCli([
      'node',
      'ahub',
      '-H',
      home,
      'init',
      '--global',
      '--repo',
      repoDir,
      '--targets',
      'claude,agy',
    ]);
    expect(logs.some((l) => l.includes('Global Home 初始化成功'))).toBe(true);
    expect(logs.some((l) => l.includes('远程 Git 仓库'))).toBe(true);

    const paths = getHubPaths(home);
    expect(await exists(path.join(home, '.git'))).toBe(true);
    expect(await exists(path.join(home, 'rules', 'remote-main.md'))).toBe(true);
    expect(await exists(path.join(home, 'profiles', 'base.yaml'))).toBe(true);
    expect(await exists(path.join(home, 'projects', 'sample-app.yaml'))).toBe(true);
    expect(await exists(path.join(home, 'rules', 'branch-only.md'))).toBe(false);
    expect(await readFile(paths.configPath, 'utf8')).toContain('main baseline');

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.global_targets).toEqual(['claude', 'agy']);
    expect(machine.skill_link_mode).toBe('junction');
    expect(machine.projects).toEqual({});
    expect(await exists(paths.stateDir)).toBe(true);

    const bootstrap = JSON.parse(
      await readFile(path.join(configRoot, 'bootstrap.json'), 'utf8'),
    ) as { home: string };
    expect(bootstrap.home).toBe(home.replace(/\\/g, '/'));
  });

  it('clones a specified branch and validates/normalizes an existing repository machine.yaml', async () => {
    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    await git(['checkout', '-q', 'flat-hub-test'], repoDir);
    await mkdir(path.join(repoDir, '.local'), { recursive: true });
    await writeFile(
      path.join(repoDir, '.local', 'machine.yaml'),
      stringifyYaml({
        version: 1,
        global_targets: ['claude'],
        projects: {
          'repo-app': { path: '', profile: 'base', targets: ['claude'], git_exclude: false },
        },
      }),
      'utf8',
    );
    await git(['add', '-f', '.local/machine.yaml'], repoDir);
    await git(['commit', '-qm', 'add local machine template'], repoDir);

    const home = path.join(tmpRoot, 'branch-home');
    const result = await initGlobalHome({
      home,
      repo: repoDir,
      branch: 'flat-hub-test',
    });
    expect(result.source).toBe('repo');
    expect(result.branch).toBe('flat-hub-test');
    expect(result.updatedFiles).toContain(getHubPaths(home).machineConfigPath);

    const configText = await readFile(getHubPaths(home).configPath, 'utf8');
    expect(configText).toContain('branch flat baseline');
    expect(await exists(path.join(home, 'rules', 'branch-only.md'))).toBe(true);
    expect(await exists(path.join(home, 'agents', 'reviewer.md'))).toBe(true);

    const machine = await loadMachineConfig(getHubPaths(home).machineConfigPath);
    expect(machine.global_targets).toEqual(['claude']);
    expect(machine.skill_link_mode).toBe('junction');
    expect(machine.projects['repo-app']?.profile).toBe('base');
    expect(await exists(result.bootstrapPath)).toBe(true);
  });

  it('safely blocks non-empty target without --force with no partial writes', async () => {
    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    const target = path.join(tmpRoot, 'non-empty-target');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'sentinel.txt'), 'keep\n', 'utf8');

    const err = await runCli([
      'node',
      'ahub',
      '-H',
      target,
      'init',
      '--global',
      '--repo',
      repoDir,
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentHubError);
    const hubErr = err as AgentHubError;
    expect(hubErr.code).toBe('TARGET_NOT_EMPTY');
    expect(hubErr.exitCode).not.toBe(0);
    expect(hubErr.hint ?? '').toContain('--force');
    expect(hubErr.message).not.toContain(repoDir);

    expect(await readFile(path.join(target, 'sentinel.txt'), 'utf8')).toBe('keep\n');
    expect(await exists(path.join(target, 'config.yaml'))).toBe(false);
    expect(await exists(path.join(target, '.git'))).toBe(false);
    expect(await exists(path.join(configRoot, 'bootstrap.json'))).toBe(false);
    const leftovers = (await readdir(tmpRoot)).filter((name) => name.startsWith('.ahub-clone-'));
    expect(leftovers).toEqual([]);
  });

  it('allows non-empty target with --force while overwriting same-named files and keeping others', async () => {
    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    const target = path.join(tmpRoot, 'forced-target');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'sentinel.txt'), 'keep\n', 'utf8');
    await writeFile(
      path.join(target, 'config.yaml'),
      'version: 1\ndescription: local old\n',
      'utf8',
    );

    const logs = await runCli([
      'node',
      'ahub',
      '-H',
      target,
      'init',
      '--global',
      '--repo',
      repoDir,
      '--branch',
      'flat-hub-test',
      '--force',
    ]);
    expect(logs.some((l) => l.includes('Global Home 初始化成功'))).toBe(true);
    expect(logs.some((l) => l.includes('分支: flat-hub-test'))).toBe(true);

    const configText = await readFile(path.join(target, 'config.yaml'), 'utf8');
    expect(configText).toContain('branch flat baseline');
    expect(configText).not.toContain('local old');
    expect(await readFile(path.join(target, 'sentinel.txt'), 'utf8')).toBe('keep\n');
    expect(await exists(path.join(target, 'rules', 'branch-only.md'))).toBe(true);
    expect(await exists(path.join(target, '.git'))).toBe(true);
    expect(await exists(getHubPaths(target).machineConfigPath)).toBe(true);
    const leftovers = (await readdir(tmpRoot)).filter((name) => name.startsWith('.ahub-clone-'));
    expect(leftovers).toEqual([]);
  });

  it('fails cleanly on clone failure or invalid repository machine.yaml without partial writes', async () => {
    const missingTarget = path.join(tmpRoot, 'clone-fail-target');
    await expect(
      initGlobalHome({
        home: missingTarget,
        repo: path.join(tmpRoot, 'no-such-repo'),
      }),
    ).rejects.toMatchObject({ code: 'REPO_CLONE_FAILED' });
    expect(await exists(missingTarget)).toBe(false);
    expect(await exists(path.join(configRoot, 'bootstrap.json'))).toBe(false);

    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    const badBranchTarget = path.join(tmpRoot, 'bad-branch-target');
    await expect(
      initGlobalHome({ home: badBranchTarget, repo: repoDir, branch: 'no-such-branch' }),
    ).rejects.toMatchObject({ code: 'REPO_CLONE_FAILED' });
    expect(await exists(badBranchTarget)).toBe(false);

    const invalidMachineRepo = path.join(tmpRoot, 'invalid-machine-repo');
    await git(['init', '-q', '-b', 'main', invalidMachineRepo]);
    await git(['config', 'user.name', 'AgentHub Test'], invalidMachineRepo);
    await git(['config', 'user.email', 'test@example.com'], invalidMachineRepo);
    await mkdir(path.join(invalidMachineRepo, '.local'), { recursive: true });
    await writeFile(
      path.join(invalidMachineRepo, 'config.yaml'),
      stringifyYaml({ version: 1, rules: [] }),
      'utf8',
    );
    await writeFile(
      path.join(invalidMachineRepo, '.local', 'machine.yaml'),
      stringifyYaml({ version: 2, global_targets: 'claude' }),
      'utf8',
    );
    await git(['add', '-A'], invalidMachineRepo);
    await git(['commit', '-qm', 'invalid machine'], invalidMachineRepo);

    const invalidTarget = path.join(tmpRoot, 'invalid-machine-target');
    await expect(
      initGlobalHome({ home: invalidTarget, repo: invalidMachineRepo }),
    ).rejects.toMatchObject({ code: 'MACHINE_CONFIG_INVALID' });
    expect(await exists(path.join(invalidTarget, 'config.yaml'))).toBe(false);
    expect(await exists(path.join(configRoot, 'bootstrap.json'))).toBe(false);
    const leftovers = (await readdir(tmpRoot)).filter((name) => name.startsWith('.ahub-clone-'));
    expect(leftovers).toEqual([]);
  });

  it('rejects --branch without --repo and --repo without --global', async () => {
    await expect(
      initGlobalHome({ home: path.join(tmpRoot, 'x'), branch: 'main' }),
    ).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });

    const repoDir = path.join(tmpRoot, 'source-repo');
    await createSourceRepo(repoDir);
    await expect(
      runCli(['node', 'ahub', 'init', tmpRoot, '--repo', repoDir]),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
  });

  it('rejects symlink targets that escape the hub boundary while accepting in-hub targets', async () => {
    const hubRoot = path.join(tmpRoot, 'hub');
    const linkPath = path.join(hubRoot, 'rules', 'escape-link.md');
    const outsideTarget = path.join(tmpRoot, 'outside-secret.txt');

    await expect(assertSymlinkInsideHub(linkPath, outsideTarget, hubRoot)).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
      exitCode: 1,
      hint: expect.stringContaining('符号链接'),
    });

    const parentEscape = path.join(hubRoot, 'rules', '..', '..', 'outside-secret.txt');
    await expect(assertSymlinkInsideHub(linkPath, parentEscape, hubRoot)).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
    });

    await expect(
      assertSymlinkInsideHub(linkPath, '../safe-link.md', hubRoot),
    ).resolves.toBeUndefined();
  });
});

import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { extractManagedBlock } from '../../src/core/markers.js';
import { getHubPaths, initGlobalHome, loadMachineConfig } from '../../src/core/sot/index.js';
import {
  getManifestPath,
  listSnapshots,
  loadManifest,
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

describe('flat Global Home project closure E2E', () => {
  let tmpRoot: string;
  let home: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-flat-closure-'));
    home = path.join(tmpRoot, 'home');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    delete process.env.AGENT_HUB_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    await initGlobalHome({ home, targets: ['claude', 'codex'] });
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

  async function seedProfile(name: string, rules: string[]): Promise<void> {
    const paths = getHubPaths(home);
    for (const rule of rules) {
      const rulePath = path.join(paths.rulesDir, rule);
      await mkdir(path.dirname(rulePath), { recursive: true });
      await writeFile(rulePath, `# ${rule}\nProfile rule body for ${rule}.\n`, 'utf8');
    }
    await writeFile(
      path.join(paths.profilesDir, `${name}.yaml`),
      stringifyYaml({ version: 1, id: name, rules }),
      'utf8',
    );
  }

  it('auto-syncs on project add, previews with zero-write diff, protects handwritten content, and enforces SHA-256 conflict exit 3', async () => {
    await seedProfile('ts-cli', ['10-ts.md']);
    const projectDir = path.join(tmpRoot, 'apps', 'demo-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo-app' }));
    const preAgents =
      '# Handwritten Project Notes\n\nKeep these lines outside the managed block.\n';
    await writeFile(path.join(projectDir, 'AGENTS.md'), preAgents, 'utf8');
    await writeFile(path.join(projectDir, '.git', 'info', 'exclude'), '# user exclude\n*.tmp\n');

    const paths = getHubPaths(home);
    await writeFile(
      path.join(paths.projectsDir, 'demo-app.yaml'),
      stringifyYaml({
        version: 1,
        name: 'demo-app',
        profile: 'ts-cli',
        targets: ['claude', 'codex'],
        git_exclude: true,
        inline_rules: '# Demo Inline\nOnly this project.',
      }),
      'utf8',
    );

    // 1. project add 自动首次同步：生成托管投影、manifest 与事务快照
    const addLogs = await runCli([
      'node',
      'ahub',
      '--home',
      home,
      'project',
      'add',
      projectDir,
      '--profile',
      'ts-cli',
    ]);
    expect(addLogs.some((l) => l.includes('成功纳管项目: demo-app'))).toBe(true);
    expect(addLogs.some((l) => l.includes('首次同步完成'))).toBe(true);

    const agentsPath = path.join(projectDir, 'AGENTS.md');
    const afterAdd = await readFile(agentsPath, 'utf8');
    const block = extractManagedBlock(afterAdd);
    expect(block.found).toBe(true);
    expect(block.body).toContain('Profile rule body for 10-ts.md.');
    expect(block.body).toContain('# Demo Inline');
    expect(block.before).toContain('# Handwritten Project Notes');
    expect(block.before).toContain('Keep these lines outside the managed block.');
    expect(await exists(getManifestPath(home, 'project', 'demo-app'))).toBe(true);
    expect(await exists(path.join(paths.stateDir, 'snapshots'))).toBe(true);
    expect((await listSnapshots(home)).length).toBeGreaterThanOrEqual(1);
    expect(await loadManifest(getManifestPath(home, 'project', 'demo-app'))).toBeDefined();

    // 2. git_exclude: true 写入 .git/info/exclude 托管块且保留原有手写条目
    const excludeText = await readFile(path.join(projectDir, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeText).toContain('# user exclude\n*.tmp');
    expect(excludeText).toContain('# BEGIN AGENTHUB');
    expect(excludeText).toContain('AGENTS.md');

    // 3. ahub diff 零写盘预览
    const agentsBytesBeforeDiff = await readFile(agentsPath);
    const manifestBeforeDiff = await readFile(getManifestPath(home, 'project', 'demo-app'));
    const diffLogs = await runCli(['node', 'ahub', '--home', home, 'diff', 'demo-app']);
    expect(diffLogs.join('\n')).toContain('无待同步变更');
    expect(await readFile(agentsPath)).toEqual(agentsBytesBeforeDiff);
    expect(await readFile(getManifestPath(home, 'project', 'demo-app'))).toEqual(
      manifestBeforeDiff,
    );

    // 修改 profile 规则后 diff 应展示内存预览且不写盘
    await writeFile(
      path.join(paths.rulesDir, '10-ts.md'),
      '# 10-ts.md\nUpdated profile rule body.\n',
      'utf8',
    );
    const pendingDiffLogs = await runCli(['node', 'ahub', '--home', home, 'diff', 'demo-app']);
    expect(pendingDiffLogs.join('\n')).toContain('Updated profile rule body.');
    expect(await readFile(agentsPath)).toEqual(agentsBytesBeforeDiff);
    expect(await readFile(getManifestPath(home, 'project', 'demo-app'))).toEqual(
      manifestBeforeDiff,
    );

    // 4. 正常 sync 落盘并保留块外手写内容
    await runCli(['node', 'ahub', '--home', home, 'sync', 'demo-app']);
    const synced = await readFile(agentsPath, 'utf8');
    expect(synced).toContain('Updated profile rule body.');
    expect(extractManagedBlock(synced).before).toContain('# Handwritten Project Notes');

    // 5. 手动篡改托管块内部：未 --force 时抛出 CONFLICT（退出码 3）
    const tampered = synced.replace('Updated profile rule body.', 'Tampered by user.');
    await writeFile(agentsPath, tampered, 'utf8');
    await expect(syncProject(home, 'demo-app')).rejects.toMatchObject({
      code: 'CONFLICT',
      exitCode: 3,
    });
    expect(await readFile(agentsPath, 'utf8')).toBe(tampered);

    // --force 覆盖篡改并恢复最新 SoT 内容
    await writeFile(
      path.join(paths.rulesDir, '10-ts.md'),
      '# 10-ts.md\nForced latest rule body.\n',
      'utf8',
    );
    await syncProject(home, 'demo-app', { force: true });
    const forced = await readFile(agentsPath, 'utf8');
    expect(forced).toContain('Forced latest rule body.');
    expect(forced).not.toContain('Tampered by user.');
    expect(extractManagedBlock(forced).before).toContain('# Handwritten Project Notes');
  });

  it('runs adopt -y -> project add auto-sync -> revert end-to-end in flat home mode', async () => {
    await seedProfile('team-stack', ['20-team.md']);
    const projectDir = path.join(tmpRoot, 'legacy-app');
    await mkdir(projectDir, { recursive: true });
    const handwrittenAgents = [
      '# Legacy App',
      '',
      '## Shared Standards',
      '',
      'Always document public APIs.',
      '',
      '## Local Notes',
      '',
      'Port 9000 is reserved.',
      '',
    ].join('\n');
    await writeFile(path.join(projectDir, 'AGENTS.md'), handwrittenAgents, 'utf8');
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            sharedDocs: { command: 'npx', args: ['-y', 'docs-mcp'] },
            privateTool: { command: 'node', args: ['private.js'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1. ahub adopt -y：将手写段无损收编进 .agenthub/，块外保留未选段
    await runCli(['node', 'ahub', 'adopt', projectDir, '--from', 'agents', '-y']);
    expect(await exists(path.join(projectDir, '.agenthub', 'config.yaml'))).toBe(true);
    const afterAdopt = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    const adoptBlock = extractManagedBlock(afterAdopt);
    expect(adoptBlock.found).toBe(true);
    expect(adoptBlock.body).toContain('Always document public APIs.');
    expect(adoptBlock.body).toContain('Port 9000 is reserved.');
    expect(adoptBlock.before).toContain('# Legacy App');
    const adoptedMcp = JSON.parse(await readFile(path.join(projectDir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(adoptedMcp.mcpServers.privateTool).toBeDefined();

    const afterAdoptBytes = await readFile(path.join(projectDir, 'AGENTS.md'));

    // 2. 在扁平中心库中 project add 自动首次同步（Layer 1 repo-local + Layer 2 profile）
    const addLogs = await runCli([
      'node',
      'ahub',
      '--home',
      home,
      'project',
      'add',
      projectDir,
      '--profile',
      'team-stack',
    ]);
    expect(addLogs.some((l) => l.includes('首次同步完成'))).toBe(true);
    const synced = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(synced).toContain('Always document public APIs.');
    expect(synced).toContain('Profile rule body for 20-team.md.');
    expect(synced).toContain('Port 9000 is reserved.');
    expect(extractManagedBlock(synced).before).toContain('# Legacy App');

    // 3. ahub revert 字节级回滚最近一次扁平 home 同步事务
    const revertLogs = await runCli(['node', 'ahub', '--home', home, 'revert']);
    expect(revertLogs.some((l) => l.includes('已原子回滚事务'))).toBe(true);
    expect(await readFile(path.join(projectDir, 'AGENTS.md'))).toEqual(afterAdoptBytes);
    expect(await exists(getManifestPath(home, 'project', 'legacy-app'))).toBe(false);

    // 回滚后可重新同步恢复
    await runCli(['node', 'ahub', '--home', home, 'sync', 'legacy-app']);
    expect(await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8')).toContain(
      'Profile rule body for 20-team.md.',
    );

    // 4. project list 展示扁平绑定信息（无 Hub 列）
    const listLogs = await runCli(['node', 'ahub', '--home', home, 'project', 'list']);
    const listText = listLogs.join('\n');
    expect(listText).toContain('legacy-app');
    expect(listText).toContain('team-stack');
    expect(listText).toContain('claude,codex');
    expect(listText).not.toContain('Hub');
  });

  it('removes the legacy --hub option from project add', () => {
    const program = buildCli();
    const projectCmd = program.commands.find((c) => c.name() === 'project');
    const addCmd = projectCmd?.commands.find((c) => c.name() === 'add');
    expect(addCmd).toBeDefined();
    expect(addCmd?.options.some((o) => o.long === '--hub')).toBe(false);
    expect(addCmd?.options.some((o) => o.long === '--profile')).toBe(true);
  });

  it('rejects project add with a missing profile with a clear error and keeps machine.yaml untouched', async () => {
    const projectDir = path.join(tmpRoot, 'no-profile-app');
    await mkdir(projectDir, { recursive: true });
    await expect(
      runCli([
        'node',
        'ahub',
        '--home',
        home,
        'project',
        'add',
        projectDir,
        '--profile',
        'does-not-exist',
      ]),
    ).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND', exitCode: 2 });
    const machine = await loadMachineConfig(getHubPaths(home).machineConfigPath);
    expect(machine.projects).toEqual({});
  });
});

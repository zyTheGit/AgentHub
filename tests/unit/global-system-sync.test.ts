import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { getHubPaths } from '../../src/core/sot/home.js';
import { initGlobalHome, resolveProject, resolveSystem } from '../../src/core/sot/index.js';
import {
  getManifestPath,
  listSnapshots,
  loadManifest,
  revertSnapshot,
  syncProject,
  syncSystem,
} from '../../src/core/sync/index.js';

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

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => undefined);
  if (!entries) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('flat Global Home Layer 0 resolution and sync', () => {
  let tmpRoot: string;
  let home: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-flat-global-'));
    home = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpRoot, 'config-root');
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

  async function seedFlatLayer0(options: { readonly copySkills?: boolean } = {}): Promise<void> {
    await initGlobalHome({ home, targets: ['qoder', 'claude'] });
    const paths = getHubPaths(home);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['qoder', 'claude'],
        skill_link_mode: options.copySkills === false ? 'junction' : 'copy',
        projects: {},
      }),
      'utf8',
    );
    await mkdir(path.join(paths.rulesDir, 'core'), { recursive: true });
    await mkdir(path.join(paths.rulesDir, 'ts'), { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, 'core', '00-core-habits.md'),
      '# Core Habits\nRead target files before editing.\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.rulesDir, 'ts', 'strict.md'),
      '---\ndescription: TS strict\n---\n# TS Strict\nNever use any.\n',
      'utf8',
    );
    await mkdir(path.join(paths.skillsDir, 'code-review'), { recursive: true });
    await writeFile(
      path.join(paths.skillsDir, 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: review\n---\n# Review\n',
      'utf8',
    );
    await mkdir(paths.agentsDir, { recursive: true });
    await writeFile(
      path.join(paths.agentsDir, 'reviewer.md'),
      '# Reviewer\nCheck consistency.\n',
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          context7: {
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
            env: { API_KEY: `\${CONTEXT7_API_KEY}` },
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: ['core/*', 'ts/strict'],
        skills: ['code-review', 'builtin:agent-hub-workflow'],
        agents: ['reviewer.md'],
        mcp: ['context7'],
      }),
      'utf8',
    );
  }

  it('resolves root config.yaml + unified asset pool into Layer 0', async () => {
    await seedFlatLayer0();
    const system = await resolveSystem(home);

    expect(system.hub).toBe('global');
    expect(system.hasSystemConfig).toBe(true);
    expect(system.globalDir).toBe(home.replace(/\\/g, '/'));
    expect(system.ruleSegments.map((s) => s.name)).toEqual([
      'core/00-core-habits.md',
      'ts/strict.md',
    ]);
    expect(system.ruleSegments.every((s) => s.layer === 'global')).toBe(true);
    expect(system.skills.map((s) => `${s.sourceHub}:${s.name}`)).toEqual([
      'global:code-review',
      'builtin:agent-hub-workflow',
    ]);
    expect(system.agents.map((a) => `${a.sourceHub}:${a.name}`)).toEqual(['global:reviewer']);
    expect(Object.keys(system.mcpServers)).toEqual(['context7']);
    expect(system.unmatchedAssets).toEqual([]);
  });

  it('supports diff --system with zero writes to user home, state, snapshots, or manifests', async () => {
    await seedFlatLayer0();
    const paths = getHubPaths(home);
    const qoderAgents = path.join(fakeUserHome, '.qoder', 'AGENTS.md');
    await mkdir(path.dirname(qoderAgents), { recursive: true });
    await writeFile(qoderAgents, '# Handwritten Notes\nKeep me.\n', 'utf8');

    const logs = await runCli(['node', 'ahub', '-H', home, 'diff', '--system']);
    expect(logs.some((l) => l.includes('[System]'))).toBe(true);
    expect(logs.some((l) => l.includes('AGENTHUB'))).toBe(true);

    expect(await readFile(qoderAgents, 'utf8')).toBe('# Handwritten Notes\nKeep me.\n');
    expect(await exists(path.join(fakeUserHome, '.qoder', 'settings.json'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.qoder', 'skills'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.claude'))).toBe(false);
    expect(await exists(getManifestPath(home, 'global'))).toBe(false);
    expect(await listSnapshots(home)).toHaveLength(0);
    expect(await listFilesRecursive(paths.stateDir)).toEqual([]);
  });

  it('sync --system merges non-destructively, records snapshots/manifest, is idempotent, reverts, and honors --force', async () => {
    await seedFlatLayer0();
    const paths = getHubPaths(home);
    const qoderDir = path.join(fakeUserHome, '.qoder');
    const qoderAgents = path.join(qoderDir, 'AGENTS.md');
    const qoderSettings = path.join(qoderDir, 'settings.json');
    await mkdir(qoderDir, { recursive: true });
    await writeFile(qoderAgents, '# Handwritten Qoder Notes\nKeep this line.\n', 'utf8');
    await writeFile(
      qoderSettings,
      JSON.stringify(
        {
          env: { CUSTOM_FLAG: 'keep-me' },
          mcpServers: {
            'private-server': { command: 'custom-binary', args: ['--private'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const logs = await runCli(['node', 'ahub', '-H', home, 'sync', '--system']);
    expect(logs.some((l) => l.includes('[System]'))).toBe(true);
    expect(logs.some((l) => l.includes('写入:'))).toBe(true);

    const qoderAgentsAfter = await readFile(qoderAgents, 'utf8');
    expect(qoderAgentsAfter).toContain('# Handwritten Qoder Notes');
    expect(qoderAgentsAfter).toContain('Keep this line.');
    expect(qoderAgentsAfter).toContain('<!-- BEGIN AGENTHUB -->');
    expect(qoderAgentsAfter).toContain('# Core Habits');
    expect(qoderAgentsAfter).toContain('# TS Strict');

    const settings = JSON.parse(await readFile(qoderSettings, 'utf8')) as {
      env?: Record<string, string>;
      mcpServers?: Record<string, { command?: string; env?: Record<string, string> }>;
    };
    expect(settings.env?.CUSTOM_FLAG).toBe('keep-me');
    expect(settings.mcpServers?.['private-server']?.command).toBe('custom-binary');
    expect(settings.mcpServers?.context7?.command).toBe('npx');
    expect(settings.mcpServers?.context7?.env?.API_KEY).toBe(`\${CONTEXT7_API_KEY}`);

    expect(await exists(path.join(qoderDir, 'skills', 'code-review', 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(qoderDir, 'skills', 'agent-hub-workflow', 'SKILL.md'))).toBe(
      true,
    );
    expect(await exists(path.join(qoderDir, 'agents', 'reviewer.md'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.claude', 'CLAUDE.md'))).toBe(true);
    expect(
      await exists(path.join(fakeUserHome, '.claude', 'skills', 'code-review', 'SKILL.md')),
    ).toBe(true);

    const manifestPath = getManifestPath(home, 'global');
    const manifest = await loadManifest(manifestPath);
    expect(manifest?.scope).toBe('global');
    expect(manifest?.managedBlocks.length).toBeGreaterThanOrEqual(1);
    expect(await exists(path.join(paths.stateDir, 'fingerprints', '__global__.json'))).toBe(true);

    const snapshots = await listSnapshots(home);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.operation).toBe('sync-system');
    expect(snapshots[0]?.scope).toBe('global');

    // Idempotent second sync: zero writes and no new snapshot
    const second = await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(second.writtenFiles).toEqual([]);
    expect(second.skillResults.every((r) => r.action === 'unchanged')).toBe(true);
    expect(await listSnapshots(home)).toHaveLength(1);

    // Transactional revert restores pre-existing bytes and removes newly projected files/skills
    await revertSnapshot(home);
    expect(await readFile(qoderAgents, 'utf8')).toBe(
      '# Handwritten Qoder Notes\nKeep this line.\n',
    );
    expect(await exists(path.join(qoderDir, 'skills', 'code-review'))).toBe(false);
    expect(await exists(path.join(qoderDir, 'skills', 'agent-hub-workflow'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.claude', 'skills', 'code-review'))).toBe(false);
    expect(await loadManifest(manifestPath)).toBeUndefined();
    expect(await listSnapshots(home)).toHaveLength(0);

    // Manual tamper triggers CONFLICT (exit 3), and --force overwrites cleanly
    await syncSystem(home, { userHomeDir: fakeUserHome });
    const tampered = (await readFile(qoderAgents, 'utf8')).replace(
      '# Core Habits',
      '# Tampered Habits',
    );
    await writeFile(qoderAgents, tampered, 'utf8');
    await expect(syncSystem(home, { userHomeDir: fakeUserHome })).rejects.toMatchObject({
      code: 'CONFLICT',
      exitCode: 3,
    });
    await syncSystem(home, { userHomeDir: fakeUserHome, force: true });
    const forced = await readFile(qoderAgents, 'utf8');
    expect(forced).toContain('# Core Habits');
    expect(forced).not.toContain('# Tampered Habits');
  });

  it('keeps Layer 0 global assets out of project AGENTS.md', async () => {
    await seedFlatLayer0();
    const paths = getHubPaths(home);
    const projectDir = path.join(tmpRoot, 'demo-project');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, '10-project.md'),
      '# PROJECT_ONLY_MARKER\nUse project conventions.\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'default.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        rules: ['10-project.md', 'core/00-core-habits.md'],
        skills: ['code-review'],
        agents: ['reviewer.md'],
        mcp: ['context7'],
      }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['qoder', 'claude'],
        skill_link_mode: 'copy',
        projects: {
          demo: {
            path: projectDir,
            profile: 'default',
            targets: ['qoder', 'claude'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    const system = await resolveSystem(home);
    expect(system.ruleSegments.map((s) => s.name)).toEqual([
      'core/00-core-habits.md',
      'ts/strict.md',
    ]);

    const resolved = await resolveProject(home, 'demo');
    expect(resolved.ruleSegments.map((s) => s.name)).toEqual(['10-project.md']);
    expect(resolved.deduplicatedSkills.map((s) => s.name)).toEqual(['code-review']);
    expect(resolved.skills).toEqual([]);
    expect(resolved.deduplicatedAgents).toEqual(['reviewer']);
    expect(resolved.agents).toEqual([]);
    expect(resolved.deduplicatedMcpServers).toEqual(['context7']);
    expect(resolved.mcpServers).toEqual({});
    expect(resolved.inheritedSystem.systemRuleNames).toEqual([
      'core/00-core-habits.md',
      'ts/strict.md',
    ]);
    expect(resolved.inheritedSystem.systemSkillNames).toEqual([
      'code-review',
      'agent-hub-workflow',
    ]);
    expect(resolved.inheritedSystem.systemMcpNames).toEqual(['context7']);

    await syncProject(home, 'demo', { userHomeDir: fakeUserHome });
    const agentsMd = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('# PROJECT_ONLY_MARKER');
    expect(agentsMd).not.toContain('# Core Habits');
    expect(agentsMd).not.toContain('# TS Strict');
    expect(agentsMd).not.toContain('[global]');
  });

  it('syncs the freshly initialized default Global Home without extra setup', async () => {
    await initGlobalHome({ home, targets: ['qoder'] });
    const system = await resolveSystem(home);
    expect(system.hasSystemConfig).toBe(true);
    expect(system.ruleSegments.map((s) => s.name)).toEqual(['core/00-core-habits.md']);

    const report = await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(report.scope).toBe('global');
    expect(report.writtenFiles.length).toBeGreaterThan(0);
    const qoderAgents = await readFile(path.join(fakeUserHome, '.qoder', 'AGENTS.md'), 'utf8');
    expect(qoderAgents).toContain('Core Habits (Global Baseline)');
    expect(await exists(getManifestPath(home, 'global'))).toBe(true);
  });
});

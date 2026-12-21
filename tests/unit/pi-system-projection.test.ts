import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { printDiffReports } from '../../src/commands/diff.js';
import { getHubPaths, initGlobalHome } from '../../src/core/sot/index.js';
import { syncSystem } from '../../src/core/sync/index.js';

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

describe('pi system projection and diff pending-change reporting', () => {
  let tmpRoot: string;
  let home: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-pi-system-'));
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

  async function seedPiHub(): Promise<void> {
    await initGlobalHome({ home, targets: ['pi'] });
    const paths = getHubPaths(home);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['pi'],
        skill_link_mode: 'copy',
        projects: {},
      }),
      'utf8',
    );
    await mkdir(path.join(paths.rulesDir, 'core'), { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, 'core', '00-core-habits.md'),
      '# Core Habits\nRead target files before editing.\n',
      'utf8',
    );
    await mkdir(path.join(paths.skillsDir, 'code-review'), { recursive: true });
    await writeFile(
      path.join(paths.skillsDir, 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: review\n---\n# Review\n',
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: ['core/*'],
        skills: ['code-review'],
        agents: [],
        mcp: [],
      }),
      'utf8',
    );
  }

  it('projects Layer 0 rules into ~/.pi/agent/APPEND_SYSTEM.md and preserves handwritten content', async () => {
    await seedPiHub();
    const appendPath = path.join(fakeUserHome, '.pi', 'agent', 'APPEND_SYSTEM.md');
    await mkdir(path.dirname(appendPath), { recursive: true });
    await writeFile(appendPath, '# Handwritten Pi Prompt\nKeep this line.\n', 'utf8');

    const report = await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(report.writtenFiles).toContain(appendPath);

    const content = await readFile(appendPath, 'utf8');
    expect(content).toContain('# Handwritten Pi Prompt');
    expect(content).toContain('Keep this line.');
    expect(content).toContain('<!-- BEGIN AGENTHUB -->');
    expect(content).toContain('# AgentHub System Rules (Layer 0)');
    expect(content).toContain('# Core Habits');
    expect(
      await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review', 'SKILL.md')),
    ).toBe(true);

    const second = await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(second.writtenFiles).toEqual([]);
    expect(second.skillResults.every((r) => r.action === 'unchanged')).toBe(true);

    expect(await exists(path.join(fakeUserHome, '.pi', 'skills', 'code-review'))).toBe(false);
  });

  it('reports pending skill link drift in diff --system with zero writes', async () => {
    await seedPiHub();
    // config.yaml / core rule / skill link are pending before first sync
    const diffLogs = await runCli(['node', 'ahub', '-H', home, 'diff', '--system']);
    const diffText = diffLogs.join('\n');
    expect(diffText).not.toContain('无待同步变更');
    expect(diffLogs.some((l) => l.includes('[System]'))).toBe(true);
    expect(diffLogs.some((l) => l.includes('[Skill'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.pi', 'agent', 'APPEND_SYSTEM.md'))).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review'))).toBe(false);

    await syncSystem(home, { userHomeDir: fakeUserHome });
    const cleanLogs = await runCli(['node', 'ahub', '-H', home, 'diff', '--system']);
    expect(cleanLogs.join('\n')).toContain('无待同步变更');

    await rm(path.join(fakeUserHome, '.agents', 'skills', 'code-review'), {
      recursive: true,
      force: true,
    });
    const driftLogs = await runCli(['node', 'ahub', '-H', home, 'diff', '--system']);
    const driftText = driftLogs.join('\n');
    expect(driftText).not.toContain('无待同步变更');
    expect(driftText).toContain('[Skill');
    expect(driftText).toContain(path.join(fakeUserHome, '.agents', 'skills', 'code-review'));
    // diff stays zero-write
    expect(await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review'))).toBe(false);

    await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review'))).toBe(true);
  });

  it('printDiffReports renders skill and stale cleanup entries instead of a false clean state', () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '));
    });
    try {
      printDiffReports([
        {
          scope: 'global',
          dryRun: true,
          writtenFiles: [],
          skippedFiles: [],
          skillResults: [
            {
              skillName: 'code-review',
              sourceDir: '/hub/skills/code-review',
              targetDir: '/home/.agents/skills/code-review',
              mode: 'junction',
              action: 'dry-run',
            },
          ],
          excludeUpdated: false,
          durationMs: 1,
          removedStaleItems: [
            {
              kind: 'skill-link',
              path: '/home/.agents/skills/old-skill',
              reason: 'skill removed from config',
            },
          ],
        },
      ]);
      const text = logs.join('\n');
      expect(text).toContain('(2 项变更)');
      expect(text).toContain('/home/.agents/skills/code-review -> /hub/skills/code-review');
      expect(text).toContain('[过期托管 skill-link]');
      expect(text).not.toContain('无待同步变更');
    } finally {
      spy.mockRestore();
    }
  });
});

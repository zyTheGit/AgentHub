import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { resolveAssetPool } from '../../src/core/sot/asset-pool.js';
import { getHubPaths } from '../../src/core/sot/home.js';
import { initGlobalHome, resolveProject, resolveSystem } from '../../src/core/sot/index.js';
import { syncProject, syncSystem } from '../../src/core/sync/index.js';
import { GlobalConfigSchema } from '../../src/schema/index.js';

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeSkill(skillsDir: string, name: string): Promise<void> {
  const dir = path.join(skillsDir, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`,
    'utf8',
  );
}

describe('target-scoped skill declarations', () => {
  let tmpRoot: string;
  let home: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-target-skills-'));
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

  it('validates the object form in GlobalConfigSchema and rejects unknown keys', () => {
    const parsed = GlobalConfigSchema.parse({
      version: 1,
      skills: ['shared', { path: 'scoped', targets: ['claude'] }, { path: 'unrestricted' }],
    });
    expect(parsed.skills).toEqual([
      'shared',
      { path: 'scoped', targets: ['claude'] },
      { path: 'unrestricted' },
    ]);
    expect(() =>
      GlobalConfigSchema.parse({ version: 1, skills: [{ path: 'a', target: ['claude'] }] }),
    ).toThrow();
    expect(() =>
      GlobalConfigSchema.parse({ version: 1, skills: [{ path: 'a', targets: [] }] }),
    ).toThrow();
  });

  it('carries targets through the asset pool for local, glob, and builtin skill refs', async () => {
    const roots = {
      rootDir: home,
      rulesDir: path.join(home, 'rules'),
      skillsDir: path.join(home, 'skills'),
      agentsDir: path.join(home, 'agents'),
      mcpPath: path.join(home, 'mcp.yaml'),
    };
    await mkdir(path.join(roots.skillsDir, 'domain', 'a'), { recursive: true });
    await mkdir(path.join(roots.skillsDir, 'domain', 'b'), { recursive: true });
    await writeFile(path.join(roots.skillsDir, 'domain', 'a', 'SKILL.md'), '# a\n', 'utf8');
    await writeFile(path.join(roots.skillsDir, 'domain', 'b', 'SKILL.md'), '# b\n', 'utf8');
    await mkdir(path.join(roots.skillsDir, 'group', 'g1'), { recursive: true });
    await mkdir(path.join(roots.skillsDir, 'group', 'g2'), { recursive: true });
    await writeFile(path.join(roots.skillsDir, 'group', 'g1', 'SKILL.md'), '# g1\n', 'utf8');
    await writeFile(path.join(roots.skillsDir, 'group', 'g2', 'SKILL.md'), '# g2\n', 'utf8');

    const pool = await resolveAssetPool(
      roots,
      {
        skills: [
          'domain/a',
          { path: 'domain/b', targets: ['claude'] },
          { path: 'group/*', targets: ['claude'] },
          { path: 'builtin:agent-hub-workflow', targets: ['claude'] },
          { path: 'missing/skill', targets: ['claude'] },
        ],
      },
      { layer: 'global', sourceLabel: 'config.yaml' },
    );

    expect(pool.skills.map((s) => [s.name, s.targets])).toEqual([
      ['a', undefined],
      ['b', ['claude']],
      ['g1', ['claude']],
      ['g2', ['claude']],
      ['agent-hub-workflow', ['claude']],
    ]);
    expect(pool.unmatched).toEqual([{ kind: 'skill', ref: 'missing/skill', reason: 'no-match' }]);
  });

  it('sync --system links target-scoped skills only into matching clients and cleans up stale links', async () => {
    await initGlobalHome({ home, targets: ['claude', 'qoder'] });
    const paths = getHubPaths(home);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['claude', 'qoder'],
        skill_link_mode: 'copy',
        projects: {},
      }),
      'utf8',
    );
    await writeSkill(paths.skillsDir, 'shared');
    await writeSkill(paths.skillsDir, 'claude-only');
    const writeConfig = async (targets?: string[]): Promise<void> => {
      await writeFile(
        paths.configPath,
        stringifyYaml({
          version: 1,
          rules: [],
          skills: ['shared', targets ? { path: 'claude-only', targets } : 'claude-only'],
          agents: [],
          mcp: [],
        }),
        'utf8',
      );
    };

    const claudeSkill = path.join(fakeUserHome, '.claude', 'skills', 'claude-only');
    const qoderSkill = path.join(fakeUserHome, '.qoder', 'skills', 'claude-only');

    await writeConfig(['claude']);
    const resolved = await resolveSystem(home);
    expect(resolved.skills.find((s) => s.name === 'claude-only')?.targets).toEqual(['claude']);

    await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(await exists(claudeSkill)).toBe(true);
    expect(await exists(qoderSkill)).toBe(false);
    expect(await exists(path.join(fakeUserHome, '.qoder', 'skills', 'shared'))).toBe(true);

    // 放宽 targets 后应补建链接
    await writeConfig(['claude', 'qoder']);
    await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(await exists(qoderSkill)).toBe(true);

    // 收窄 targets 后应从非目标客户端回收链接
    await writeConfig(['claude']);
    await syncSystem(home, { userHomeDir: fakeUserHome });
    expect(await exists(claudeSkill)).toBe(true);
    expect(await exists(qoderSkill)).toBe(false);
  });

  it('sync project dispatches scoped skills per client target', async () => {
    await initGlobalHome({ home, targets: ['claude', 'qoder'] });
    const paths = getHubPaths(home);
    const projectDir = path.join(tmpRoot, 'demo-project');
    await mkdir(projectDir, { recursive: true });
    await writeSkill(paths.skillsDir, 'shared');
    await writeSkill(paths.skillsDir, 'claude-only');
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['claude', 'qoder'],
        skill_link_mode: 'copy',
        projects: {
          demo: {
            path: projectDir,
            profile: 'default',
            targets: ['claude', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: [], skills: [], agents: [], mcp: [] }),
      'utf8',
    );
    await writeFile(
      path.join(paths.homeDir, 'profiles', 'default.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        rules: [],
        skills: ['shared', { path: 'claude-only', targets: ['claude'] }],
        agents: [],
        mcp: [],
      }),
      'utf8',
    );

    const resolved = await resolveProject(home, 'demo');
    expect(resolved.skills.find((s) => s.name === 'claude-only')?.targets).toEqual(['claude']);

    await syncProject(home, 'demo', { userHomeDir: fakeUserHome });
    expect(await exists(path.join(projectDir, '.claude', 'skills', 'claude-only'))).toBe(true);
    expect(await exists(path.join(projectDir, '.qoder', 'skills', 'claude-only'))).toBe(false);
    expect(await exists(path.join(projectDir, '.qoder', 'skills', 'shared'))).toBe(true);
  });
});

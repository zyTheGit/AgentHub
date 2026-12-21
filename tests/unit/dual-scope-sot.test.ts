import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  detachNamedHub,
  getHubPaths,
  initLegacyHub,
  loadMachineConfig,
  resolveProject,
  resolveSystem,
  restoreHub,
} from '../../src/core/sot/index.js';
import {
  buildAgyProjectPluginId,
  computeProjectHash6,
  createTargetRegistry,
  parseRuleFrontmatter,
  resolveProjectMcpRelPath,
} from '../../src/core/sync/target-registry.js';

async function fileExists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

describe('TargetRegistry, dual-scope SoT, named hub restore & detachNamedHub', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-dual-sot-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevConfigRoot === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('resolves builtin agy/qoder descriptors, custom extends+home_root, stable hash6, and frontmatter', () => {
    const registry = createTargetRegistry({
      userHomeDir: fakeUserHome,
      customTargets: {
        'qoder-cn': {
          extends: 'qoder',
          home_root: '~/.qoder-cn',
          description: 'Qoder CN',
        },
      },
    });

    const agy = registry.require('agy');
    expect(agy.system.rules?.strategy).toBe('plugin');
    expect(agy.system.rules?.filePath).toBe(
      path.join(
        fakeUserHome,
        '.gemini',
        'config',
        'plugins',
        'agenthub-global',
        'rules',
        'AGENTS.md',
      ),
    );
    expect(agy.system.skillsDir).toBe(path.join(fakeUserHome, '.gemini', 'config', 'skills'));
    expect(agy.project.rules.alwaysOnMode).toBe('agents-md-only');
    expect(agy.project.mcp?.strategy).toBe('workspace-plugin');

    const qoder = registry.require('qoder');
    expect(qoder.system.rules?.filePath).toBe(path.join(fakeUserHome, '.qoder', 'AGENTS.md'));
    expect(qoder.system.mcp?.filePath).toBe(path.join(fakeUserHome, '.qoder', 'settings.json'));
    if (qoder.project.mcp && qoder.project.mcp.strategy !== 'workspace-plugin') {
      expect(resolveProjectMcpRelPath(qoder.project.mcp, true)).toBe('.qoder/settings.local.json');
      expect(resolveProjectMcpRelPath(qoder.project.mcp, false)).toBe('.mcp.json');
    }

    const qoderCn = registry.require('qoder-cn');
    expect(qoderCn.extendsFrom).toBe('qoder');
    expect(qoderCn.system.homeRoot).toBe(path.join(fakeUserHome, '.qoder-cn'));
    expect(qoderCn.system.rules?.filePath).toBe(path.join(fakeUserHome, '.qoder-cn', 'AGENTS.md'));
    expect(qoderCn.system.skillsDir).toBe(path.join(fakeUserHome, '.qoder-cn', 'skills'));
    expect(qoderCn.system.mcp?.filePath).toBe(
      path.join(fakeUserHome, '.qoder-cn', 'settings.json'),
    );

    const h1 = computeProjectHash6('work', 'acme-order-api');
    const h2 = computeProjectHash6('work', 'acme-order-api');
    expect(h1).toMatch(/^[0-9a-f]{6}$/);
    expect(h1).toBe(h2);
    expect(buildAgyProjectPluginId('work', 'acme-order-api')).toBe(
      `agenthub-proj-acme-order-api-${h1}`,
    );

    const alwaysFm = parseRuleFrontmatter('# Plain rule\nBody');
    expect(alwaysFm.activation).toBe('always');
    const scopedFm = parseRuleFrontmatter(
      '---\nactivation: scoped\nglobs:\n  - "src/**/*.tsx"\ndescription: React rules\n---\n# React\n',
    );
    expect(scopedFm.activation).toBe('scoped');
    expect(scopedFm.trigger.globs).toEqual(['src/**/*.tsx']);
    expect(scopedFm.body).toBe('# React\n');
  });

  it('deduplicates same-source skills & MCP between System and Project while allowing cross-source override', async () => {
    await initLegacyHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'proj-a');
    await mkdir(projDir, { recursive: true });

    const personalDir = path.join(paths.hubsDir, 'personal');
    const workDir = path.join(paths.hubsDir, 'work');
    await mkdir(personalDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(
      path.join(personalDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      'utf8',
    );
    await writeFile(
      path.join(workDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'work', isolated: true }),
      'utf8',
    );

    // System references personal:code-review and personal:shared-override
    for (const s of ['code-review', 'shared-override', 'unreferenced-skill']) {
      const dir = path.join(personalDir, 'skills', s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${s}\ndescription: ${s}\n---\n# ${s}\n`,
        'utf8',
      );
    }
    // Work hub overrides shared-override with different sourceDir + work-only skill
    for (const s of ['shared-override', 'work-only']) {
      const dir = path.join(workDir, 'skills', s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${s}\ndescription: work ${s}\n---\n# ${s}\n`,
        'utf8',
      );
    }

    await writeFile(
      path.join(paths.systemDir, 'config.yaml'),
      stringifyYaml({
        version: 1,
        rules: ['00-core-habits.md'],
        skills: ['personal:code-review', 'personal:shared-override'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.systemDir, 'mcp.yaml'),
      stringifyYaml({
        servers: {
          'sys-tool': { command: 'npx', args: ['-y', 'sys-tool'], enabled: true },
        },
      }),
      'utf8',
    );

    // Work profile references personal:code-review (non-isolated) + work:shared-override + work-only
    const workProfDir = path.join(workDir, 'profiles', 'work-dev');
    await mkdir(path.join(workProfDir, 'rules'), { recursive: true });
    await mkdir(path.join(workDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-dev',
        rules: ['10-work.md'],
        skills: ['personal:code-review', 'shared-override', 'work-only'],
        mcp: ['work-db'],
      }),
      'utf8',
    );
    await writeFile(path.join(workProfDir, 'rules', '10-work.md'), '# Work Rule\n', 'utf8');
    await writeFile(
      path.join(workDir, 'mcp', 'work-db.yaml'),
      stringifyYaml({
        servers: {
          'sys-tool': { command: 'npx', args: ['-y', 'sys-tool'], enabled: true },
          'mysql-biz': { command: 'npx', args: ['-y', 'mysql-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'junction',
        projects: {
          'work-app': {
            hub: 'work',
            path: projDir,
            profile: 'work-dev',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

    const sys = await resolveSystem(hubHome);
    expect(sys.skills.map((s) => s.name)).toEqual(['code-review', 'shared-override']);
    expect(sys.skills.map((s) => s.name)).not.toContain('unreferenced-skill');

    const proj = await resolveProject(hubHome, 'work-app');
    expect(proj.ruleSegments.map((r) => r.name)).toEqual(['10-work.md']);
    expect(proj.deduplicatedSkills.map((s) => s.name)).toEqual(['code-review']);
    expect(proj.skills.map((s) => s.name).sort()).toEqual(['shared-override', 'work-only']);
    expect(proj.deduplicatedMcpServers).toEqual(['sys-tool']);
    expect(Object.keys(proj.mcpServers)).toEqual(['mysql-biz']);
  });

  it('enforces Fail-Closed ISOLATION_VIOLATION if system/config.yaml references an isolated: true hub', async () => {
    await initLegacyHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const workDir = path.join(paths.hubsDir, 'work');
    await mkdir(workDir, { recursive: true });
    await writeFile(
      path.join(workDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'work', isolated: true }),
      'utf8',
    );
    await writeFile(
      path.join(paths.systemDir, 'config.yaml'),
      stringifyYaml({
        version: 1,
        rules: ['00-core-habits.md'],
        skills: ['work:secret-skill'],
      }),
      'utf8',
    );
    await expect(resolveSystem(hubHome)).rejects.toMatchObject({ code: 'ISOLATION_VIOLATION' });
  });

  it('restores arbitrary named hubs and reports missing MCP env vars', async () => {
    await initLegacyHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const ossDir = path.join(paths.hubsDir, 'oss');
    await mkdir(path.join(ossDir, 'overlays', 'oss-cli'), { recursive: true });
    await writeFile(
      path.join(ossDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'oss', isolated: false }),
      'utf8',
    );
    await writeFile(
      path.join(ossDir, 'overlays', 'oss-cli', 'overlay.yaml'),
      stringifyYaml({ version: 1, profile: 'default' }),
      'utf8',
    );
    await rm(paths.localDir, { recursive: true, force: true });

    const placeholder = `\${MY_MISSING_API_KEY}`;
    await writeFile(
      path.join(paths.systemDir, 'mcp.yaml'),
      stringifyYaml({
        servers: {
          'sys-tool': {
            command: 'npx',
            args: ['-y', 'tool'],
            env: { API_KEY: placeholder },
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    const restored = await restoreHub({ home: hubHome, env: {} });
    expect(restored.hasSystemDir).toBe(true);
    expect(restored.discoveredHubs.map((h) => h.id)).toEqual(['default', 'oss']);
    expect(restored.missingEnvVars).toEqual([
      { name: 'MY_MISSING_API_KEY', serverName: 'sys-tool', scope: 'system' },
    ]);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.projects['oss-cli']).toMatchObject({
      path: '',
      profile: 'default',
    });
    expect(machine.projects['oss-cli']).not.toHaveProperty('hub');
  });

  it('detachNamedHub previews on dry-run and cleans target hub state while keeping other hubs intact', async () => {
    await initLegacyHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const workDir = path.join(paths.hubsDir, 'work');
    await mkdir(workDir, { recursive: true });
    await writeFile(
      path.join(workDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'work', isolated: true }),
      'utf8',
    );

    const workProj = path.join(tmpRoot, 'acme-order-api');
    const persProj = path.join(tmpRoot, 'my-tool');
    await mkdir(workProj, { recursive: true });
    await mkdir(persProj, { recursive: true });

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'junction',
        projects: {
          'acme-order-api': {
            hub: 'work',
            path: workProj,
            profile: 'work-web-app',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
          'my-tool': {
            hub: 'default',
            path: persProj,
            profile: 'default',
            targets: ['agy', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    await mkdir(path.join(paths.stateDir, 'fingerprints'), { recursive: true });
    await mkdir(path.join(paths.stateDir, 'manifests'), { recursive: true });
    await writeFile(
      path.join(paths.stateDir, 'fingerprints', 'acme-order-api.json'),
      '{"AGENTS.md":"abc"}\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.stateDir, 'manifests', 'acme-order-api.json'),
      '{"files":[]}\n',
      'utf8',
    );

    const preview = await detachNamedHub(hubHome, 'work', { dryRun: true });
    expect(preview.isolated).toBe(true);
    expect(preview.detachedProjects.map((p) => p.name)).toEqual(['acme-order-api']);
    expect(preview.remainingProjects).toEqual(['my-tool']);
    expect(preview.removedFingerprints).toHaveLength(1);
    expect(preview.removedManifests).toHaveLength(1);
    expect(preview.agyPluginReminders[0]?.pluginId).toBe(
      buildAgyProjectPluginId('work', 'acme-order-api'),
    );
    expect(
      await fileExists(path.join(paths.stateDir, 'fingerprints', 'acme-order-api.json')),
    ).toBe(true);

    const applied = await detachNamedHub(hubHome, 'work', { dryRun: false });
    expect(applied.machineConfigUpdated).toBe(true);
    expect(
      await fileExists(path.join(paths.stateDir, 'fingerprints', 'acme-order-api.json')),
    ).toBe(false);
    expect(
      await fileExists(path.join(paths.stateDir, 'manifests', 'acme-order-api.json')),
    ).toBe(false);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(Object.keys(machineAfter.projects)).toEqual(['my-tool']);
  });
});

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { ALL_HARVEST_SOURCES, defaultSourceRoot } from '../../src/core/learn/harvest-adapters.js';
import {
  detachCompanyHub,
  getHubPaths,
  initHub,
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

describe('TargetRegistry, dual-scope SoT, single-hub restore & detachCompanyHub', () => {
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

    const h1 = computeProjectHash6('company', 'acme-order-api');
    const h2 = computeProjectHash6('company', 'acme-order-api');
    expect(h1).toMatch(/^[0-9a-f]{6}$/);
    expect(h1).toBe(h2);
    expect(buildAgyProjectPluginId('company', 'acme-order-api')).toBe(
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

    // Verify built-in qoder-cn without custom-targets.yaml & harvest source root
    const builtinRegistry = createTargetRegistry({ userHomeDir: fakeUserHome });
    const builtinQoderCn = builtinRegistry.require('qoder-cn');
    expect(builtinQoderCn.builtin).toBe(true);
    expect(builtinQoderCn.system.homeRoot).toBe(path.join(fakeUserHome, '.qoder-cn'));
    expect(builtinQoderCn.system.rules?.filePath).toBe(
      path.join(fakeUserHome, '.qoder-cn', 'AGENTS.md'),
    );
    expect(builtinQoderCn.system.skillsDir).toBe(path.join(fakeUserHome, '.qoder-cn', 'skills'));
    expect(builtinQoderCn.system.mcp?.filePath).toBe(
      path.join(fakeUserHome, '.qoder-cn', 'settings.json'),
    );
    if (builtinQoderCn.project.mcp && builtinQoderCn.project.mcp.strategy !== 'workspace-plugin') {
      expect(resolveProjectMcpRelPath(builtinQoderCn.project.mcp, true)).toBe(
        '.qoder/settings.local.json',
      );
      expect(resolveProjectMcpRelPath(builtinQoderCn.project.mcp, false)).toBe('.mcp.json');
    }
    expect(defaultSourceRoot('qoder-cn')).toBe(path.join(fakeUserHome, '.qoder-cn'));
    expect(ALL_HARVEST_SOURCES).toContain('qoder-cn');
  });

  it('deduplicates same-source skills & MCP between System and Project while allowing cross-source override', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'proj-a');
    await mkdir(projDir, { recursive: true });

    // System skills: code-review, shared-override; unreferenced personal skill should NOT be scanned blindly
    for (const s of ['code-review', 'shared-override', 'unreferenced-skill']) {
      const dir = path.join(paths.personalDir, 'skills', s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${s}\ndescription: ${s}\n---\n# ${s}\n`,
        'utf8',
      );
    }
    // Company overrides shared-override with different sourceDir + company-only skill
    for (const s of ['shared-override', 'company-only']) {
      const dir = path.join(paths.companyDir, 'skills', s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${s}\ndescription: company ${s}\n---\n# ${s}\n`,
        'utf8',
      );
    }

    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({
        id: 'global',
        rules: ['00-core-habits'],
        skills: ['code-review', 'shared-override'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'mcp.yaml'),
      stringifyYaml({
        servers: {
          'sys-tool': { command: 'npx', args: ['-y', 'sys-tool'], enabled: true },
        },
      }),
      'utf8',
    );

    // Company profile extends personal:global (legacy compatibility) + references personal:code-review + shared-override + company-only
    const compProfDir = path.join(paths.companyDir, 'profiles', 'comp-dev');
    await mkdir(path.join(compProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({
        id: 'comp-dev',
        extends: ['personal:global'],
        rules: ['10-comp.md'],
        skills: ['personal:code-review', 'shared-override', 'company-only'],
        mcp: ['company-db'],
      }),
      'utf8',
    );
    await writeFile(path.join(compProfDir, 'rules', '10-comp.md'), '# Company Rule\n', 'utf8');
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'company-db.yaml'),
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
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'junction',
        projects: {
          'comp-app': {
            hub: 'company',
            path: projDir,
            profile: 'comp-dev',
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

    const proj = await resolveProject(hubHome, 'comp-app');
    expect(proj.inheritedSystem.declaredInExtends).toBe(true);
    expect(proj.inheritedSystem.strippedProfileKeys).toEqual(['personal:global']);
    expect(proj.ruleSegments.map((r) => r.name)).toEqual(['10-comp.md']);
    expect(proj.deduplicatedSkills.map((s) => s.name)).toEqual(['code-review']);
    expect(proj.skills.map((s) => s.name).sort()).toEqual(['company-only', 'shared-override']);
    expect(proj.deduplicatedMcpServers).toEqual(['sys-tool']);
    expect(Object.keys(proj.mcpServers)).toEqual(['mysql-biz']);
  });

  it('enforces Fail-Closed ISOLATION_VIOLATION if personal/global/profile.yaml references company assets', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({
        id: 'global',
        rules: ['00-core-habits'],
        skills: ['company:secret-skill'],
      }),
      'utf8',
    );
    await expect(resolveSystem(hubHome)).rejects.toMatchObject({ code: 'ISOLATION_VIOLATION' });
  });

  it('restores personal-only hub without company/ directory and reports missing MCP env vars', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    await rm(paths.companyDir, { recursive: true, force: true });
    await rm(paths.localDir, { recursive: true, force: true });

    const placeholder = `\${MY_MISSING_API_KEY}`;
    await writeFile(
      path.join(paths.personalDir, 'global', 'mcp.yaml'),
      stringifyYaml({
        servers: {
          'personal-tool': {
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
    expect(restored.hasPersonalHub).toBe(true);
    expect(restored.hasCompanyHub).toBe(false);
    expect(restored.missingEnvVars).toEqual([
      { name: 'MY_MISSING_API_KEY', serverName: 'personal-tool', scope: 'system' },
    ]);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.hubs.company).toBeUndefined();
  });

  it('detachCompanyHub previews on dry-run and cleans company state/harvested/pending while keeping personal intact', async () => {
    await initHub({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const compProj = path.join(tmpRoot, 'acme-order-api');
    const persProj = path.join(tmpRoot, 'my-tool');
    await mkdir(compProj, { recursive: true });
    await mkdir(persProj, { recursive: true });

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'junction',
        projects: {
          'acme-order-api': {
            hub: 'company',
            path: compProj,
            profile: 'company-web-app',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
          'my-tool': {
            hub: 'personal',
            path: persProj,
            profile: 'personal-dev',
            targets: ['agy', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    await mkdir(path.join(paths.stateDir, 'fingerprints'), { recursive: true });
    await mkdir(path.join(paths.stateDir, 'manifests'), { recursive: true });
    await mkdir(path.join(paths.stateDir, 'harvested'), { recursive: true });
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
    await writeFile(
      path.join(paths.stateDir, 'harvested', 'mixed.json'),
      JSON.stringify([
        { project: 'acme-order-api', cwd: compProj, text: 'company event' },
        { project: 'my-tool', cwd: persProj, text: 'personal event' },
      ]),
      'utf8',
    );
    await writeFile(
      path.join(paths.pendingDir, 'card-company.yaml'),
      stringifyYaml({ id: 'card-company', title: 'Comp Card', suggested_hub: 'company' }),
      'utf8',
    );
    await writeFile(
      path.join(paths.pendingDir, 'card-personal.yaml'),
      stringifyYaml({ id: 'card-personal', title: 'Pers Card', suggested_hub: 'personal' }),
      'utf8',
    );

    const preview = await detachCompanyHub(hubHome, { dryRun: true });
    expect(preview.detachedProjects.map((p) => p.name)).toEqual(['acme-order-api']);
    expect(preview.remainingPersonalProjects).toEqual(['my-tool']);
    expect(preview.removedFingerprints).toHaveLength(1);
    expect(preview.removedManifests).toHaveLength(1);
    expect(preview.prunedHarvestedFiles).toHaveLength(1);
    expect(preview.removedPendingCards.map((c) => c.id)).toEqual(['card-company']);
    expect(preview.agyPluginReminders[0]?.pluginId).toBe(
      buildAgyProjectPluginId('company', 'acme-order-api'),
    );
    // dry-run should not mutate disk
    expect(await fileExists(path.join(paths.pendingDir, 'card-company.yaml'))).toBe(true);

    const applied = await detachCompanyHub(hubHome, { dryRun: false });
    expect(applied.machineConfigUpdated).toBe(true);
    expect(await fileExists(path.join(paths.stateDir, 'fingerprints', 'acme-order-api.json'))).toBe(
      false,
    );
    expect(await fileExists(path.join(paths.stateDir, 'manifests', 'acme-order-api.json'))).toBe(
      false,
    );
    expect(await fileExists(path.join(paths.pendingDir, 'card-company.yaml'))).toBe(false);
    expect(await fileExists(path.join(paths.pendingDir, 'card-personal.yaml'))).toBe(true);

    const remainingHarvested = JSON.parse(
      await readFile(path.join(paths.stateDir, 'harvested', 'mixed.json'), 'utf8'),
    ) as Array<{ project: string }>;
    expect(remainingHarvested).toHaveLength(1);
    expect(remainingHarvested[0]?.project).toBe('my-tool');

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(Object.keys(machineAfter.projects)).toEqual(['my-tool']);
    expect(machineAfter.hubs.company).toBeUndefined();
  });
});

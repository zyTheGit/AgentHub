import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  getHubPaths,
  initGlobalHome,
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

describe('TargetRegistry, flat dual-scope SoT & restore', () => {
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
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'proj-a');
    await mkdir(projDir, { recursive: true });

    // Flat Layer 0 asset pool: root skills code-review + shared-override + work-only
    for (const s of ['code-review', 'shared-override', 'work-only']) {
      const dir = path.join(paths.skillsDir, s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${s}\ndescription: ${s}\n---\n# ${s}\n`,
        'utf8',
      );
    }
    // Repo-local override: shared-override same name but different sourceDir
    await mkdir(path.join(projDir, '.agenthub', 'skills', 'shared-override'), {
      recursive: true,
    });
    await writeFile(
      path.join(projDir, '.agenthub', 'skills', 'shared-override', 'SKILL.md'),
      '---\nname: shared-override\ndescription: repo local override\n---\n# local\n',
      'utf8',
    );
    await writeFile(
      path.join(projDir, '.agenthub', 'config.yaml'),
      stringifyYaml({
        version: 1,
        targets: ['agy', 'qoder'],
        skills: ['shared-override'],
      }),
      'utf8',
    );

    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: [],
        skills: ['code-review', 'shared-override'],
        mcp: ['sys-tool'],
      }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          'sys-tool': { command: 'npx', args: ['-y', 'sys-tool'], enabled: true },
          'mysql-biz': { command: 'npx', args: ['-y', 'mysql-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // Flat profile references root code-review (deduped) + work-only; sys-tool (deduped) + mysql-biz
    await writeFile(path.join(paths.rulesDir, '10-work.md'), '# Work Rule\n', 'utf8');
    await writeFile(
      path.join(paths.profilesDir, 'work-dev.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-dev',
        rules: ['10-work.md'],
        skills: ['code-review', 'work-only'],
        mcp: ['mysql-biz', 'sys-tool'],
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
    expect(sys.skills.every((s) => s.sourceHub === 'global')).toBe(true);

    const proj = await resolveProject(hubHome, 'work-app');
    expect(proj.ruleSegments.map((r) => r.name)).toEqual(['10-work.md']);
    expect(proj.deduplicatedSkills.map((s) => s.name)).toEqual(['code-review']);
    expect(proj.skills.map((s) => s.name).sort()).toEqual(['shared-override', 'work-only']);
    expect(proj.deduplicatedMcpServers).toEqual(['sys-tool']);
    expect(Object.keys(proj.mcpServers)).toEqual(['mysql-biz']);
  });

  it('rejects legacy <hub>:<asset> cross-hub prefix in root config.yaml', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: [],
        skills: ['work:secret-skill'],
      }),
      'utf8',
    );
    await expect(resolveSystem(hubHome)).rejects.toMatchObject({
      code: 'CONFIG_VALIDATION_ERROR',
      exitCode: 2,
    });
  });

  it('restores flat project bindings from projects/*.yaml and reports missing MCP env vars', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    await writeFile(
      path.join(paths.profilesDir, 'oss-cli.yaml'),
      stringifyYaml({ version: 1, id: 'oss-cli', rules: [] }),
      'utf8',
    );
    await writeFile(
      path.join(paths.projectsDir, 'oss-cli.yaml'),
      stringifyYaml({ version: 1, name: 'oss-cli', profile: 'oss-cli', targets: ['claude'] }),
      'utf8',
    );

    const placeholder = `\${MY_MISSING_API_KEY}`;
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
            args: ['-y', 'tool'],
            env: { API_KEY: placeholder },
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    await rm(paths.localDir, { recursive: true, force: true });
    const restored = await restoreHub({ home: hubHome, env: {} });
    expect(restored.rebuiltBindings).toEqual(['oss-cli']);
    expect(restored.missingEnvVars).toEqual([
      { name: 'MY_MISSING_API_KEY', serverName: 'sys-tool', scope: 'system' },
    ]);

    const machine = await loadMachineConfig(paths.machineConfigPath);
    expect(machine.projects['oss-cli']).toMatchObject({
      path: '',
      profile: 'oss-cli',
      targets: ['claude'],
      git_exclude: false,
    });
    expect(machine.projects['oss-cli']).not.toHaveProperty('hub');
  });
});

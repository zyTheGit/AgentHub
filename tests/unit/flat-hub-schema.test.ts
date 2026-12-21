import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { getHubPaths } from '../../src/core/sot/home.js';
import {
  loadFlatProfile,
  loadGlobalConfig,
  loadMachineConfig,
  loadProjectOverride,
} from '../../src/core/sot/loader.js';
import {
  GlobalConfigSchema,
  MachineConfigSchema,
  ProfileSchema,
  ProjectOverrideSchema,
} from '../../src/schema/index.js';

const BUNDLE = {
  rules: ['ts/strict.md', 'core/00-core-habits.md'],
  skills: ['code-review', 'builtin:agent-hub-workflow'],
  agents: ['reviewer.md'],
  mcp: ['context7'],
  settings: {
    permissions: {
      allow: ['Bash(npm test*)'],
      ask: ['Bash(git push*)'],
      deny: ['Read(.env*)'],
    },
    hooks: { PreToolUse: [] },
  },
  ignore: ['secrets/**', 'dist/**'],
};

describe('Flat Global Home schema contracts', () => {
  it('validates root config.yaml (GlobalConfigSchema) and rejects invalid formats', () => {
    const parsed = GlobalConfigSchema.parse({
      version: 1,
      description: 'global baseline',
      extends: ['base'],
      ...BUNDLE,
    });
    expect(parsed).toMatchObject({ version: 1, description: 'global baseline', ...BUNDLE });

    expect(GlobalConfigSchema.parse({})).toEqual({ version: 1, description: '' });
    expect(GlobalConfigSchema.safeParse({ version: 2 }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ version: 1, rules: 'not-array' }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ version: 1, extends: [''] }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ version: 1, hub: 'legacy' }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ version: 1, external_hubs: {} }).success).toBe(false);
  });

  it('validates single-file profiles/<id>.yaml and rejects invalid formats', () => {
    const parsed = ProfileSchema.parse({
      id: 'ts-cli',
      description: 'TypeScript CLI stack',
      extends: ['base'],
      ...BUNDLE,
    });
    expect(parsed).toMatchObject({ version: 1, id: 'ts-cli', extends: ['base'], ...BUNDLE });

    expect(ProfileSchema.safeParse({ version: 1 }).success).toBe(false);
    expect(ProfileSchema.safeParse({ version: 1, id: '' }).success).toBe(false);
    expect(ProfileSchema.safeParse({ version: 1, id: 'ts', rules: [123] }).success).toBe(false);
    expect(ProfileSchema.safeParse({ version: 1, id: 'ts', extends: [''] }).success).toBe(false);
    expect(ProfileSchema.safeParse({ version: 1, id: 'ts', hub: 'legacy' }).success).toBe(false);
    expect(ProfileSchema.safeParse({ version: 2, id: 'ts' }).success).toBe(false);
  });

  it('validates single-file projects/<name>.yaml including inline_rules and rejects legacy hub', () => {
    const parsed = ProjectOverrideSchema.parse({
      version: 1,
      name: 'my-service',
      profile: 'backend-java',
      extends: ['engineering-workflow'],
      targets: ['claude', 'agy'],
      git_exclude: true,
      inline_rules: '- Local debugging port is 8081.\n',
      ...BUNDLE,
    });
    expect(parsed).toMatchObject({
      version: 1,
      name: 'my-service',
      profile: 'backend-java',
      extends: ['engineering-workflow'],
      targets: ['claude', 'agy'],
      git_exclude: true,
      inline_rules: '- Local debugging port is 8081.\n',
      ...BUNDLE,
    });

    expect(ProjectOverrideSchema.parse({})).toEqual({ version: 1 });
    expect(
      ProjectOverrideSchema.safeParse({ version: 1, name: 'app', hub: 'legacy' }).success,
    ).toBe(false);
    expect(
      ProjectOverrideSchema.safeParse({ version: 1, name: 'app', inline_rules: ['a'] }).success,
    ).toBe(false);
    expect(
      ProjectOverrideSchema.safeParse({ version: 1, name: 'app', git_exclude: 'true' }).success,
    ).toBe(false);
    expect(
      ProjectOverrideSchema.safeParse({ version: 1, name: 'app', targets: 'claude' }).success,
    ).toBe(false);
    expect(ProjectOverrideSchema.safeParse({ version: 1, name: 'app', profile: '' }).success).toBe(
      false,
    );
    expect(ProjectOverrideSchema.safeParse({ version: 1, unknown_key: true }).success).toBe(false);
    expect(ProjectOverrideSchema.safeParse({ version: 2, name: 'app' }).success).toBe(false);
  });

  it('validates compact .local/machine.yaml, strips legacy fields, and rejects invalid formats', () => {
    const parsed = MachineConfigSchema.parse({
      version: 1,
      global_targets: ['agy', 'claude'],
      skill_link_mode: 'copy',
      external_hubs: { oss: './ext-oss' },
      projects: {
        'my-app': {
          hub: 'oss',
          path: '/tmp/my-app',
          profile: 'ts-cli',
          targets: ['claude'],
          git_exclude: true,
          skill_link_mode: 'junction',
          target_overrides: { claude: { skill_link_mode: 'copy' } },
        },
      },
    });

    expect(parsed).toMatchObject({
      version: 1,
      global_targets: ['agy', 'claude'],
      skill_link_mode: 'copy',
      projects: {
        'my-app': {
          path: '/tmp/my-app',
          profile: 'ts-cli',
          targets: ['claude'],
          git_exclude: true,
        },
      },
    });
    expect(parsed).not.toHaveProperty('external_hubs');
    expect(parsed.projects['my-app']).not.toHaveProperty('hub');

    expect(MachineConfigSchema.parse({})).toEqual({
      version: 1,
      global_targets: ['claude', 'codex', 'pi', 'agy', 'qoder', 'trae'],
      skill_link_mode: 'junction',
      projects: {},
    });
    expect(MachineConfigSchema.safeParse({ version: 2 }).success).toBe(false);
    expect(MachineConfigSchema.safeParse({ version: 1, global_targets: 'claude' }).success).toBe(
      false,
    );
    expect(MachineConfigSchema.safeParse({ version: 1, skill_link_mode: 'symlink' }).success).toBe(
      false,
    );
    expect(
      MachineConfigSchema.safeParse({
        version: 1,
        projects: { app: { path: '/tmp/app' } },
      }).success,
    ).toBe(false);
    expect(
      MachineConfigSchema.safeParse({
        version: 1,
        projects: { app: { path: 123, profile: 'ts-cli' } },
      }).success,
    ).toBe(false);
    expect(
      MachineConfigSchema.safeParse({
        version: 1,
        projects: { app: { path: '/tmp/app', profile: 'ts-cli', targets: 'agy' } },
      }).success,
    ).toBe(false);
  });

  it('derives flat root paths from getHubPaths', () => {
    const root = path.resolve(os.tmpdir(), 'flat-hub-sample').replace(/\\/g, '/');
    const paths = getHubPaths(root);
    expect(paths.configPath).toBe(`${root}/config.yaml`);
    expect(paths.rulesDir).toBe(`${root}/rules`);
    expect(paths.skillsDir).toBe(`${root}/skills`);
    expect(paths.agentsDir).toBe(`${root}/agents`);
    expect(paths.mcpPath).toBe(`${root}/mcp.yaml`);
    expect(paths.profilesDir).toBe(`${root}/profiles`);
    expect(paths.projectsDir).toBe(`${root}/projects`);
    expect(paths.localDir).toBe(`${root}/.local`);
    expect(paths.machineConfigPath).toBe(`${root}/.local/machine.yaml`);
    expect(paths.stateDir).toBe(`${root}/.local/state`);
  });
});

describe('Flat Global Home loaders', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-flat-schema-'));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('loads root config.yaml, profiles/<id>.yaml, projects/<name>.yaml and machine.yaml', async () => {
    const home = path.join(tmpRoot, 'hub');
    await mkdir(path.join(home, 'profiles'), { recursive: true });
    await mkdir(path.join(home, 'projects'), { recursive: true });
    await mkdir(path.join(home, '.local'), { recursive: true });

    await writeFile(
      path.join(home, 'config.yaml'),
      stringifyYaml({
        version: 1,
        rules: ['core/00-core-habits.md'],
        skills: ['builtin:agent-hub-workflow'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(home, 'profiles', 'ts-cli.yaml'),
      stringifyYaml({ version: 1, id: 'ts-cli', rules: ['ts/strict.md'] }),
      'utf8',
    );
    await writeFile(
      path.join(home, 'projects', 'my-app.yaml'),
      stringifyYaml({
        version: 1,
        name: 'my-app',
        profile: 'ts-cli',
        inline_rules: '- Use port 8081.',
        targets: ['claude'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(home, '.local', 'machine.yaml'),
      stringifyYaml({
        version: 1,
        global_targets: ['claude'],
        skill_link_mode: 'junction',
        projects: { 'my-app': { path: '/tmp/my-app', profile: 'ts-cli' } },
      }),
      'utf8',
    );

    const global = await loadGlobalConfig(home);
    expect(global.exists).toBe(true);
    expect(global.config?.rules).toEqual(['core/00-core-habits.md']);

    const profile = await loadFlatProfile(home, 'ts-cli');
    expect(profile.id).toBe('ts-cli');
    expect(profile.rules).toEqual(['ts/strict.md']);

    const project = await loadProjectOverride(home, 'my-app');
    expect(project.inline_rules).toBe('- Use port 8081.');
    expect(project.profile).toBe('ts-cli');

    const machine = await loadMachineConfig(path.join(home, '.local', 'machine.yaml'));
    expect(machine.projects['my-app']?.profile).toBe('ts-cli');
  });

  it('reports missing and invalid flat config files cleanly', async () => {
    const home = path.join(tmpRoot, 'missing-hub');
    const missingGlobal = await loadGlobalConfig(home);
    expect(missingGlobal.exists).toBe(false);

    await mkdir(path.join(home, 'profiles'), { recursive: true });
    await mkdir(path.join(home, 'projects'), { recursive: true });
    await expect(loadFlatProfile(home, 'nope')).rejects.toMatchObject({
      code: 'CONFIG_NOT_FOUND',
    });

    await writeFile(
      path.join(home, 'projects', 'bad.yaml'),
      stringifyYaml({ version: 1, profile: 'ts-cli', hub: 'legacy' }),
      'utf8',
    );
    await expect(loadProjectOverride(home, 'bad')).rejects.toMatchObject({
      code: 'CONFIG_VALIDATION_ERROR',
    });
  });
});

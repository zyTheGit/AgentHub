import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { discoverHubIds, getHubPaths, getNamedHubDir } from '../../src/core/sot/home.js';
import {
  BundleSpecSchema,
  HubManifestSchema,
  MachineConfigSchema,
  OverlaySchema,
  ProfileSchema,
  SystemConfigSchema,
} from '../../src/schema/index.js';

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

describe('Global Home v1.0: BundleSpec, init --global, external_hubs & hub list', () => {
  let tmpRoot: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-v1-home-'));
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

  it('validates isomorphic BundleSpec across SystemConfig, Profile, and Overlay schemas', () => {
    const bundle = {
      rules: ['00-core.md'],
      skills: ['code-review'],
      agents: ['arch-reviewer.md'],
      mcp: ['postgres-dev'],
      settings: {
        permissions: {
          allow: ['Bash(npm test*)'],
          ask: ['Bash(git push*)'],
          deny: ['Read(.env*)'],
        },
        hooks: { PreToolUse: [] },
      },
      ignore: ['secrets/**', '*.pem'],
    };

    expect(BundleSpecSchema.parse(bundle)).toEqual(bundle);
    expect(SystemConfigSchema.parse({ version: 1, ...bundle })).toMatchObject({
      version: 1,
      ...bundle,
    });
    expect(ProfileSchema.parse({ version: 1, id: 'ts-cli', ...bundle })).toMatchObject({
      version: 1,
      id: 'ts-cli',
      ...bundle,
    });
    expect(OverlaySchema.parse({ version: 1, profile: 'ts-cli', ...bundle })).toMatchObject({
      version: 1,
      profile: 'ts-cli',
      ...bundle,
    });
    expect(
      OverlaySchema.parse({
        version: 1,
        profile: 'ts-cli',
        extends: ['personal:engineering-workflow', 'security-audit'],
        ...bundle,
      }),
    ).toMatchObject({
      version: 1,
      profile: 'ts-cli',
      extends: ['personal:engineering-workflow', 'security-audit'],
      ...bundle,
    });
    expect(OverlaySchema.safeParse({ version: 1, profile: 'ts-cli', extends: [''] }).success).toBe(
      false,
    );

    expect(
      HubManifestSchema.parse({
        id: 'work-backend',
        isolated: true,
        forbidden_terms: ['internal-host'],
      }),
    ).toEqual({
      version: 1,
      id: 'work-backend',
      description: '',
      isolated: true,
      forbidden_terms: ['internal-host'],
    });

    expect(
      MachineConfigSchema.parse({
        version: 1,
        global_targets: ['agy', 'claude'],
        external_hubs: { oss: './ext-oss' },
        projects: {
          'my-app': { hub: 'oss', path: '/tmp/my-app', profile: 'default' },
        },
      }),
    ).toMatchObject({
      version: 1,
      global_targets: ['agy', 'claude'],
      skill_link_mode: 'junction',
      external_hubs: { oss: './ext-oss' },
    });
  });

  it('scaffolds Global Home via `ahub init --global` and repo-local via `ahub init`', async () => {
    const hubHome = path.join(tmpRoot, 'global-hub');
    const globalLogs = await runCli([
      'node',
      'ahub',
      '-H',
      hubHome,
      'init',
      '--global',
      '--targets',
      'agy,claude',
    ]);
    expect(globalLogs.some((l) => l.includes('Global Home 初始化成功'))).toBe(true);

    const paths = getHubPaths(hubHome);
    const sysCfg = await readFile(path.join(paths.systemDir, 'config.yaml'), 'utf8');
    expect(sysCfg).toContain('version: 1');
    expect(sysCfg).toContain('00-core-habits.md');

    const defaultHubYaml = await readFile(path.join(paths.hubsDir, 'default', 'hub.yaml'), 'utf8');
    expect(defaultHubYaml).toContain('id: default');
    expect(defaultHubYaml).toContain('isolated: false');

    const machineYaml = await readFile(paths.machineConfigPath, 'utf8');
    expect(machineYaml).toContain('global_targets:');
    expect(machineYaml).toContain('- agy');
    expect(machineYaml).toContain('- claude');

    const repoDir = path.join(tmpRoot, 'my-repo');
    await mkdir(repoDir, { recursive: true });
    const repoLogs = await runCli(['node', 'ahub', 'init', repoDir, '--targets', 'claude,cursor']);
    expect(repoLogs.some((l) => l.includes('.agenthub/ 初始化成功'))).toBe(true);
    const repoCfg = await readFile(path.join(repoDir, '.agenthub', 'config.yaml'), 'utf8');
    expect(repoCfg).toContain('version: 1');
    expect(repoCfg).toContain('cursor');
  });

  it('discovers hubs in hubs/<id>/ and external_hubs and prints them via `ahub hub list`', async () => {
    const hubHome = path.join(tmpRoot, 'multi-hub');
    await runCli(['node', 'ahub', '-H', hubHome, 'init', '--global']);
    const paths = getHubPaths(hubHome);

    const extOssDir = path.join(tmpRoot, 'external-oss-hub');
    await mkdir(extOssDir, { recursive: true });
    await writeFile(
      path.join(extOssDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'oss', isolated: false }),
      'utf8',
    );
    await mkdir(path.join(paths.hubsDir, 'sandbox'), { recursive: true });
    await writeFile(
      path.join(paths.hubsDir, 'sandbox', 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'sandbox', isolated: true }),
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['claude'],
        skill_link_mode: 'junction',
        external_hubs: { oss: extOssDir },
        projects: {},
      }),
      'utf8',
    );

    const ids = await discoverHubIds(paths, { oss: extOssDir });
    expect(ids).toEqual(['default', 'oss', 'sandbox']);
    expect(getNamedHubDir(paths, 'oss', { oss: extOssDir })).toBe(extOssDir.replace(/\\/g, '/'));

    const listLogs = await runCli(['node', 'ahub', '-H', hubHome, 'hub', 'list']);
    const joined = listLogs.join('\n');
    expect(joined).toContain('default');
    expect(joined).toContain('oss');
    expect(joined).toContain('sandbox');
    expect(joined).toContain('[isolated]');
  });
});

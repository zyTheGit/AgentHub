import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { getHubPaths, initGlobalHome, resolveSystem } from '../../src/core/sot/index.js';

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

describe('global config.yaml extends chain composition (Layer 0)', () => {
  let tmpRoot: string;
  let home: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-global-extends-'));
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

  async function seedFlatLayer0(): Promise<void> {
    await initGlobalHome({ home, targets: ['qoder', 'claude'] });
    const paths = getHubPaths(home);
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['qoder', 'claude'],
        skill_link_mode: 'copy',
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
    await writeFile(
      path.join(paths.agentsDir, 'reviewer.md'),
      '# Reviewer\nCheck consistency.\n',
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } },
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

  async function seedExtendsChain(): Promise<void> {
    const paths = getHubPaths(home);

    await mkdir(path.join(paths.rulesDir, 'extra'), { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, 'extra', 'inherited.md'),
      '# Inherited Rule\n',
      'utf8',
    );
    await mkdir(path.join(paths.skillsDir, 'inherited-skill'), { recursive: true });
    await writeFile(
      path.join(paths.skillsDir, 'inherited-skill', 'SKILL.md'),
      '---\nname: inherited-skill\ndescription: inherited\n---\n# Inherited Skill\n',
      'utf8',
    );
    for (const version of ['v1', 'v2']) {
      await mkdir(path.join(paths.skillsDir, version, 'conflict'), { recursive: true });
      await writeFile(
        path.join(paths.skillsDir, version, 'conflict', 'SKILL.md'),
        `---\nname: conflict\ndescription: ${version}\n---\n# ${version}\n`,
        'utf8',
      );
    }
    await writeFile(
      path.join(paths.agentsDir, 'inherited-agent.md'),
      '# Inherited Agent\n',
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
          'inherited-mcp': { command: 'node', args: ['inherited.js'], enabled: true },
        },
      }),
      'utf8',
    );

    await mkdir(paths.profilesDir, { recursive: true });
    await writeFile(
      path.join(paths.profilesDir, 'base.yaml'),
      stringifyYaml({
        version: 1,
        id: 'base',
        rules: ['extra/inherited.md'],
        skills: ['inherited-skill', 'v1/conflict'],
        agents: ['inherited-agent.md'],
        mcp: ['inherited-mcp'],
        settings: {
          permissions: { allow: ['Bash(base*)'] },
          hooks: { shared: 'from-base', baseOnly: true },
        },
        ignore: ['base.log'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'derived.yaml'),
      stringifyYaml({
        version: 1,
        id: 'derived',
        extends: ['base'],
        settings: {
          permissions: { allow: ['Bash(derived*)'] },
          hooks: { derivedOnly: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        extends: ['derived'],
        rules: ['core/*', 'ts/strict'],
        skills: ['code-review', 'builtin:agent-hub-workflow', 'v2/conflict'],
        agents: ['reviewer.md'],
        mcp: ['context7'],
        settings: {
          permissions: { allow: ['Bash(config*)'] },
          hooks: { shared: 'from-config' },
        },
        ignore: ['config.log'],
      }),
      'utf8',
    );
  }

  it('composes extends chain base-first with config.yaml winning', async () => {
    await seedFlatLayer0();
    await seedExtendsChain();

    const system = await resolveSystem(home);

    expect(system.ruleSegments.map((s) => s.name)).toEqual([
      'extra/inherited.md',
      'core/00-core-habits.md',
      'ts/strict.md',
    ]);
    expect(system.ruleSegments.every((s) => s.layer === 'global')).toBe(true);
    // 同名技能以更靠后的声明取值，但 Map 保留首次插入顺序
    expect(system.skills.map((s) => s.name)).toEqual([
      'inherited-skill',
      'conflict',
      'code-review',
      'agent-hub-workflow',
    ]);
    const conflict = system.skills.find((s) => s.name === 'conflict');
    expect(conflict?.sourceDir.replace(/\\/g, '/')).toContain('/v2/conflict');
    expect(system.agents.map((a) => a.name)).toEqual(['inherited-agent', 'reviewer']);
    expect(Object.keys(system.mcpServers).sort()).toEqual(['context7', 'inherited-mcp']);
    expect(system.mcpServers.context7?.env?.API_KEY).toBe(`\${CONTEXT7_API_KEY}`);
    expect(system.settings?.permissions?.allow).toEqual([
      'Bash(base*)',
      'Bash(derived*)',
      'Bash(config*)',
    ]);
    expect(system.settings?.hooks).toMatchObject({
      baseOnly: true,
      derivedOnly: true,
      shared: 'from-config',
    });
    expect(system.ignore).toEqual(['base.log', 'config.log']);
    expect(system.unmatchedAssets).toEqual([]);
  });

  it('projects inherited profile assets via ahub sync --system', async () => {
    await seedFlatLayer0();
    await seedExtendsChain();
    const qoderDir = path.join(fakeUserHome, '.qoder');

    const logs = await runCli(['node', 'ahub', '-H', home, 'sync', '--system']);
    expect(logs.some((l) => l.includes('[System]'))).toBe(true);

    const agents = await readFile(path.join(qoderDir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# Inherited Rule');
    expect(agents).toContain('# Core Habits');
    expect(await exists(path.join(qoderDir, 'skills', 'inherited-skill', 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(qoderDir, 'agents', 'inherited-agent.md'))).toBe(true);
    const settings = JSON.parse(await readFile(path.join(qoderDir, 'settings.json'), 'utf8')) as {
      mcpServers?: Record<string, { env?: Record<string, string> }>;
    };
    expect(settings.mcpServers?.['inherited-mcp']).toBeDefined();
    expect(settings.mcpServers?.context7?.env?.API_KEY).toBe(`\${CONTEXT7_API_KEY}`);
  });

  it('rejects invalid, cyclic, or missing extends refs with AgentHubError', async () => {
    await seedFlatLayer0();
    const paths = getHubPaths(home);

    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, extends: ['other:base'] }),
      'utf8',
    );
    await expect(resolveSystem(home)).rejects.toMatchObject({
      code: 'CONFIG_VALIDATION_ERROR',
      exitCode: 2,
      hint: expect.any(String),
    });

    await writeFile(paths.configPath, stringifyYaml({ version: 1, extends: ['ghost'] }), 'utf8');
    await expect(resolveSystem(home)).rejects.toMatchObject({
      code: 'PROFILE_NOT_FOUND',
      exitCode: 2,
      hint: expect.any(String),
    });

    await writeFile(
      path.join(paths.profilesDir, 'a.yaml'),
      stringifyYaml({ version: 1, id: 'a', extends: ['b'] }),
      'utf8',
    );
    await writeFile(
      path.join(paths.profilesDir, 'b.yaml'),
      stringifyYaml({ version: 1, id: 'b', extends: ['a'] }),
      'utf8',
    );
    await writeFile(paths.configPath, stringifyYaml({ version: 1, extends: ['a'] }), 'utf8');
    await expect(resolveSystem(home)).rejects.toMatchObject({
      code: 'CYCLE_DETECTED',
      exitCode: 2,
    });
  });
});

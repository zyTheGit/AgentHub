import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import {
  addProject,
  getHubPaths,
  initGlobalHome,
  loadMachineConfig,
} from '../../src/core/sot/index.js';
import { syncProject } from '../../src/core/sync/index.js';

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

function captureHelp(cmd: ReturnType<typeof buildCli>): string {
  let out = '';
  cmd.configureOutput({
    writeOut: (str) => {
      out += str;
    },
  });
  cmd.outputHelp();
  return out;
}

async function writeSkill(dir: string, name: string, description = name): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
    'utf8',
  );
}

describe('remove commands & cleanup', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let fakeConfigRoot: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-remove-test-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    fakeConfigRoot = path.join(fakeUserHome, '.config', 'agent-hub');
    await mkdir(fakeUserHome, { recursive: true });

    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = fakeConfigRoot;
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

  it('exposes slim detach/restore commands and removes multi-hub CLI surface', () => {
    const program = buildCli();
    const rootHelp = captureHelp(program);
    expect(rootHelp).toContain('ahub detach <项目名>');
    expect(rootHelp).toContain('ahub detach --local');
    expect(rootHelp).toContain('ahub restore');
    expect(rootHelp).not.toContain('--hub');
    expect(rootHelp).not.toContain('ahub hub');

    const detachCmd = program.commands.find((c) => c.name() === 'detach');
    expect(detachCmd).toBeDefined();
    const detachHelp = detachCmd ? captureHelp(detachCmd) : '';
    expect(detachHelp).toContain('--local');
    expect(detachHelp).toContain('--dry-run');
    expect(detachHelp).not.toContain('--hub');
    expect(detachHelp).not.toContain('--purge-overlay');

    expect(program.commands.find((c) => c.name() === 'hub')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'restore')).toBeDefined();
    expect(program.commands.find((c) => c.name() === 'remove')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'learn')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'advise')).toBeUndefined();
    expect(program.commands.find((c) => c.name() === 'template')).toBeUndefined();

    const projectCmd = program.commands.find((c) => c.name() === 'project');
    expect(projectCmd?.commands.find((c) => c.name() === 'remove')).toBeUndefined();
    const addCmd = projectCmd?.commands.find((c) => c.name() === 'add');
    expect(addCmd?.options.some((o) => o.long === '--hub')).toBe(false);
  });

  it('detach cleans MCP projections, project override targets, and fingerprints while preserving user content', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const skillDir = path.join(paths.skillsDir, 'demo-skill');
    await writeSkill(skillDir, 'demo-skill', 'demo skill');
    await writeFile(
      path.join(paths.profilesDir, 'default.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        description: 'default dev',
        skills: ['demo-skill'],
        mcp: ['managedMcp'],
      }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          managedMcp: {
            command: 'npx',
            args: ['-y', 'managed-mcp'],
            enabled: true,
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(hubHome, 'custom-targets.yaml'),
      stringifyYaml({
        version: 1,
        targets: {
          'my-cursor': {
            extends: 'cursor',
            home_root: '~/.my-cursor',
            description: 'Custom Cursor Variant',
          },
        },
      }),
      'utf8',
    );

    const projectDir = path.join(tmpRoot, 'demo-app');
    await mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# User Custom Project Guide\n\nKeep me forever!\n',
      'utf8',
    );
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            'user-custom-server': { command: 'user-cmd', args: ['--opt'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await mkdir(path.join(projectDir, '.pi'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.pi', 'settings.json'),
      JSON.stringify({ theme: 'dark' }, null, 2),
      'utf8',
    );
    await mkdir(path.join(projectDir, '.codex'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.codex', 'config.toml'),
      '# User Header\nmodel = "gpt-5"\n\n# User Footer\ntimeout = 60\n',
      'utf8',
    );

    await addProject(hubHome, { path: projectDir, profile: 'default' });

    const projectYamlPath = path.join(paths.projectsDir, 'demo-app.yaml');
    await writeFile(
      projectYamlPath,
      stringifyYaml({
        version: 1,
        name: 'demo-app',
        profile: 'default',
        targets: ['claude', 'codex', 'pi', 'qoder', 'trae', 'cursor', 'gemini'],
        git_exclude: true,
      }),
      'utf8',
    );

    await syncProject(hubHome, 'demo-app');
    const fpPath = path.join(paths.stateDir, 'fingerprints', 'demo-app.json');
    expect(await exists(fpPath)).toBe(true);
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(true);
    expect(await exists(path.join(projectDir, '.cursor', 'mcp.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.qoder', 'settings.local.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.trae', 'mcp.json'))).toBe(true);

    const dryLogs = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'detach',
      'demo-app',
      '--dry-run',
    ]);
    expect(dryLogs.some((line) => line.includes('[Dry-Run]'))).toBe(true);
    expect(await exists(fpPath)).toBe(true);

    const logs = await runCli(['node', 'ahub', '--home', hubHome, 'detach', 'demo-app']);
    expect(logs.some((line) => line.includes('解绑项目: demo-app'))).toBe(true);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['demo-app']).toBeUndefined();
    expect(await exists(fpPath)).toBe(false);

    const agentsAfter = await readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(agentsAfter).toContain('# User Custom Project Guide');
    expect(agentsAfter).toContain('Keep me forever!');
    expect(agentsAfter).not.toContain('BEGIN AGENTHUB');

    const claudeMcpAfter = JSON.parse(
      await readFile(path.join(projectDir, '.mcp.json'), 'utf8'),
    ) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeMcpAfter.mcpServers['user-custom-server']).toBeDefined();
    expect(claudeMcpAfter.mcpServers.managedMcp).toBeUndefined();

    const piAfter = JSON.parse(
      await readFile(path.join(projectDir, '.pi', 'settings.json'), 'utf8'),
    ) as { theme?: string; mcpServers?: unknown };
    expect(piAfter.theme).toBe('dark');
    expect(piAfter.mcpServers).toBeUndefined();

    const codexAfter = await readFile(path.join(projectDir, '.codex', 'config.toml'), 'utf8');
    expect(codexAfter).toContain('model = "gpt-5"');
    expect(codexAfter).toContain('timeout = 60');
    expect(codexAfter).not.toContain('# BEGIN AGENTHUB');

    expect(await exists(path.join(projectDir, '.qoder'))).toBe(false);
    expect(await exists(path.join(projectDir, '.trae'))).toBe(false);
    expect(await exists(path.join(projectDir, '.cursor'))).toBe(false);
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(false);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);

    // 扁平项目补丁文件保持完好
    expect(await exists(projectYamlPath)).toBe(true);
    expect(await exists(path.join(skillDir, 'SKILL.md'))).toBe(true);
  });

  it('supports removing a project by directory path via ahub detach <path>', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);

    const projectDir = path.join(tmpRoot, 'path-target-app');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'path-target-app', devDependencies: { typescript: '^5.9.0' } }),
      'utf8',
    );
    await addProject(hubHome, {
      path: projectDir,
      name: 'custom-logical-name',
      profile: 'default',
    });
    await writeFile(
      path.join(paths.projectsDir, 'custom-logical-name.yaml'),
      stringifyYaml({
        version: 1,
        name: 'custom-logical-name',
        profile: 'default',
        targets: ['claude', 'gemini'],
      }),
      'utf8',
    );

    await syncProject(hubHome, 'custom-logical-name');
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'detach', projectDir]);

    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['custom-logical-name']).toBeUndefined();
    expect(await exists(path.join(projectDir, 'GEMINI.md'))).toBe(false);
    expect(
      await exists(path.join(paths.stateDir, 'fingerprints', 'custom-logical-name.json')),
    ).toBe(false);
  });

  it('keeps the shared projects/<name>.yaml source config after detaching a project', async () => {
    await initGlobalHome({ home: hubHome });
    const paths = getHubPaths(hubHome);
    const projectDir = path.join(tmpRoot, 'keep-source-app');
    await mkdir(projectDir, { recursive: true });

    await addProject(hubHome, {
      path: projectDir,
      name: 'keep-source-app',
      profile: 'default',
    });

    const projectFile = path.join(paths.projectsDir, 'keep-source-app.yaml');
    expect(await exists(projectFile)).toBe(true);

    await runCli(['node', 'ahub', '--home', hubHome, 'detach', 'keep-source-app']);

    expect(await exists(projectFile)).toBe(true);
    const machineAfter = await loadMachineConfig(paths.machineConfigPath);
    expect(machineAfter.projects['keep-source-app']).toBeUndefined();
  });
});

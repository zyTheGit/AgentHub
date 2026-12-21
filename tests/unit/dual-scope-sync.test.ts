import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { runDoctor } from '../../src/core/doctor/index.js';
import { getHubPaths, initLegacyHub, loadMachineConfig } from '../../src/core/sot/index.js';
import {
  buildAgyProjectPluginId,
  SKILL_MANIFEST_FILE,
  syncProject,
  syncSystem,
} from '../../src/core/sync/index.js';

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function runCli(argv: string[]): Promise<{ logs: string[]; warns: string[] }> {
  const logs: string[] = [];
  const warns: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  });
  try {
    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(argv);
    return { logs, warns };
  } finally {
    logSpy.mockRestore();
    warnSpy.mockRestore();
  }
}

async function seedHubs(hubHome: string) {
  const paths = getHubPaths(hubHome);
  const personalDir = path.join(paths.hubsDir, 'personal');
  const workDir = path.join(paths.hubsDir, 'work');
  await mkdir(path.join(personalDir, 'profiles', 'personal-dev', 'rules'), { recursive: true });
  await mkdir(path.join(workDir, 'profiles'), { recursive: true });
  await mkdir(path.join(workDir, 'skills'), { recursive: true });
  await mkdir(path.join(workDir, 'agents'), { recursive: true });
  await mkdir(path.join(workDir, 'mcp'), { recursive: true });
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
  return { paths, personalDir, workDir };
}

describe('dual-scope sync, AGY plugin MCP, Qoder routing, Manifest GC & CLI flows', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;
  let prevHubHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-dual-sync-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    prevHubHome = process.env.AGENT_HUB_HOME;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    delete process.env.AGENT_HUB_HOME;
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    await initLegacyHub({ home: hubHome });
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

  it('enforces Always-On single slot, scoped rules, AGY Workspace Plugin MCP (env strip + variables + no global leak), and Qoder local/shared MCP dedup', async () => {
    const { paths, personalDir, workDir } = await seedHubs(hubHome);
    const workProj = path.join(tmpRoot, 'acme-order-api');
    const persProj = path.join(tmpRoot, 'my-personal-app');
    await mkdir(path.join(workProj, '.git', 'info'), { recursive: true });
    await mkdir(path.join(persProj, '.git', 'info'), { recursive: true });

    const sysSkillDir = path.join(paths.skillsDir, 'code-review');
    await mkdir(sysSkillDir, { recursive: true });
    await writeFile(
      path.join(sysSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: review code\n---\n# review\n',
      'utf8',
    );
    await mkdir(path.join(paths.rulesDir, 'core'), { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, 'core', '00-core-habits.md'),
      '# Core Habits\nAlways run verification gates.\n',
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({
        version: 1,
        rules: ['core/*'],
        skills: ['code-review'],
        agents: [],
      }),
      'utf8',
    );
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: {
          'global-util': { command: 'npx', args: ['-y', 'global-util'], enabled: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(hubHome, 'custom-targets.yaml'),
      stringifyYaml({
        targets: {
          'qoder-cn': { extends: 'qoder', home_root: '~/.qoder-cn', description: 'Qoder CN' },
        },
      }),
      'utf8',
    );

    const workProfDir = path.join(workDir, 'profiles', 'work-api');
    await mkdir(path.join(workProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-api',
        rules: ['10-always.md', '20-sql.md'],
        skills: ['system:code-review'],
        agents: ['agy-ready', 'qoder-only'],
        mcp: ['postgres-acme-order'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(workProfDir, 'rules', '10-always.md'),
      '# Always Backend Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(workProfDir, 'rules', '20-sql.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.sql"\n---\n# SQL Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(workDir, 'agents', 'agy-ready.md'),
      '---\nsubagent: true\nmainAgent: false\n---\n# AGY Subagent\n',
      'utf8',
    );
    await writeFile(
      path.join(workDir, 'agents', 'qoder-only.md'),
      '# Plain Qoder Agent without subagent frontmatter\n',
      'utf8',
    );

    const sameEnvPlaceholder = `\${SAME_KEY}`;
    const hostPlaceholder = `\${ACME_ORDER_DB_HOST}`;
    const tokenPlaceholder = `\${API_BEARER_TOKEN}`;
    await writeFile(
      path.join(workDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: {
          'postgres-acme-order': {
            transport: 'stdio',
            command: 'node',
            args: ['server.js'],
            cwd: './tools/mcp',
            env: {
              SAME_KEY: sameEnvPlaceholder,
              PG_HOST: hostPlaceholder,
            },
            enabled: true,
          },
          'http-api': {
            transport: 'http',
            url: 'https://api.example.com/mcp',
            headers: {
              Authorization: `Bearer ${tokenPlaceholder}`,
            },
            enabled: true,
          },
          'legacy-sse': {
            transport: 'sse',
            url: 'https://legacy.example.com/sse',
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    await mkdir(path.join(personalDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(personalDir, 'mcp', 'pers-tool.yaml'),
      stringifyYaml({
        servers: {
          'pers-tool': { command: 'npx', args: ['-y', 'pers-tool'], enabled: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'personal-dev', rules: ['10-ts.md'], mcp: ['pers-tool'] }),
      'utf8',
    );
    await writeFile(
      path.join(personalDir, 'profiles', 'personal-dev', 'rules', '10-ts.md'),
      '# Personal TS Rule\n',
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder', 'qoder-cn'],
        skill_link_mode: 'copy',
        projects: {
          'acme-order-api': {
            hub: 'work',
            path: workProj,
            profile: 'work-api',
            targets: ['agy', 'qoder', 'claude'],
            git_exclude: true,
          },
          'my-personal-app': {
            hub: 'personal',
            path: persProj,
            profile: 'personal-dev',
            targets: ['claude', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    // 1. System sync
    await syncSystem(hubHome, { userHomeDir: fakeUserHome });
    const agySystemAgentsPath = path.join(
      fakeUserHome,
      '.gemini',
      'config',
      'plugins',
      'agenthub-global',
      'rules',
      'AGENTS.md',
    );
    expect(await exists(agySystemAgentsPath)).toBe(true);
    expect(
      await exists(path.join(fakeUserHome, '.gemini', 'config', 'skills', 'code-review')),
    ).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review'))).toBe(false);
    const qoderSystemAgentsPath = path.join(fakeUserHome, '.qoder', 'AGENTS.md');
    expect(await exists(qoderSystemAgentsPath)).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder-cn', 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder-cn', 'settings.json'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder', 'agents'))).toBe(false);

    const agySystemAgents = await readFile(agySystemAgentsPath, 'utf8');
    const qoderSystemAgents = await readFile(qoderSystemAgentsPath, 'utf8');
    for (const content of [agySystemAgents, qoderSystemAgents]) {
      expect(content).toContain('## 层级冲突裁决（System vs Project）');
      expect(content).toContain('不可覆盖红线（System 优先）');
      expect(content).toContain('可覆盖约定（Project 优先）');
    }

    // 2. Work project sync
    const workReport = await syncProject(hubHome, 'acme-order-api', { userHomeDir: fakeUserHome });
    expect(workReport.deduplicatedSkills).toEqual(['code-review']);
    expect(workReport.notices?.some((n) => n.code === 'AGY_AGENT_SKIPPED')).toBe(true);
    expect(workReport.notices?.some((n) => n.code === 'MCP_SSE_UNSUPPORTED')).toBe(true);
    expect(workReport.agyPluginGuides?.length).toBe(1);

    const workAgents = await readFile(path.join(workProj, 'AGENTS.md'), 'utf8');
    expect(workAgents).toContain('# Always Backend Rule');
    expect(workAgents).not.toContain('# SQL Rule');
    expect(await exists(path.join(workProj, '.agents', 'rules', '01-20-sql.md'))).toBe(true);
    expect(await exists(path.join(workProj, '.agents', 'rules', '01-10-always.md'))).toBe(false);
    expect(await exists(path.join(workProj, '.qoder', 'rules', '01-20-sql.md'))).toBe(true);
    expect(await exists(path.join(workProj, '.claude', 'rules', '01-20-sql.md'))).toBe(true);

    expect(await exists(path.join(workProj, '.agents', 'agents', 'agy-ready.md'))).toBe(true);
    expect(await exists(path.join(workProj, '.agents', 'agents', 'qoder-only.md'))).toBe(false);
    expect(await exists(path.join(workProj, '.qoder', 'agents', 'qoder-only.md'))).toBe(true);

    const pluginId = buildAgyProjectPluginId('work', 'acme-order-api');
    const pluginMcpRaw = await readFile(
      path.join(workProj, '.agents', 'plugins', pluginId, 'mcp_config.json'),
      'utf8',
    );
    const pluginMcp = JSON.parse(pluginMcpRaw) as {
      mcpServers: Record<string, { type?: string; cwd?: string; env?: Record<string, string> }>;
      variables?: Array<{ name: string }>;
    };
    expect(pluginMcp.mcpServers['postgres-acme-order']).toBeDefined();
    expect(pluginMcp.mcpServers['postgres-acme-order']?.type).toBeUndefined();
    expect(path.isAbsolute(pluginMcp.mcpServers['postgres-acme-order']?.cwd ?? '')).toBe(true);
    expect(pluginMcp.mcpServers['postgres-acme-order']?.env?.SAME_KEY).toBeUndefined();
    expect(pluginMcp.mcpServers['postgres-acme-order']?.env?.PG_HOST).toBeDefined();
    expect(pluginMcp.mcpServers['legacy-sse']).toBeUndefined();
    expect((pluginMcp.variables ?? []).map((v) => v.name).sort()).toEqual([
      'ACME_ORDER_DB_HOST',
      'API_BEARER_TOKEN',
    ]);

    const agyGlobalMcp = JSON.parse(
      await readFile(path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    expect(agyGlobalMcp.mcpServers['global-util']).toBeDefined();
    expect(agyGlobalMcp.mcpServers['postgres-acme-order']).toBeUndefined();

    expect(await exists(path.join(workProj, '.qoder', 'settings.local.json'))).toBe(true);
    expect(await exists(path.join(workProj, '.qoder', 'mcp.json'))).toBe(false);

    // 3. Personal project with git_exclude: false -> claude & qoder dedup merge into single .mcp.json
    const persReport = await syncProject(hubHome, 'my-personal-app', { userHomeDir: fakeUserHome });
    const mcpWrites = persReport.writtenFiles.filter((f) => f.endsWith('.mcp.json'));
    expect(mcpWrites).toHaveLength(1);
    expect(await exists(path.join(persProj, '.mcp.json'))).toBe(true);
    expect(await exists(path.join(persProj, '.qoder', 'settings.local.json'))).toBe(false);
  });

  it('performs Manifest-precise GC without touching unmanaged files like custom-e2e-testing or .claude/plans', async () => {
    const { paths, personalDir, workDir } = await seedHubs(hubHome);
    const projDir = path.join(tmpRoot, 'legacy-fe-app');
    await mkdir(path.join(projDir, '.git', 'info'), { recursive: true });

    const managedSkillDir = path.join(workDir, 'skills', 'managed-skill');
    await mkdir(managedSkillDir, { recursive: true });
    await writeFile(
      path.join(managedSkillDir, 'SKILL.md'),
      '---\nname: managed-skill\ndescription: managed\n---\n# managed\n',
      'utf8',
    );
    const workProfDir = path.join(workDir, 'profiles', 'fe');
    await mkdir(path.join(workProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'fe',
        rules: ['10-fe.md', '20-scoped.md'],
        skills: ['managed-skill'],
      }),
      'utf8',
    );
    await writeFile(path.join(workProfDir, 'rules', '10-fe.md'), '# FE Always\n', 'utf8');
    await writeFile(
      path.join(workProfDir, 'rules', '20-scoped.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.tsx"\n---\n# React Scoped\n',
      'utf8',
    );
    await writeFile(
      path.join(workDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: { 'postgres-acme-order': { command: 'npx', args: ['-y', 'pg'], enabled: true } },
      }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder', 'claude'],
        skill_link_mode: 'copy',
        projects: {
          'legacy-fe-app': {
            hub: 'work',
            path: projDir,
            profile: 'fe',
            targets: ['agy', 'qoder', 'claude'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

    await mkdir(path.join(projDir, '.agents', 'rules'), { recursive: true });
    await writeFile(
      path.join(projDir, '.agents', 'rules', '01-10-fe.md'),
      '<!-- Source: profile:work:fe/10-fe.md -->\n\n# FE Always\n',
      'utf8',
    );
    await writeFile(
      path.join(projDir, '.agents', 'rules', 'team-handwritten.md'),
      '# Team Handwritten Rule (no Source marker)\n',
      'utf8',
    );

    const unmanagedSkill = path.join(projDir, '.claude', 'skills', 'custom-e2e-testing');
    await mkdir(unmanagedSkill, { recursive: true });
    await writeFile(path.join(unmanagedSkill, 'SKILL.md'), '# Unmanaged Team Skill\n', 'utf8');
    await mkdir(path.join(projDir, '.claude', 'plans'), { recursive: true });
    await writeFile(path.join(projDir, '.claude', 'plans', 'roadmap.md'), '# Plan\n', 'utf8');

    const staleSkillCopy = path.join(projDir, '.claude', 'skills', 'old-hub-skill');
    await mkdir(staleSkillCopy, { recursive: true });
    await writeFile(
      path.join(staleSkillCopy, SKILL_MANIFEST_FILE),
      JSON.stringify({
        version: 1,
        skillName: 'old-hub-skill',
        sourceDir: path.join(personalDir, 'skills', 'old-hub-skill'),
      }),
      'utf8',
    );

    await mkdir(path.join(projDir, '.qoder'), { recursive: true });
    await syncProject(hubHome, 'legacy-fe-app', { userHomeDir: fakeUserHome });
    expect(await exists(path.join(projDir, '.agents', 'rules', '01-20-scoped.md'))).toBe(true);
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'fe', rules: ['10-fe.md'], skills: [] }),
      'utf8',
    );
    const gcReport = await syncProject(hubHome, 'legacy-fe-app', { userHomeDir: fakeUserHome });
    expect((gcReport.removedStaleItems?.length ?? 0) > 0).toBe(true);
    expect(await exists(path.join(projDir, '.agents', 'rules', '01-20-scoped.md'))).toBe(false);
    expect(await exists(path.join(projDir, '.claude', 'skills', 'managed-skill'))).toBe(false);
    expect(await exists(path.join(projDir, '.agents', 'rules', 'team-handwritten.md'))).toBe(true);
    expect(await exists(path.join(unmanagedSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(projDir, '.claude', 'plans', 'roadmap.md'))).toBe(true);
  });

  it('supports CLI sync flags, named hub restore, and ahub detach --hub work with zero residual errors', async () => {
    const { paths, personalDir, workDir } = await seedHubs(hubHome);
    const workProj = path.join(tmpRoot, 'work-cli-app');
    const persProj = path.join(tmpRoot, 'pers-cli-app');
    await mkdir(path.join(workProj, '.git', 'info'), { recursive: true });
    await mkdir(path.join(persProj, '.git', 'info'), { recursive: true });
    await mkdir(path.join(paths.rulesDir, 'core'), { recursive: true });
    await writeFile(
      path.join(paths.rulesDir, 'core', '00-core-habits.md'),
      '# Core Habits\nVerify before commit.\n',
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'] }),
      'utf8',
    );

    const workProfDir = path.join(workDir, 'profiles', 'work-fe');
    await mkdir(path.join(workProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'work-fe', rules: ['10-work.md'] }),
      'utf8',
    );
    await writeFile(path.join(workProfDir, 'rules', '10-work.md'), '# Work Rule\n', 'utf8');
    await writeFile(
      path.join(personalDir, 'profiles', 'personal-dev', 'rules', '10-pers.md'),
      '# Pers Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'personal-dev', rules: ['10-pers.md'] }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'copy',
        projects: {
          'work-cli-app': {
            hub: 'work',
            path: workProj,
            profile: 'work-fe',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
          'pers-cli-app': {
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

    // 1. Single-project sync before system sync -> prints system drift reminder
    const singleOut = await runCli(['node', 'ahub', '--home', hubHome, 'sync', 'pers-cli-app']);
    expect(singleOut.logs.some((l) => l.includes('[Project]'))).toBe(true);
    expect(singleOut.logs.some((l) => l.includes('ahub sync --system'))).toBe(true);

    // 2. Default `ahub sync` runs System + All Projects
    const allOut = await runCli(['node', 'ahub', '--home', hubHome, 'sync']);
    expect(allOut.logs.some((l) => l.includes('[System]'))).toBe(true);
    expect(allOut.logs.some((l) => l.includes('work-cli-app'))).toBe(true);
    expect(await exists(path.join(workProj, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(workProj, '.git', 'info', 'exclude'))).toBe(true);

    // 3. `ahub detach --hub work --dry-run` previews without mutating disk
    const detachDry = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'detach',
      '--hub',
      'work',
      '--dry-run',
    ]);
    expect(detachDry.logs.some((l) => l.includes('[Dry-Run]'))).toBe(true);
    expect(detachDry.logs.some((l) => l.includes('AGY 本机 Workspace Plugin'))).toBe(true);
    expect(await exists(path.join(workProj, 'AGENTS.md'))).toBe(true);

    // 4. Real `ahub detach --hub work` removes work projections, exclude block & registration
    const detachReal = await runCli(['node', 'ahub', '--home', hubHome, 'detach', '--hub', 'work']);
    expect(detachReal.logs.some((l) => l.includes('系统级跨域复检通过'))).toBe(true);
    expect(await exists(path.join(workProj, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(persProj, 'AGENTS.md'))).toBe(true);

    const machineAfterDetach = await loadMachineConfig(paths.machineConfigPath);
    expect(Object.keys(machineAfterDetach.projects)).toEqual(['pers-cli-app']);

    // Delete work hub dir to simulate pure personal/default environment after detaching work hub
    await rm(workDir, { recursive: true, force: true });
    const postDoctor = await runDoctor(hubHome, { userHomeDir: fakeUserHome });
    expect(postDoctor.summary.errors).toBe(0);
    expect(postDoctor.summary.passed).toBe(true);

    // 5. `ahub hub restore` auto-discovers remaining hubs, syncs system scope & lists missing env vars
    await rm(paths.localDir, { recursive: true, force: true });
    const envPlaceholder = `\${CLI_RESTORE_TOKEN}`;
    await writeFile(
      paths.mcpPath,
      stringifyYaml({
        servers: { 'sys-mcp': { command: 'npx', args: ['-y', 't'], env: { T: envPlaceholder } } },
      }),
      'utf8',
    );
    const restoreOut = await runCli(['node', 'ahub', '--home', hubHome, 'hub', 'restore']);
    expect(restoreOut.logs.some((l) => l.includes('已发现配置库'))).toBe(true);
    expect(restoreOut.logs.some((l) => l.includes('[System] 系统级配置已自动同步'))).toBe(true);
    expect(restoreOut.warns.some((l) => l.includes('CLI_RESTORE_TOKEN'))).toBe(true);
  });

  it('covers verifier regressions: disabled-target legacy prune, zero-write dryRun lock, project-tagged 24KB error, and AGY variable mapping CLI copy', async () => {
    const { paths, workDir } = await seedHubs(hubHome);
    const projDir = path.join(tmpRoot, 'regress-app');
    await mkdir(path.join(projDir, '.git', 'info'), { recursive: true });

    const workProfDir = path.join(workDir, 'profiles', 'work-reg');
    await mkdir(path.join(workProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(workProfDir, 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work-reg',
        rules: ['10-base.md'],
        mcp: ['postgres-acme-order'],
      }),
      'utf8',
    );
    await writeFile(path.join(workProfDir, 'rules', '10-base.md'), '# Base Rule\n', 'utf8');

    const hostVar = `\${ACME_ORDER_DB_HOST}`;
    const authVar = `\${API_TOKEN}`;
    await writeFile(
      path.join(workDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: {
          'postgres-acme-order': {
            transport: 'stdio',
            command: 'node',
            args: ['db.js'],
            env: { PG_HOST: hostVar },
            enabled: true,
          },
          'http-svc': {
            transport: 'http',
            url: 'https://api.example.com/mcp',
            headers: { Authorization: `Bearer ${authVar}` },
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'copy',
        projects: {
          'regress-app': {
            hub: 'work',
            path: projDir,
            profile: 'work-reg',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

    await rm(paths.stateDir, { recursive: true, force: true });
    await syncSystem(hubHome, { dryRun: true, userHomeDir: fakeUserHome });
    await syncProject(hubHome, 'regress-app', { dryRun: true, userHomeDir: fakeUserHome });
    expect(await exists(path.join(paths.stateDir, 'sync.lock'))).toBe(false);

    const cliOut = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'sync',
      'regress-app',
      '--dry-run',
    ]);
    const joinedLogs = cliOut.logs.join('\n');
    expect(joinedLogs).toContain('映射字段: PG_HOST, MCP: postgres-acme-order');
    expect(joinedLogs).toContain('映射字段: header:Authorization, MCP: http-svc');
    expect(joinedLogs).not.toContain(`\${PG_HOST}`);
    expect(joinedLogs).not.toContain(`\${header:Authorization}`);

    await writeFile(
      path.join(workProfDir, 'rules', '10-base.md'),
      `# Huge Rule\n\n${'x'.repeat(25_000)}\n`,
      'utf8',
    );
    await expect(
      syncProject(hubHome, 'regress-app', { dryRun: true, userHomeDir: fakeUserHome }),
    ).rejects.toMatchObject({
      code: 'RULE_FILE_SIZE_EXCEEDED',
      message: expect.stringContaining('[regress-app]'),
    });

    const forcedRes = await syncProject(hubHome, 'regress-app', {
      dryRun: true,
      force: true,
      userHomeDir: fakeUserHome,
    });
    expect(
      forcedRes.notices?.some(
        (n) => n.code === 'RULE_FILE_SIZE_EXCEEDED_FORCED' && n.message.includes('[regress-app]'),
      ),
    ).toBe(true);
  });
});

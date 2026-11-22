import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { runDoctor } from '../../src/core/doctor/index.js';
import { getHubPaths, initHub, loadMachineConfig } from '../../src/core/sot/index.js';
import {
  buildAgyProjectPluginId,
  pruneLegacyProject,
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

describe('dual-scope sync, AGY plugin MCP, Qoder routing, Manifest GC, prune-legacy & CLI flows', () => {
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
    await initHub({ home: hubHome });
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
    const paths = getHubPaths(hubHome);
    const compProj = path.join(tmpRoot, 'acme-order-api');
    const persProj = path.join(tmpRoot, 'my-personal-app');
    await mkdir(path.join(compProj, '.git', 'info'), { recursive: true });
    await mkdir(path.join(persProj, '.git', 'info'), { recursive: true });

    // Prepare system skill & system MCP + custom target qoder-cn
    const sysSkillDir = path.join(paths.personalDir, 'skills', 'code-review');
    await mkdir(sysSkillDir, { recursive: true });
    await writeFile(
      path.join(sysSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: review code\n---\n# review\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({
        id: 'global',
        rules: ['00-core-habits'],
        skills: ['code-review'],
        agents: [],
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'mcp.yaml'),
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

    // Company profile with always + scoped rules, 2 agents (1 with subagent:, 1 without), and company MCP
    const compProfDir = path.join(paths.companyDir, 'profiles', 'comp-api');
    await mkdir(path.join(compProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({
        id: 'comp-api',
        rules: ['10-always.md', '20-sql.md'],
        skills: ['personal:code-review'],
        agents: ['agy-ready', 'qoder-only'],
        mcp: ['postgres-acme-order'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(compProfDir, 'rules', '10-always.md'),
      '# Always Backend Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(compProfDir, 'rules', '20-sql.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.sql"\n---\n# SQL Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'agents', 'agy-ready.md'),
      '---\nsubagent: true\nmainAgent: false\n---\n# AGY Subagent\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'agents', 'qoder-only.md'),
      '# Plain Qoder Agent without subagent frontmatter\n',
      'utf8',
    );

    const sameEnvPlaceholder = `\${SAME_KEY}`;
    const hostPlaceholder = `\${ACME_ORDER_DB_HOST}`;
    const tokenPlaceholder = `\${API_BEARER_TOKEN}`;
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'postgres-acme-order.yaml'),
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

    // Personal project with claude + qoder + git_exclude: false (tests .mcp.json dedup merge)
    await mkdir(path.join(paths.personalDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(paths.personalDir, 'mcp', 'pers-tool.yaml'),
      stringifyYaml({
        servers: {
          'pers-tool': { command: 'npx', args: ['-y', 'pers-tool'], enabled: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({ id: 'personal-dev', rules: ['10-ts.md'], mcp: ['pers-tool'] }),
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'rules', '10-ts.md'),
      '# Personal TS Rule\n',
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder', 'qoder-cn'] },
        skill_link_mode: 'copy',
        projects: {
          'acme-order-api': {
            hub: 'company',
            path: compProj,
            profile: 'comp-api',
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
    // AGY must NOT duplicate skills to ~/.agents/skills/ when codex/pi are not enabled
    expect(await exists(path.join(fakeUserHome, '.agents', 'skills', 'code-review'))).toBe(false);
    const qoderSystemAgentsPath = path.join(fakeUserHome, '.qoder', 'AGENTS.md');
    expect(await exists(qoderSystemAgentsPath)).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder-cn', 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(fakeUserHome, '.qoder-cn', 'settings.json'))).toBe(true);
    // Empty system agents must not create ~/.qoder/agents directory
    expect(await exists(path.join(fakeUserHome, '.qoder', 'agents'))).toBe(false);

    const agySystemAgents = await readFile(agySystemAgentsPath, 'utf8');
    const qoderSystemAgents = await readFile(qoderSystemAgentsPath, 'utf8');
    for (const content of [agySystemAgents, qoderSystemAgents]) {
      expect(content).toContain('## 层级冲突裁决（System vs Project）');
      expect(content).toContain('不可覆盖红线（System 优先）');
      expect(content).toContain('可覆盖约定（Project 优先）');
    }

    // 2. Company project sync
    const compReport = await syncProject(hubHome, 'acme-order-api', { userHomeDir: fakeUserHome });
    expect(compReport.deduplicatedSkills).toEqual(['code-review']);
    expect(compReport.notices?.some((n) => n.code === 'AGY_AGENT_SKIPPED')).toBe(true);
    expect(compReport.notices?.some((n) => n.code === 'MCP_SSE_UNSUPPORTED')).toBe(true);
    expect(compReport.agyPluginGuides?.length).toBe(1);

    // Always-On single slot: only AGENTS.md has 10-always.md; scoped 20-sql.md goes to rules/ dirs
    const compAgents = await readFile(path.join(compProj, 'AGENTS.md'), 'utf8');
    expect(compAgents).toContain('# Always Backend Rule');
    expect(compAgents).not.toContain('# SQL Rule');
    expect(await exists(path.join(compProj, '.agents', 'rules', '01-20-sql.md'))).toBe(true);
    expect(await exists(path.join(compProj, '.agents', 'rules', '01-10-always.md'))).toBe(false);
    expect(await exists(path.join(compProj, '.qoder', 'rules', '01-20-sql.md'))).toBe(true);
    expect(await exists(path.join(compProj, '.claude', 'rules', '01-20-sql.md'))).toBe(true);

    // AGY conditional subagent pass-through
    expect(await exists(path.join(compProj, '.agents', 'agents', 'agy-ready.md'))).toBe(true);
    expect(await exists(path.join(compProj, '.agents', 'agents', 'qoder-only.md'))).toBe(false);
    expect(await exists(path.join(compProj, '.qoder', 'agents', 'qoder-only.md'))).toBe(true);

    // AGY Workspace Plugin MCP checks: stable hash6, strip type, abs cwd, strip same-name env, extract variables, never write global
    const pluginId = buildAgyProjectPluginId('company', 'acme-order-api');
    const pluginMcpRaw = await readFile(
      path.join(compProj, '.agents', 'plugins', pluginId, 'mcp_config.json'),
      'utf8',
    );
    const pluginMcp = JSON.parse(pluginMcpRaw) as {
      mcpServers: Record<string, { type?: string; cwd?: string; env?: Record<string, string> }>;
      variables?: Array<{ name: string }>;
    };
    expect(pluginMcp.mcpServers['postgres-acme-order']).toBeDefined();
    expect(pluginMcp.mcpServers['postgres-acme-order']?.type).toBeUndefined();
    expect(path.isAbsolute(pluginMcp.mcpServers['postgres-acme-order']?.cwd ?? '')).toBe(true);
    // SAME_KEY === "${SAME_KEY}" stripped; PG_HOST kept & ACME_ORDER_DB_HOST declared in variables
    expect(pluginMcp.mcpServers['postgres-acme-order']?.env?.SAME_KEY).toBeUndefined();
    expect(pluginMcp.mcpServers['postgres-acme-order']?.env?.PG_HOST).toBeDefined();
    expect(pluginMcp.mcpServers['legacy-sse']).toBeUndefined();
    expect((pluginMcp.variables ?? []).map((v) => v.name).sort()).toEqual([
      'ACME_ORDER_DB_HOST',
      'API_BEARER_TOKEN',
    ]);

    // Global ~/.gemini/config/mcp_config.json MUST NOT contain company MCP
    const agyGlobalMcp = JSON.parse(
      await readFile(path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    expect(agyGlobalMcp.mcpServers['global-util']).toBeDefined();
    expect(agyGlobalMcp.mcpServers['postgres-acme-order']).toBeUndefined();

    // Qoder with git_exclude: true -> .qoder/settings.local.json
    expect(await exists(path.join(compProj, '.qoder', 'settings.local.json'))).toBe(true);
    expect(await exists(path.join(compProj, '.qoder', 'mcp.json'))).toBe(false);

    // 3. Personal project with git_exclude: false -> claude & qoder dedup merge into single .mcp.json
    const persReport = await syncProject(hubHome, 'my-personal-app', { userHomeDir: fakeUserHome });
    const mcpWrites = persReport.writtenFiles.filter((f) => f.endsWith('.mcp.json'));
    expect(mcpWrites).toHaveLength(1);
    expect(await exists(path.join(persProj, '.mcp.json'))).toBe(true);
    expect(await exists(path.join(persProj, '.qoder', 'settings.local.json'))).toBe(false);
  });

  it('performs Manifest-precise GC and --prune-legacy without touching unmanaged files like custom-e2e-testing or .claude/plans', async () => {
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'legacy-fe-app');
    await mkdir(path.join(projDir, '.git', 'info'), { recursive: true });

    const managedSkillDir = path.join(paths.companyDir, 'skills', 'managed-skill');
    await mkdir(managedSkillDir, { recursive: true });
    await writeFile(
      path.join(managedSkillDir, 'SKILL.md'),
      '---\nname: managed-skill\ndescription: managed\n---\n# managed\n',
      'utf8',
    );
    const compProfDir = path.join(paths.companyDir, 'profiles', 'fe');
    await mkdir(path.join(compProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'fe', rules: ['10-fe.md', '20-scoped.md'], skills: ['managed-skill'] }),
      'utf8',
    );
    await writeFile(path.join(compProfDir, 'rules', '10-fe.md'), '# FE Always\n', 'utf8');
    await writeFile(
      path.join(compProfDir, 'rules', '20-scoped.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.tsx"\n---\n# React Scoped\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: { 'postgres-acme-order': { command: 'npx', args: ['-y', 'pg'], enabled: true } },
      }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder', 'claude'] },
        skill_link_mode: 'copy',
        projects: {
          'legacy-fe-app': {
            hub: 'company',
            path: projDir,
            profile: 'fe',
            targets: ['agy', 'qoder', 'claude'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

    // Seed legacy artifacts AND unmanaged team files that must NEVER be deleted
    await mkdir(path.join(projDir, '.agents', 'rules'), { recursive: true });
    await writeFile(
      path.join(projDir, '.agents', 'rules', '01-10-fe.md'),
      '<!-- Source: profile:company:fe/10-fe.md -->\n\n# FE Always\n',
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
        sourceDir: path.join(paths.personalDir, 'skills', 'old-hub-skill'),
      }),
      'utf8',
    );

    await mkdir(path.join(projDir, '.qoder'), { recursive: true });
    await writeFile(
      path.join(projDir, '.qoder', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'postgres-acme-order': { command: 'npx' },
          'team-custom-mcp': { command: 'custom' },
        },
      }),
      'utf8',
    );

    // 1. Dry-run prune-legacy previews items without deleting
    const dryPrune = await pruneLegacyProject(hubHome, 'legacy-fe-app', {
      dryRun: true,
      userHomeDir: fakeUserHome,
    });
    expect(
      dryPrune.items.some((i) => i.kind === 'rule-file' && i.path.endsWith('01-10-fe.md')),
    ).toBe(true);
    expect(
      dryPrune.items.some((i) => i.kind === 'skill-link' && i.path.endsWith('old-hub-skill')),
    ).toBe(true);
    expect(
      dryPrune.items.some((i) => i.kind === 'mcp-keys' && i.keys?.includes('postgres-acme-order')),
    ).toBe(true);
    expect(await exists(path.join(projDir, '.agents', 'rules', '01-10-fe.md'))).toBe(true);

    // 2. Real prune-legacy removes legacy managed artifacts and preserves ALL unmanaged files
    await pruneLegacyProject(hubHome, 'legacy-fe-app', {
      dryRun: false,
      userHomeDir: fakeUserHome,
    });
    expect(await exists(path.join(projDir, '.agents', 'rules', '01-10-fe.md'))).toBe(false);
    expect(await exists(staleSkillCopy)).toBe(false);
    expect(await exists(path.join(projDir, '.agents', 'rules', 'team-handwritten.md'))).toBe(true);
    expect(await exists(path.join(unmanagedSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(projDir, '.claude', 'plans', 'roadmap.md'))).toBe(true);
    const qoderMcpAfter = JSON.parse(
      await readFile(path.join(projDir, '.qoder', 'mcp.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    expect(qoderMcpAfter.mcpServers['postgres-acme-order']).toBeUndefined();
    expect(qoderMcpAfter.mcpServers['team-custom-mcp']).toBeDefined();

    // 3. Manifest-precise GC: sync with 20-scoped.md, then remove 20-scoped.md -> GC removes ONLY 01-20-scoped.md
    await syncProject(hubHome, 'legacy-fe-app', { userHomeDir: fakeUserHome });
    expect(await exists(path.join(projDir, '.agents', 'rules', '01-20-scoped.md'))).toBe(true);
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'fe', rules: ['10-fe.md'], skills: [] }),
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

  it('supports CLI sync flags, single-hub restore, and hub detach company with zero residual errors', async () => {
    const paths = getHubPaths(hubHome);
    const compProj = path.join(tmpRoot, 'comp-cli-app');
    const persProj = path.join(tmpRoot, 'pers-cli-app');
    await mkdir(path.join(compProj, '.git', 'info'), { recursive: true });
    await mkdir(path.join(persProj, '.git', 'info'), { recursive: true });

    const compProfDir = path.join(paths.companyDir, 'profiles', 'comp-fe');
    await mkdir(path.join(compProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'comp-fe', rules: ['10-comp.md'] }),
      'utf8',
    );
    await writeFile(path.join(compProfDir, 'rules', '10-comp.md'), '# Comp Rule\n', 'utf8');
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'rules', '10-pers.md'),
      '# Pers Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({ id: 'personal-dev', rules: ['10-pers.md'] }),
      'utf8',
    );
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {
          'comp-cli-app': {
            hub: 'company',
            path: compProj,
            profile: 'comp-fe',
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
    expect(allOut.logs.some((l) => l.includes('comp-cli-app'))).toBe(true);
    expect(await exists(path.join(compProj, 'AGENTS.md'))).toBe(true);
    expect(await exists(path.join(compProj, '.git', 'info', 'exclude'))).toBe(true);

    // 3. `ahub hub detach company --dry-run` previews without mutating disk
    const detachDry = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'hub',
      'detach',
      'company',
      '--dry-run',
    ]);
    expect(detachDry.logs.some((l) => l.includes('[Dry-Run]'))).toBe(true);
    expect(detachDry.logs.some((l) => l.includes('AGY 本机 Workspace Plugin'))).toBe(true);
    expect(await exists(path.join(compProj, 'AGENTS.md'))).toBe(true);

    // 4. Real `ahub hub detach company` removes company projections, exclude block & registration
    const detachReal = await runCli([
      'node',
      'ahub',
      '--home',
      hubHome,
      'hub',
      'detach',
      'company',
    ]);
    expect(detachReal.logs.some((l) => l.includes('系统级跨域复检通过'))).toBe(true);
    expect(await exists(path.join(compProj, 'AGENTS.md'))).toBe(false);
    expect(await exists(path.join(persProj, 'AGENTS.md'))).toBe(true);

    const machineAfterDetach = await loadMachineConfig(paths.machineConfigPath);
    expect(Object.keys(machineAfterDetach.projects)).toEqual(['pers-cli-app']);

    // Delete company hub dir to simulate pure personal environment after detaching company hub
    await rm(paths.companyDir, { recursive: true, force: true });
    const postDoctor = await runDoctor(hubHome, { userHomeDir: fakeUserHome });
    expect(postDoctor.summary.errors).toBe(0);
    expect(postDoctor.summary.passed).toBe(true);

    // 5. Pure personal single-hub `ahub hub restore` auto-syncs system scope & lists missing env vars
    await rm(paths.localDir, { recursive: true, force: true });
    const envPlaceholder = `\${CLI_RESTORE_TOKEN}`;
    await writeFile(
      path.join(paths.personalDir, 'global', 'mcp.yaml'),
      stringifyYaml({
        servers: { 'sys-mcp': { command: 'npx', args: ['-y', 't'], env: { T: envPlaceholder } } },
      }),
      'utf8',
    );
    const restoreOut = await runCli(['node', 'ahub', '--home', hubHome, 'hub', 'restore']);
    expect(restoreOut.logs.some((l) => l.includes('纯个人单库模式'))).toBe(true);
    expect(restoreOut.logs.some((l) => l.includes('[System] 系统级配置已自动同步'))).toBe(true);
    expect(restoreOut.warns.some((l) => l.includes('CLI_RESTORE_TOKEN'))).toBe(true);
  });

  it('covers verifier regressions: disabled-target legacy prune, zero-write dryRun lock, project-tagged 24KB error, and AGY variable mapping CLI copy', async () => {
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'regress-app');
    await mkdir(path.join(projDir, '.git', 'info'), { recursive: true });

    const compProfDir = path.join(paths.companyDir, 'profiles', 'comp-reg');
    await mkdir(path.join(compProfDir, 'rules'), { recursive: true });
    await writeFile(
      path.join(compProfDir, 'profile.yaml'),
      stringifyYaml({ id: 'comp-reg', rules: ['10-base.md'], mcp: ['postgres-acme-order'] }),
      'utf8',
    );
    await writeFile(path.join(compProfDir, 'rules', '10-base.md'), '# Base Rule\n', 'utf8');

    const hostVar = `\${ACME_ORDER_DB_HOST}`;
    const authVar = `\${API_TOKEN}`;
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'postgres-acme-order.yaml'),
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

    // Project enables ONLY ['agy', 'qoder'] (claude, pi, trae are disabled)
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {
          'regress-app': {
            hub: 'company',
            path: projDir,
            profile: 'comp-reg',
            targets: ['agy', 'qoder'],
            git_exclude: true,
          },
        },
      }),
      'utf8',
    );

    // 1. dryRun MUST NOT create .local/state/sync.lock
    await rm(paths.stateDir, { recursive: true, force: true });
    await syncSystem(hubHome, { dryRun: true, userHomeDir: fakeUserHome });
    await syncProject(hubHome, 'regress-app', { dryRun: true, userHomeDir: fakeUserHome });
    expect(await exists(path.join(paths.stateDir, 'sync.lock'))).toBe(false);

    // 2. CLI AGY variable guide copy: "(映射字段: PG_HOST, ...)" & "(映射字段: header:Authorization, ...)" without ${...}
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

    // 3. pruneLegacyProject cleans stale artifacts from DISABLED targets (.pi/.trae/.claude) while keeping unmanaged files
    await mkdir(path.join(projDir, '.pi'), { recursive: true });
    await writeFile(
      path.join(projDir, '.pi', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        mcpServers: { 'postgres-acme-order': { command: 'node' } },
      }),
      'utf8',
    );
    await mkdir(path.join(projDir, '.trae'), { recursive: true });
    await writeFile(
      path.join(projDir, '.trae', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'postgres-acme-order': { command: 'node' } } }),
      'utf8',
    );
    await mkdir(path.join(projDir, '.claude', 'rules'), { recursive: true });
    await writeFile(
      path.join(projDir, '.claude', 'rules', '01-old.md'),
      '<!-- Source: profile:company:comp-reg/10-base.md -->\n\n# Old\n',
      'utf8',
    );
    const unmanagedSkill = path.join(projDir, '.claude', 'skills', 'custom-e2e-testing');
    await mkdir(unmanagedSkill, { recursive: true });
    await writeFile(path.join(unmanagedSkill, 'SKILL.md'), '# Keep\n', 'utf8');
    await mkdir(path.join(projDir, '.claude', 'plans'), { recursive: true });
    await writeFile(path.join(projDir, '.claude', 'plans', 'plan.md'), '# Keep Plan\n', 'utf8');

    const pruneRes = await pruneLegacyProject(hubHome, 'regress-app', {
      dryRun: false,
      userHomeDir: fakeUserHome,
    });
    expect(pruneRes.items.some((i) => i.path.endsWith('settings.json'))).toBe(true);
    expect(pruneRes.items.some((i) => i.path.endsWith('mcp.json'))).toBe(true);
    expect(pruneRes.items.some((i) => i.path.endsWith('01-old.md'))).toBe(true);

    const piAfter = JSON.parse(
      await readFile(path.join(projDir, '.pi', 'settings.json'), 'utf8'),
    ) as {
      theme?: string;
      mcpServers?: Record<string, unknown>;
    };
    expect(piAfter.theme).toBe('dark');
    expect(piAfter.mcpServers).toBeUndefined();
    expect(await exists(path.join(projDir, '.trae', 'mcp.json'))).toBe(false);
    expect(await exists(path.join(projDir, '.claude', 'rules', '01-old.md'))).toBe(false);
    expect(await exists(path.join(unmanagedSkill, 'SKILL.md'))).toBe(true);
    expect(await exists(path.join(projDir, '.claude', 'plans', 'plan.md'))).toBe(true);

    // 4. >24KB RULE_FILE_SIZE_EXCEEDED error includes [projectName] and --force bypasses with warning
    await writeFile(
      path.join(compProfDir, 'rules', '10-base.md'),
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

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  checkContextBudget,
  checkDomainIsolationAudit,
  checkDuplicateInjection,
  checkSystemProjection,
} from '../../src/core/doctor/checks-system.js';
import { upsertManagedBlock } from '../../src/core/markers.js';
import { getHubPaths, initGlobalHome, loadMachineConfig } from '../../src/core/sot/index.js';
import { SKILL_MANIFEST_FILE } from '../../src/core/sync/skill-linker.js';
import { buildAgyProjectPluginId } from '../../src/core/sync/target-registry.js';

describe('doctor system-scope, duplicate, budget, and isolation gates', () => {
  let tmpRoot: string;
  let hubHome: string;
  let fakeUserHome: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-doctor-sys-'));
    hubHome = path.join(tmpRoot, 'hub');
    fakeUserHome = path.join(tmpRoot, 'user-home');
    await mkdir(fakeUserHome, { recursive: true });
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);
    await initGlobalHome({ home: hubHome });
    const seedPaths = getHubPaths(hubHome);
    const defaultHubDir = path.join(seedPaths.hubsDir, 'default');
    await mkdir(path.join(defaultHubDir, 'profiles', 'default', 'rules'), { recursive: true });
    await writeFile(
      path.join(defaultHubDir, 'hub.yaml'),
      stringifyYaml({ version: 1, id: 'default', isolated: false }),
      'utf8',
    );
    await writeFile(
      path.join(defaultHubDir, 'profiles', 'default', 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'default', rules: [] }),
      'utf8',
    );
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

  it('checkSystemProjection detects missing plugin/rules, drift, legacy GEMINI.md conflict, and broken junction', async () => {
    const paths = getHubPaths(hubHome);
    await rm(paths.configPath, { force: true });

    const legacyGeminiMd = path.join(fakeUserHome, '.gemini', 'GEMINI.md');
    await mkdir(path.dirname(legacyGeminiMd), { recursive: true });
    await writeFile(legacyGeminiMd, '# Legacy global gemini instructions\n', 'utf8');

    const qoderAgents = path.join(fakeUserHome, '.qoder', 'AGENTS.md');
    await mkdir(path.dirname(qoderAgents), { recursive: true });
    await writeFile(qoderAgents, upsertManagedBlock('', 'manually modified body'), 'utf8');
    await mkdir(path.join(paths.stateDir, 'fingerprints'), { recursive: true });
    await writeFile(
      path.join(paths.stateDir, 'fingerprints', '__global__.json'),
      JSON.stringify({
        [qoderAgents]: '0000000000000000000000000000000000000000000000000000000000000000',
      }),
      'utf8',
    );

    const brokenSkillTarget = path.join(paths.skillsDir, 'deleted-skill');
    const qoderSkillsDir = path.join(fakeUserHome, '.qoder', 'skills');
    await mkdir(qoderSkillsDir, { recursive: true });
    let createdBrokenLink = false;
    try {
      await mkdir(brokenSkillTarget, { recursive: true });
      await symlink(
        brokenSkillTarget,
        path.join(qoderSkillsDir, 'deleted-skill'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await rm(brokenSkillTarget, { recursive: true, force: true });
      createdBrokenLink = true;
    } catch {
      // Restricted sandbox may disallow symlink
    }

    const machine = await loadMachineConfig(paths.machineConfigPath);
    const issues = await checkSystemProjection(hubHome, paths, machine, fakeUserHome);
    const codes = new Set(issues.map((i) => i.code));

    expect(codes.has('SYSTEM_CONFIG_MISSING')).toBe(true);
    expect(codes.has('SYSTEM_PLUGIN_MANIFEST_MISSING')).toBe(true);
    expect(codes.has('SYSTEM_RULES_MISSING')).toBe(true);
    expect(codes.has('SYSTEM_RULES_DRIFT')).toBe(true);
    expect(codes.has('AGY_LEGACY_GEMINI_MD_CONFLICT')).toBe(true);
    if (createdBrokenLink) {
      expect(codes.has('SYSTEM_SKILL_JUNCTION_BROKEN')).toBe(true);
    }
  });

  it('checkDuplicateInjection detects inlined [global] rules, duplicate always-on rules, and cross-layer skill duplication without flagging valid scoped rules', async () => {
    const paths = getHubPaths(hubHome);
    const projDir = path.join(tmpRoot, 'dup-app');
    await mkdir(projDir, { recursive: true });

    const sysSkillDir = path.join(paths.skillsDir, 'code-review');
    await mkdir(sysSkillDir, { recursive: true });
    await writeFile(
      path.join(sysSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: code review\n---\n# review\n',
      'utf8',
    );
    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'], skills: ['code-review'] }),
      'utf8',
    );

    const defaultHubDir = path.join(paths.hubsDir, 'default');
    const profRulesDir = path.join(defaultHubDir, 'profiles', 'default', 'rules');
    await writeFile(path.join(profRulesDir, '10-always.md'), '# Always Rule\n', 'utf8');
    await writeFile(
      path.join(profRulesDir, '20-scoped.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.ts"\n---\n# Scoped Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(defaultHubDir, 'profiles', 'default', 'profile.yaml'),
      stringifyYaml({ version: 1, id: 'default', rules: ['10-always.md', '20-scoped.md'] }),
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'copy',
        projects: {
          'dup-app': {
            hub: 'default',
            path: projDir,
            profile: 'default',
            targets: ['agy', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    await writeFile(
      path.join(projDir, 'AGENTS.md'),
      upsertManagedBlock('', '## [global] 00-core-habits.md (system)\n\nlegacy'),
      'utf8',
    );
    await mkdir(path.join(projDir, '.agents', 'rules'), { recursive: true });
    await writeFile(
      path.join(projDir, '.agents', 'rules', '01-10-always.md'),
      '<!-- Source: profile:default:default/10-always.md -->\n\n# Always Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(projDir, '.agents', 'rules', '02-20-scoped.md'),
      '<!-- Source: profile:default:default/20-scoped.md -->\n\n# Scoped Rule\n',
      'utf8',
    );
    const dupSkillDir = path.join(projDir, '.qoder', 'skills', 'code-review');
    await mkdir(dupSkillDir, { recursive: true });
    await writeFile(
      path.join(dupSkillDir, SKILL_MANIFEST_FILE),
      JSON.stringify({ version: 1, skillName: 'code-review', sourceDir: sysSkillDir }),
      'utf8',
    );

    const machine = await loadMachineConfig(paths.machineConfigPath);
    const issues = await checkDuplicateInjection(hubHome, paths, machine.projects, fakeUserHome);
    expect(issues.some((i) => i.code === 'SYSTEM_RULES_INLINED')).toBe(true);
    const dupRules = issues.filter((i) => i.code === 'DUPLICATE_ALWAYS_ON_RULES');
    expect(dupRules).toHaveLength(1);
    expect(dupRules[0]?.message).toContain('01-10-always.md');
    expect(issues.some((i) => i.code === 'DUPLICATE_CROSS_LAYER_SKILL')).toBe(true);
  });

  it('checkContextBudget flags >22KB warn, >24KB error, and >8K/>15K merged token warnings', async () => {
    const paths = getHubPaths(hubHome);
    const warnProj = path.join(tmpRoot, 'warn-proj');
    const errProj = path.join(tmpRoot, 'err-proj');
    await mkdir(warnProj, { recursive: true });
    await mkdir(errProj, { recursive: true });

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy'],
        skill_link_mode: 'copy',
        projects: {
          'warn-proj': {
            hub: 'default',
            path: warnProj,
            profile: 'default',
            targets: ['agy'],
            git_exclude: false,
          },
          'err-proj': {
            hub: 'default',
            path: errProj,
            profile: 'default',
            targets: ['agy'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    await writeFile(path.join(warnProj, 'AGENTS.md'), 'a'.repeat(22_500), 'utf8');
    await writeFile(path.join(errProj, 'AGENTS.md'), '规'.repeat(25_000), 'utf8');

    const machine = await loadMachineConfig(paths.machineConfigPath);
    const issues = await checkContextBudget(hubHome, paths, machine.projects, fakeUserHome);

    expect(
      issues.some(
        (i) =>
          i.project === 'warn-proj' && i.code === 'CONTEXT_FILE_SIZE_WARN' && i.level === 'warn',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (i) =>
          i.project === 'err-proj' &&
          i.code === 'CONTEXT_FILE_SIZE_EXCEEDED' &&
          i.level === 'error',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (i) =>
          i.project === 'err-proj' && i.code === 'CONTEXT_TOKEN_BUDGET_HIGH' && i.level === 'warn',
      ),
    ).toBe(true);

    await writeFile(path.join(warnProj, 'AGENTS.md'), '规'.repeat(13_000), 'utf8');
    const warnBinding = machine.projects['warn-proj'];
    expect(warnBinding).toBeDefined();
    const midIssues = await checkContextBudget(
      hubHome,
      paths,
      warnBinding ? { 'warn-proj': warnBinding } : {},
      fakeUserHome,
    );
    expect(midIssues.some((i) => i.code === 'CONTEXT_TOKEN_BUDGET_WARN')).toBe(true);
  });

  it('checkDomainIsolationAudit catches all 6 audit codes without false positives on exempt files', async () => {
    const paths = getHubPaths(hubHome);
    const defaultHubDir = path.join(paths.hubsDir, 'default');
    const workDir = path.join(paths.hubsDir, 'work');
    const projDir = path.join(tmpRoot, 'iso-app');
    await mkdir(projDir, { recursive: true });
    await mkdir(path.join(workDir, 'mcp'), { recursive: true });
    await writeFile(
      path.join(workDir, 'hub.yaml'),
      stringifyYaml({
        version: 1,
        id: 'work',
        isolated: true,
        forbidden_terms: ['internal-secret-codename'],
      }),
      'utf8',
    );

    await writeFile(
      path.join(workDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: {
          'postgres-acme-order': { command: 'npx', args: ['-y', 'pg-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // 1. GLOBAL_ISOLATED_LEAK: leaked into ~/.gemini/config/mcp_config.json & ~/.qoder/skills/
    const agyGlobalMcp = path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json');
    await mkdir(path.dirname(agyGlobalMcp), { recursive: true });
    await writeFile(
      agyGlobalMcp,
      JSON.stringify({ mcpServers: { 'postgres-acme-order': { command: 'npx' } } }),
      'utf8',
    );
    const leakedGlobalSkill = path.join(fakeUserHome, '.qoder', 'skills', 'work-skill');
    await mkdir(leakedGlobalSkill, { recursive: true });
    await writeFile(
      path.join(leakedGlobalSkill, SKILL_MANIFEST_FILE),
      JSON.stringify({
        version: 1,
        skillName: 'work-skill',
        sourceDir: path.join(workDir, 'skills', 'work-skill'),
      }),
      'utf8',
    );

    // 2. SKILL_SECRET_FILE (.env flagged, .env.example exempt) & SKILL_FRONTMATTER_INVALID
    const badSkillDir = path.join(paths.skillsDir, 'bad-skill');
    await mkdir(badSkillDir, { recursive: true });
    await writeFile(
      path.join(badSkillDir, 'SKILL.md'),
      '---\nname: wrong-name\n---\n# Bad\n',
      'utf8',
    );
    await writeFile(path.join(badSkillDir, '.env'), 'SECRET=123\n', 'utf8');
    await writeFile(path.join(badSkillDir, '.env.example'), 'SECRET=\n', 'utf8');

    await writeFile(
      paths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'], skills: ['bad-skill'] }),
      'utf8',
    );

    // 3. HUB_TERM_AUDIT: private IP & configured forbidden_terms / isolated MCP in non-isolated file
    await writeFile(
      path.join(defaultHubDir, 'profiles', 'default', 'rules', '99-leak.md'),
      '# Leak\nConnect to 192.168.10.25 and postgres-acme-order (internal-secret-codename)\n',
      'utf8',
    );

    // 4. PROJECT_STALE_MCP_KEY + AGY_PLUGIN_DISABLED
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        global_targets: ['agy', 'qoder'],
        skill_link_mode: 'copy',
        projects: {
          'iso-app': {
            hub: 'default',
            path: projDir,
            profile: 'default',
            targets: ['agy', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    await mkdir(path.join(projDir, '.qoder'), { recursive: true });
    await writeFile(
      path.join(projDir, '.qoder', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'postgres-acme-order': { command: 'npx' } } }),
      'utf8',
    );

    const pluginId = buildAgyProjectPluginId('default', 'iso-app');
    const pluginDir = path.join(projDir, '.agents', 'plugins', pluginId);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: {}, variables: [{ name: 'DB_HOST' }] }),
      'utf8',
    );
    await writeFile(
      path.join(fakeUserHome, '.gemini', 'config', 'config.json'),
      JSON.stringify({ disabledPlugins: ['agenthub-global', pluginId] }),
      'utf8',
    );

    const machine = await loadMachineConfig(paths.machineConfigPath);
    const issues = await checkDomainIsolationAudit(
      hubHome,
      paths,
      machine,
      machine.projects,
      fakeUserHome,
    );
    const codes = new Set(issues.map((i) => i.code));

    expect(codes.has('GLOBAL_ISOLATED_LEAK')).toBe(true);
    expect(codes.has('PROJECT_STALE_MCP_KEY')).toBe(true);
    expect(codes.has('SKILL_SECRET_FILE')).toBe(true);
    expect(
      issues.some((i) => i.code === 'SKILL_SECRET_FILE' && i.message.includes('.env.example')),
    ).toBe(false);
    expect(codes.has('HUB_TERM_AUDIT')).toBe(true);
    expect(codes.has('SKILL_FRONTMATTER_INVALID')).toBe(true);
    expect(codes.has('AGY_PLUGIN_DISABLED')).toBe(true);
  });
});

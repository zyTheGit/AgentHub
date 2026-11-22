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
import { getHubPaths, initHub, loadMachineConfig } from '../../src/core/sot/index.js';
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
    await initHub({ home: hubHome });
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
    // Remove global profile to verify SYSTEM_PROFILE_MISSING info
    await rm(path.join(paths.personalDir, 'global', 'profile.yaml'), { force: true });

    // Create legacy ~/.gemini/GEMINI.md conflict
    const legacyGeminiMd = path.join(fakeUserHome, '.gemini', 'GEMINI.md');
    await mkdir(path.dirname(legacyGeminiMd), { recursive: true });
    await writeFile(legacyGeminiMd, '# Legacy global gemini instructions\n', 'utf8');

    // Create ~/.qoder/AGENTS.md with drifted hash vs fingerprint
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

    // Create broken junction/symlink pointing inside hub
    const brokenSkillTarget = path.join(paths.personalDir, 'skills', 'deleted-skill');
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

    expect(codes.has('SYSTEM_PROFILE_MISSING')).toBe(true);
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

    const sysSkillDir = path.join(paths.personalDir, 'skills', 'code-review');
    await mkdir(sysSkillDir, { recursive: true });
    await writeFile(
      path.join(sysSkillDir, 'SKILL.md'),
      '---\nname: code-review\ndescription: code review\n---\n# review\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({ id: 'global', rules: ['00-core-habits'], skills: ['code-review'] }),
      'utf8',
    );

    const profRulesDir = path.join(paths.personalDir, 'profiles', 'personal-dev', 'rules');
    await writeFile(path.join(profRulesDir, '10-always.md'), '# Always Rule\n', 'utf8');
    await writeFile(
      path.join(profRulesDir, '20-scoped.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.ts"\n---\n# Scoped Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
      stringifyYaml({ id: 'personal-dev', rules: ['10-always.md', '20-scoped.md'] }),
      'utf8',
    );

    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {
          'dup-app': {
            hub: 'personal',
            path: projDir,
            profile: 'personal-dev',
            targets: ['agy', 'qoder'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    // 1. Inlined [global] section in AGENTS.md
    await writeFile(
      path.join(projDir, 'AGENTS.md'),
      upsertManagedBlock('', '## [global] 00-core-habits.md (personal:global)\n\nlegacy'),
      'utf8',
    );
    // 2. Duplicate always-on rule in .agents/rules + legitimate scoped rule
    await mkdir(path.join(projDir, '.agents', 'rules'), { recursive: true });
    await writeFile(
      path.join(projDir, '.agents', 'rules', '01-10-always.md'),
      '<!-- Source: profile:personal:personal-dev/10-always.md -->\n\n# Always Rule\n',
      'utf8',
    );
    await writeFile(
      path.join(projDir, '.agents', 'rules', '02-20-scoped.md'),
      '<!-- Source: profile:personal:personal-dev/20-scoped.md -->\n\n# Scoped Rule\n',
      'utf8',
    );
    // 3. Cross-layer duplicate skill in .qoder/skills/code-review pointing to same sourceDir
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
        home: hubHome,
        hubs: { personal: paths.personalDir },
        targets: { global: ['agy'] },
        skill_link_mode: 'copy',
        projects: {
          'warn-proj': {
            hub: 'personal',
            path: warnProj,
            profile: 'personal-dev',
            targets: ['agy'],
            git_exclude: false,
          },
          'err-proj': {
            hub: 'personal',
            path: errProj,
            profile: 'personal-dev',
            targets: ['agy'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    // 22,500 ASCII bytes -> CONTEXT_FILE_SIZE_WARN
    await writeFile(path.join(warnProj, 'AGENTS.md'), 'a'.repeat(22_500), 'utf8');
    // 25,000 CJK chars (75,000 bytes, ~17,500 tokens) -> CONTEXT_FILE_SIZE_EXCEEDED + CONTEXT_TOKEN_BUDGET_HIGH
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

    // Verify medium token warn (>8K and <=15K) via combined system + project text
    await writeFile(path.join(warnProj, 'AGENTS.md'), '规'.repeat(13_000), 'utf8'); // ~9,100 tokens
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
    const projDir = path.join(tmpRoot, 'iso-app');
    await mkdir(projDir, { recursive: true });

    // Company MCP: postgres-acme-order
    await writeFile(
      path.join(paths.companyDir, 'mcp', 'postgres-acme-order.yaml'),
      stringifyYaml({
        servers: {
          'postgres-acme-order': { command: 'npx', args: ['-y', 'pg-mcp'], enabled: true },
        },
      }),
      'utf8',
    );

    // 1. GLOBAL_COMPANY_LEAK: leaked into ~/.gemini/config/mcp_config.json & ~/.qoder/skills/
    const agyGlobalMcp = path.join(fakeUserHome, '.gemini', 'config', 'mcp_config.json');
    await mkdir(path.dirname(agyGlobalMcp), { recursive: true });
    await writeFile(
      agyGlobalMcp,
      JSON.stringify({ mcpServers: { 'postgres-acme-order': { command: 'npx' } } }),
      'utf8',
    );
    const leakedGlobalSkill = path.join(fakeUserHome, '.qoder', 'skills', 'comp-skill');
    await mkdir(leakedGlobalSkill, { recursive: true });
    await writeFile(
      path.join(leakedGlobalSkill, SKILL_MANIFEST_FILE),
      JSON.stringify({
        version: 1,
        skillName: 'comp-skill',
        sourceDir: path.join(paths.companyDir, 'skills', 'comp-skill'),
      }),
      'utf8',
    );

    // 2. SKILL_SECRET_FILE (.env flagged, .env.example exempt) & SKILL_FRONTMATTER_INVALID
    const badSkillDir = path.join(paths.personalDir, 'skills', 'bad-skill');
    await mkdir(badSkillDir, { recursive: true });
    await writeFile(
      path.join(badSkillDir, 'SKILL.md'),
      '---\nname: wrong-name\n---\n# Bad\n',
      'utf8',
    );
    await writeFile(path.join(badSkillDir, '.env'), 'SECRET=123\n', 'utf8');
    await writeFile(path.join(badSkillDir, '.env.example'), 'SECRET=\n', 'utf8');

    await writeFile(
      path.join(paths.personalDir, 'global', 'profile.yaml'),
      stringifyYaml({ id: 'global', rules: ['00-core-habits'], skills: ['bad-skill'] }),
      'utf8',
    );

    // 3. PERSONAL_HUB_TERM_AUDIT: private IP & configured company MCP/terms in personal rule
    await writeFile(
      path.join(paths.personalDir, 'global', 'rules', '99-leak.md'),
      '# Leak\nConnect to 192.168.10.25 and postgres-acme-order\n',
      'utf8',
    );

    // 4. PROJECT_STALE_MCP_KEY + AGY_PLUGIN_DISABLED
    await writeFile(
      paths.machineConfigPath,
      stringifyYaml({
        version: 1,
        home: hubHome,
        hubs: { personal: paths.personalDir, company: paths.companyDir },
        targets: { global: ['agy', 'qoder'] },
        skill_link_mode: 'copy',
        projects: {
          'iso-app': {
            hub: 'personal',
            path: projDir,
            profile: 'personal-dev',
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

    const pluginId = buildAgyProjectPluginId('personal', 'iso-app');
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

    expect(codes.has('GLOBAL_COMPANY_LEAK')).toBe(true);
    expect(codes.has('PROJECT_STALE_MCP_KEY')).toBe(true);
    expect(codes.has('SKILL_SECRET_FILE')).toBe(true);
    expect(
      issues.some((i) => i.code === 'SKILL_SECRET_FILE' && i.message.includes('.env.example')),
    ).toBe(false);
    expect(codes.has('PERSONAL_HUB_TERM_AUDIT')).toBe(true);
    expect(codes.has('SKILL_FRONTMATTER_INVALID')).toBe(true);
    expect(codes.has('AGY_PLUGIN_DISABLED')).toBe(true);
  });
});

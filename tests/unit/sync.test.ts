import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ResolvedProjectConfig, ResolvedSkillRef } from '../../src/core/sot/resolver.js';
import { resolveTargetSkillLinkMode } from '../../src/core/sync/engine.js';
import { upsertGitExclude } from '../../src/core/sync/exclude.js';
import { projectMcpConfigs } from '../../src/core/sync/mcp-matrix.js';
import { linkSkills, SKILL_MANIFEST_FILE } from '../../src/core/sync/skill-linker.js';
import type { TargetDescriptor } from '../../src/core/sync/target-types.js';
import type { McpServerConfig, TargetId } from '../../src/schema/index.js';

describe('sync core module', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-sync-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('upsertGitExclude', () => {
    it('silently skips non-git project directories without creating files', async () => {
      const nonGitDir = path.join(tmpDir, 'plain-project');
      await fs.mkdir(nonGitDir, { recursive: true });

      const result = await upsertGitExclude(nonGitDir, ['AGENTS.md', '.claude/']);
      expect(result.updated).toBe(false);

      const excludeExists = await fs
        .access(path.join(nonGitDir, '.git', 'info', 'exclude'))
        .then(() => true)
        .catch(() => false);
      expect(excludeExists).toBe(false);
    });

    it('writes managed block with # BEGIN AGENTHUB and # END AGENTHUB in .git/info/exclude', async () => {
      const gitDir = path.join(tmpDir, 'git-project');
      await fs.mkdir(path.join(gitDir, '.git', 'info'), { recursive: true });

      // Pre-existing user exclude rules
      const existingContent = '# User local excludes\n*.local\ntmp/\n';
      await fs.writeFile(path.join(gitDir, '.git', 'info', 'exclude'), existingContent);

      const entries = ['CLAUDE.md', 'AGENTS.md', '.agents/skills/', '.claude/rules/'];
      const result = await upsertGitExclude(gitDir, entries);

      expect(result.updated).toBe(true);

      const written = await fs.readFile(result.filePath, 'utf8');
      expect(written).toContain('# User local excludes\n*.local\ntmp/');
      expect(written).toContain('# BEGIN AGENTHUB');
      expect(written).toContain('# END AGENTHUB');
      expect(written).toContain('AGENTS.md');
      expect(written).toContain('CLAUDE.md');

      // Idempotency check: running again with same entries returns updated: false
      const secondRun = await upsertGitExclude(gitDir, entries);
      expect(secondRun.updated).toBe(false);
    });

    it('honors dryRun option without persisting changes', async () => {
      const gitDir = path.join(tmpDir, 'git-dryrun');
      await fs.mkdir(path.join(gitDir, '.git', 'info'), { recursive: true });

      const result = await upsertGitExclude(gitDir, ['AGENTS.md'], { dryRun: true });
      expect(result.updated).toBe(true);

      const fileExists = await fs
        .access(path.join(gitDir, '.git', 'info', 'exclude'))
        .then(() => true)
        .catch(() => false);
      expect(fileExists).toBe(false);
    });
  });

  describe('linkSkills', () => {
    let sourceSkillDir: string;
    let targetParentDir: string;

    beforeEach(async () => {
      sourceSkillDir = path.join(tmpDir, 'hub-skills', 'my-skill');
      targetParentDir = path.join(tmpDir, 'project-skills');
      await fs.mkdir(sourceSkillDir, { recursive: true });
      await fs.mkdir(targetParentDir, { recursive: true });

      await fs.writeFile(
        path.join(sourceSkillDir, 'SKILL.md'),
        '---\nname: my-skill\ndescription: test skill\n---\n# My Skill',
      );
      await fs.writeFile(path.join(sourceSkillDir, 'helper.js'), 'export const foo = 42;');
    });

    it('links skill via junction or symlink and is idempotent on repeat runs', async () => {
      const skills: ResolvedSkillRef[] = [
        {
          name: 'my-skill',
          sourceHub: 'personal',
          sourceDir: sourceSkillDir,
        },
      ];

      // First run: links skill (or gracefully degrades to copy in restricted sandbox)
      const results1 = await linkSkills(skills, [targetParentDir], 'junction');
      expect(results1).toHaveLength(1);
      expect(['junction', 'copy']).toContain(results1[0]?.mode);
      expect(['linked', 'copied']).toContain(results1[0]?.action);

      // Target skill folder contains SKILL.md
      const targetSkillFile = path.join(targetParentDir, 'my-skill', 'SKILL.md');
      const targetContent = await fs.readFile(targetSkillFile, 'utf8');
      expect(targetContent).toContain('name: my-skill');

      // Second run: idempotent unchanged
      const results2 = await linkSkills(skills, [targetParentDir], 'junction');
      expect(results2).toHaveLength(1);
      expect(results2[0]?.action).toBe('unchanged');
    });

    it('copies skill with manifest in copy mode and remains idempotent when unchanged', async () => {
      const skills: ResolvedSkillRef[] = [
        {
          name: 'my-skill',
          sourceHub: 'personal',
          sourceDir: sourceSkillDir,
        },
      ];

      // First run: copies with manifest
      const results1 = await linkSkills(skills, [targetParentDir], 'copy');
      expect(results1).toHaveLength(1);
      expect(results1[0]?.mode).toBe('copy');
      expect(results1[0]?.action).toBe('copied');

      const manifestPath = path.join(targetParentDir, 'my-skill', SKILL_MANIFEST_FILE);
      const manifestRaw = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestRaw);
      expect(manifest.version).toBe(1);
      expect(manifest.skillName).toBe('my-skill');
      expect(manifest.rootHash).toBeDefined();

      // Second run: manifest matches rootHash, action is unchanged
      const results2 = await linkSkills(skills, [targetParentDir], 'copy');
      expect(results2[0]?.action).toBe('unchanged');

      // Modify source file -> rootHash changes -> re-copied
      await fs.writeFile(path.join(sourceSkillDir, 'helper.js'), 'export const foo = 999;');
      const results3 = await linkSkills(skills, [targetParentDir], 'copy');
      expect(results3[0]?.action).toBe('copied');
    });

    it('returns skipped when source skill directory does not exist', async () => {
      const skills: ResolvedSkillRef[] = [
        {
          name: 'ghost-skill',
          sourceHub: 'personal',
          sourceDir: path.join(tmpDir, 'non-existent-skill'),
        },
      ];

      const results = await linkSkills(skills, [targetParentDir], 'junction');
      expect(results[0]?.mode).toBe('skipped');
      expect(results[0]?.action).toBe('unchanged');
    });

    it('honors dryRun option without modifying target directory', async () => {
      const skills: ResolvedSkillRef[] = [
        {
          name: 'my-skill',
          sourceHub: 'personal',
          sourceDir: sourceSkillDir,
        },
      ];

      const results = await linkSkills(skills, [targetParentDir], 'junction', { dryRun: true });
      expect(results[0]?.action).toBe('dry-run');

      const targetExists = await fs
        .access(path.join(targetParentDir, 'my-skill'))
        .then(() => true)
        .catch(() => false);
      expect(targetExists).toBe(false);
    });
  });

  describe('projectMcpConfigs', () => {
    it('projects MCP configs across 6 targets with non-destructive merge and preserves env var placeholders', async () => {
      const projectPath = path.join(tmpDir, 'target-project');
      const userHomeDir = path.join(tmpDir, 'user-home');
      await fs.mkdir(projectPath, { recursive: true });
      await fs.mkdir(userHomeDir, { recursive: true });

      // Pre-populate claude .mcp.json with an existing custom server
      const existingClaudeMcp = {
        mcpServers: {
          'user-custom-server': {
            command: 'user-cmd',
            args: ['--opt'],
          },
        },
      };
      await fs.writeFile(
        path.join(projectPath, '.mcp.json'),
        JSON.stringify(existingClaudeMcp, null, 2),
      );

      // Pre-populate codex config.toml with user settings outside managed block
      const existingCodexToml = [
        '# User Codex Config',
        'model = "gpt-5"',
        '',
        '# BEGIN AGENTHUB',
        '# Old block to be replaced',
        '# END AGENTHUB',
        '',
        '# User Footer Settings',
        'timeout = 60',
      ].join('\n');
      await fs.mkdir(path.join(projectPath, '.codex'), { recursive: true });
      await fs.writeFile(path.join(projectPath, '.codex', 'config.toml'), existingCodexToml);

      const dbUrlPlaceholder = ['$', '{DATABASE_URL}'].join('');
      const appSecretPlaceholder = ['$', '{APP_SECRET}'].join('');

      const servers: Record<string, McpServerConfig> = {
        'db-query': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-postgres'],
          env: {
            DB_URL: dbUrlPlaceholder,
            SECRET_KEY: appSecretPlaceholder,
          },
          enabled: true,
        },
        'remote-api': {
          url: 'https://mcp.internal.net/sse',
          transport: 'sse',
          enabled: true,
        },
        'disabled-tool': {
          command: 'should-not-appear',
          enabled: false,
        },
      };

      const allTargets: TargetId[] = ['claude', 'codex', 'pi', 'agy', 'qoder', 'trae'];
      const projected = await projectMcpConfigs(servers, projectPath, allTargets, {
        userHomeDir,
        hub: 'personal',
        projectName: 'target-project',
        gitExclude: true,
      });

      // claude(.mcp.json) + codex(.codex/config.toml) + pi(.pi/settings.json)
      // + agy(plugin.json + mcp_config.json) + qoder(.qoder/settings.local.json) + trae(.trae/mcp.json)
      expect(projected.length).toBe(7);

      // 1. claude: .mcp.json (preserves user-custom-server and adds db-query, remote-api)
      const claudeFile = projected.find((p) => p.target === 'claude');
      expect(claudeFile).toBeDefined();
      const claudeParsed = JSON.parse(claudeFile?.content ?? '{}');
      expect(claudeParsed.mcpServers['user-custom-server']).toBeDefined();
      expect(claudeParsed.mcpServers['db-query']).toBeDefined();
      expect(claudeParsed.mcpServers['disabled-tool']).toBeUndefined();
      // Verifies env placeholder preservation
      expect(claudeParsed.mcpServers['db-query'].env.DB_URL).toBe(dbUrlPlaceholder);

      // 2. codex: .codex/config.toml (preserves user top and footer, managed block has servers)
      const codexFile = projected.find((p) => p.target === 'codex');
      expect(codexFile).toBeDefined();
      expect(codexFile?.content).toContain('# User Codex Config\nmodel = "gpt-5"');
      expect(codexFile?.content).toContain('# User Footer Settings\ntimeout = 60');
      expect(codexFile?.content).toContain('[mcp_servers.db-query]');
      expect(codexFile?.content).toContain(JSON.stringify(dbUrlPlaceholder));
      expect(codexFile?.content).not.toContain('disabled-tool');

      // 3. pi: .pi/settings.json
      const piFile = projected.find((p) => p.target === 'pi');
      expect(piFile).toBeDefined();
      const piParsed = JSON.parse(piFile?.content ?? '{}');
      expect(piParsed.mcpServers['db-query']).toBeDefined();

      // 4. agy: isolated Workspace Plugin under .agents/plugins/agenthub-proj-*, NEVER writes ~/.gemini
      const agyFiles = projected.filter((p) => p.target === 'agy');
      expect(agyFiles).toHaveLength(2);
      for (const f of agyFiles) {
        expect(f.filePath).not.toContain('.gemini');
        expect(f.relativePath).toMatch(
          /^\.agents\/plugins\/agenthub-proj-target-project-[0-9a-f]{6}\//,
        );
      }
      const agyMcpFile = agyFiles.find((p) => p.filePath.endsWith('mcp_config.json'));
      expect(agyMcpFile).toBeDefined();
      const agyParsed = JSON.parse(agyMcpFile?.content ?? '{}');
      expect(agyParsed.mcpServers['db-query']).toBeDefined();
      expect(agyParsed.mcpServers['db-query'].type).toBeUndefined();
      // AGY rejects unsupported SSE transport and extracts non-matching env placeholders into variables
      expect(agyParsed.mcpServers['remote-api']).toBeUndefined();
      expect(Array.isArray(agyParsed.variables)).toBe(true);
      expect(agyParsed.variables.map((v: { name: string }) => v.name).sort()).toEqual([
        'APP_SECRET',
        'DATABASE_URL',
      ]);

      // 5. qoder: routes to .qoder/settings.local.json when gitExclude=true
      const qoderFile = projected.find((p) => p.target === 'qoder');
      expect(qoderFile).toBeDefined();
      expect(qoderFile?.relativePath).toBe('.qoder/settings.local.json');
      const qoderParsed = JSON.parse(qoderFile?.content ?? '{}');
      expect(qoderParsed.mcpServers['remote-api'].type).toBe('sse');

      // 6. trae: .trae/mcp.json
      const traeFile = projected.find((p) => p.target === 'trae');
      expect(traeFile).toBeDefined();
      const traeParsed = JSON.parse(traeFile?.content ?? '{}');
      expect(traeParsed.mcpServers['db-query']).toBeDefined();
    });

    it('returns empty array when no servers are enabled', async () => {
      const servers: Record<string, McpServerConfig> = {
        tool1: { command: 'cmd', enabled: false },
      };
      const result = await projectMcpConfigs(servers, tmpDir, ['claude']);
      expect(result).toEqual([]);
    });
  });

  describe('resolveTargetSkillLinkMode cascade', () => {
    const mockTarget = (id: string, skillLinkMode?: 'junction' | 'copy'): TargetDescriptor => ({
      id,
      builtin: true,
      description: '',
      system: { homeRoot: '' },
      project: {
        readsAgentsMd: true,
        rules: { alwaysOnMode: 'agents-md-only' },
        skillsDir: '.agents/skills',
        skillLinkMode,
      },
    });

    const baseResolved = (overrides?: Partial<ResolvedProjectConfig>): ResolvedProjectConfig => ({
      projectName: 'demo',
      projectPath: '/path',
      hub: 'personal',
      profile: 'dev',
      targets: ['agy'],
      gitExclude: false,
      skillLinkMode: 'junction',
      ruleSegments: [],
      skills: [],
      deduplicatedSkills: [],
      agents: [],
      mcpServers: {},
      deduplicatedMcpServers: [],
      inheritedSystem: {
        declaredInExtends: false,
        strippedProfileKeys: [],
        systemRuleNames: [],
        systemSkillNames: [],
        systemMcpNames: [],
      },
      ...overrides,
    });

    it('prioritizes target_overrides over project and machine defaults', () => {
      const target = mockTarget('agy', 'copy');
      const resolved = baseResolved({
        skillLinkMode: 'junction',
        explicitProjectSkillLinkMode: 'junction',
        targetOverrides: { agy: { skill_link_mode: 'copy' } },
      });
      expect(resolveTargetSkillLinkMode(target, resolved)).toBe('copy');
    });

    it('prioritizes explicit project-level mode over target builtin preference', () => {
      const target = mockTarget('agy', 'copy');
      const resolved = baseResolved({
        skillLinkMode: 'junction',
        explicitProjectSkillLinkMode: 'junction',
      });
      expect(resolveTargetSkillLinkMode(target, resolved)).toBe('junction');
    });

    it('uses target builtin preference when project level has no explicit override', () => {
      const target = mockTarget('agy', 'copy');
      const resolved = baseResolved({
        skillLinkMode: 'junction', // machine default fallback
        explicitProjectSkillLinkMode: undefined,
      });
      expect(resolveTargetSkillLinkMode(target, resolved)).toBe('copy');
    });

    it('falls back to machine skillLinkMode when neither target nor project specify mode', () => {
      const target = mockTarget('claude');
      const resolved = baseResolved({
        skillLinkMode: 'junction',
      });
      expect(resolveTargetSkillLinkMode(target, resolved)).toBe('junction');
    });
  });
});

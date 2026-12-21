import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { runDoctor } from '../../src/core/doctor/index.js';
import { resolveFlatProfileChain } from '../../src/core/sot/flat-config.js';
import { initGlobalHome } from '../../src/core/sot/global-init.js';
import { getHubPaths } from '../../src/core/sot/home.js';
import { loadMachineConfig } from '../../src/core/sot/loader.js';
import { addProject } from '../../src/core/sot/project-manager.js';
import { resolveProject, resolveSystem } from '../../src/core/sot/resolver.js';
import { buildProjectFiles, syncProject } from '../../src/core/sync/index.js';
import { readTextIfExists } from '../../src/infra/fsutil.js';

async function writeSkill(homeDir: string, name: string, description = name): Promise<void> {
  const dir = path.join(homeDir, 'skills', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
    'utf8',
  );
}

async function writeRule(homeDir: string, relPath: string, content: string): Promise<void> {
  const fullPath = path.join(homeDir, 'rules', relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
}

describe('flat profile/project SoT resolver (v1.0 Global Home)', () => {
  let tmpHome: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-sot-test-'));
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpHome, '.config', 'agent-hub');
  });

  afterEach(async () => {
    if (prevConfigRoot !== undefined) {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    } else {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('flat profiles/<id>.yaml chain', () => {
    it('resolves base-first extends chains, dedupes diamonds, and rejects cycles, missing profiles, and hub prefixes', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.profilesDir, { recursive: true });
      await fs.writeFile(
        path.join(paths.profilesDir, 'base.yaml'),
        stringifyYaml({ version: 1, id: 'base' }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'ts.yaml'),
        stringifyYaml({ version: 1, id: 'ts', extends: ['base'] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'workflow.yaml'),
        stringifyYaml({ version: 1, id: 'workflow', extends: ['base'] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'cycle-a.yaml'),
        stringifyYaml({ version: 1, id: 'cycle-a', extends: ['cycle-b'] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'cycle-b.yaml'),
        stringifyYaml({ version: 1, id: 'cycle-b', extends: ['cycle-a'] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'legacy-ref.yaml'),
        stringifyYaml({ version: 1, id: 'legacy-ref', extends: ['work:sec-profile'] }),
        'utf8',
      );

      const chain = await resolveFlatProfileChain(paths, ['ts', 'workflow']);
      expect(chain.map((n) => n.key)).toEqual(['base', 'ts', 'workflow']);
      expect(chain.map((n) => n.filePath)).toEqual([
        path.join(paths.profilesDir, 'base.yaml'),
        path.join(paths.profilesDir, 'ts.yaml'),
        path.join(paths.profilesDir, 'workflow.yaml'),
      ]);

      await expect(resolveFlatProfileChain(paths, 'cycle-a')).rejects.toThrowError(
        expect.objectContaining({ code: 'CYCLE_DETECTED', exitCode: 2 }),
      );
      await expect(resolveFlatProfileChain(paths, 'missing')).rejects.toThrowError(
        expect.objectContaining({ code: 'PROFILE_NOT_FOUND', exitCode: 2 }),
      );
      await expect(resolveFlatProfileChain(paths, 'legacy-ref')).rejects.toThrowError(
        expect.objectContaining({ code: 'CONFIG_VALIDATION_ERROR', exitCode: 2 }),
      );
    });
  });

  describe('resolveSystem & resolveProject flat composition', () => {
    it('composes Layer 0 global -> Layer 1 repo-local -> Layer 2 profiles -> Layer 3 project override + inline_rules with orthogonal dedup', async () => {
      const paths = getHubPaths(tmpHome);
      const projPath = path.join(tmpHome, 'workspace', 'my-web-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(paths.profilesDir, { recursive: true });
      await fs.mkdir(paths.projectsDir, { recursive: true });

      // 1. .local/machine.yaml（无 hub 字段）
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude', 'codex'],
          skill_link_mode: 'junction',
          projects: {
            'my-web-app': {
              path: projPath,
              profile: 'fallback',
              targets: ['claude', 'codex'],
              git_exclude: false,
            },
          },
        }),
        'utf8',
      );

      // 2. Layer 0: 根目录扁平 config.yaml + 统一资产池
      await writeRule(
        tmpHome,
        'core/00-global.md',
        '# Global Core Guidelines\nAlways write tests.',
      );
      await writeSkill(tmpHome, 'sys-skill');
      await fs.mkdir(path.join(tmpHome, 'agents'), { recursive: true });
      await fs.writeFile(
        path.join(tmpHome, 'agents', 'sys-agent.md'),
        '# Global System Agent\nShared persona.',
        'utf8',
      );
      await fs.writeFile(
        paths.configPath,
        stringifyYaml({
          version: 1,
          rules: ['core/*'],
          skills: ['sys-skill'],
          agents: ['sys-agent'],
          mcp: ['global-mcp', 'shared-mcp'],
        }),
        'utf8',
      );

      // 统一 MCP 注册表 + 其他根资产
      await fs.writeFile(
        paths.mcpPath,
        stringifyYaml({
          servers: {
            'global-mcp': { command: 'npx', args: ['-y', 'global-server'], enabled: true },
            'shared-mcp': { command: 'npx', args: ['-y', 'shared-server'], enabled: true },
            'base-mcp': { command: 'node', args: ['base-tool.js'], enabled: true },
            'extra-mcp': { command: 'extra-tool', enabled: true },
            'repo-mcp': { command: 'node', args: ['repo-tool.js'], enabled: true },
          },
        }),
        'utf8',
      );
      await writeSkill(tmpHome, 'git-workflow');
      await writeSkill(tmpHome, 'extra-linter');
      await fs.writeFile(
        path.join(tmpHome, 'agents', 'reviewer.md'),
        '# Code Reviewer Agent Persona',
        'utf8',
      );

      // 3. Layer 1: Repo-local .agenthub/
      await fs.mkdir(path.join(projPath, '.agenthub', 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(projPath, '.agenthub', 'config.yaml'),
        stringifyYaml({
          version: 1,
          targets: ['claude', 'codex'],
          rules: ['00-repo.md'],
          skills: [],
          agents: [],
          mcp: ['repo-mcp'],
          settings: { permissions: { allow: ['Bash(repo*)'] } },
          ignore: ['dist/**'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(projPath, '.agenthub', 'rules', '00-repo.md'),
        '# Repo Local Rule\nShared team baseline.',
        'utf8',
      );
      await fs.writeFile(
        path.join(projPath, '.agenthub', 'mcp.yaml'),
        stringifyYaml({
          servers: { 'repo-mcp': { command: 'node', args: ['repo-tool.js'], enabled: true } },
        }),
        'utf8',
      );

      // 4. Layer 2: profiles/base.yaml + web.yaml (extends base) + docs-pack.yaml
      await writeRule(tmpHome, '10-base.md', '# Base Coding Standard\nUse TypeScript strict mode.');
      await writeRule(tmpHome, '20-web.md', '# Web Frontend Rules\nUse Vitest for testing.');
      await writeRule(tmpHome, '30-docs.md', '# Docs Rule\nKeep docs synced.');
      await writeRule(tmpHome, '30-project.md', '# Project Rule File\nOnly this app.');
      await fs.writeFile(
        path.join(paths.profilesDir, 'base.yaml'),
        stringifyYaml({
          version: 1,
          id: 'base',
          rules: ['10-base.md'],
          mcp: ['base-mcp'],
          settings: {
            permissions: { allow: ['Bash(tsc*)'] },
            hooks: { PreToolUse: ['base-hook'] },
          },
          ignore: ['*.log'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'web.yaml'),
        stringifyYaml({
          version: 1,
          id: 'web',
          extends: ['base'],
          rules: ['20-web.md', '10-base.md', 'core/00-global.md'],
          skills: ['git-workflow', 'sys-skill'],
          agents: ['reviewer', 'sys-agent'],
          mcp: ['extra-mcp'],
          settings: {
            permissions: {
              allow: ['Bash(vitest*)', 'Bash(tsc*)'],
              ask: ['Bash(git push*)'],
            },
            hooks: { PreToolUse: ['web-hook'], PostToolUse: ['ts-post'] },
          },
          ignore: ['coverage/**', 'dist/**'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'docs-pack.yaml'),
        stringifyYaml({
          version: 1,
          id: 'docs-pack',
          rules: ['30-docs.md'],
          settings: {
            permissions: { deny: ['Read(.env)'] },
            hooks: { PreToolUse: ['docs-hook'] },
          },
          ignore: ['.cache/**'],
        }),
        'utf8',
      );

      // 5. Layer 3: projects/my-web-app.yaml（profile 覆盖 binding，extends 追加 profile 链 + inline_rules）
      await fs.writeFile(
        path.join(paths.projectsDir, 'my-web-app.yaml'),
        stringifyYaml({
          version: 1,
          name: 'my-web-app',
          profile: 'web',
          extends: ['docs-pack'],
          targets: ['claude', 'trae'],
          git_exclude: true,
          rules: ['30-project.md'],
          skills: ['extra-linter', 'sys-skill'],
          agents: [],
          mcp: ['extra-mcp', 'shared-mcp'],
          settings: {
            permissions: { deny: ['Read(.env*)'] },
            hooks: { PreToolUse: ['project-hook'] },
          },
          ignore: ['.env.local'],
          inline_rules: '# Project Custom Override\nDisable telemetry.',
        }),
        'utf8',
      );

      const system = await resolveSystem(tmpHome);
      expect(system.hub).toBe('global');
      expect(system.ruleSegments).toHaveLength(1);
      expect(system.ruleSegments[0]).toMatchObject({
        layer: 'global',
        name: 'core/00-global.md',
        source: 'config.yaml',
        activation: 'always',
      });
      expect(Object.keys(system.mcpServers).sort()).toEqual(['global-mcp', 'shared-mcp']);

      const resolved = await resolveProject(tmpHome, 'my-web-app');

      expect(resolved.projectName).toBe('my-web-app');
      expect(resolved.projectPath).toBe(projPath);
      expect(resolved.hub).toBe('global');
      expect(resolved.profile).toBe('web');
      expect(resolved.profileExtends).toEqual(['docs-pack']);
      expect(resolved.targets).toEqual(['claude', 'trae']);
      expect(resolved.gitExclude).toBe(true);
      expect(resolved.skillLinkMode).toBe('junction');

      expect(resolved.ruleSegments.map((s) => `${s.layer}:${s.source}:${s.name}`)).toEqual([
        'repo-local:repo-local:00-repo.md',
        'profile:profiles/base.yaml:10-base.md',
        'profile:profiles/web.yaml:20-web.md',
        'profile:profiles/docs-pack.yaml:30-docs.md',
        'overlay:projects/my-web-app.yaml:30-project.md',
        'overlay:projects/my-web-app.yaml:inline_rules',
      ]);
      expect(resolved.ruleSegments[5]?.content).toBe(
        '# Project Custom Override\nDisable telemetry.',
      );

      expect(resolved.inheritedSystem.systemRuleNames).toEqual(['core/00-global.md']);
      expect(resolved.inheritedSystem.systemSkillNames).toEqual(['sys-skill']);
      expect(resolved.inheritedSystem.systemMcpNames).toEqual(['global-mcp', 'shared-mcp']);

      // 与全局底座正交去重：sys-skill / sys-agent / shared-mcp 已由 Layer 0 挂载
      expect(resolved.deduplicatedSkills.map((s) => s.name)).toEqual(['sys-skill']);
      expect(resolved.skills.map((s) => s.name)).toEqual(['git-workflow', 'extra-linter']);
      expect(resolved.deduplicatedAgents).toEqual(['sys-agent']);
      expect(resolved.agents.map((a) => a.name)).toEqual(['reviewer']);
      expect(resolved.agents[0]?.content).toBe('# Code Reviewer Agent Persona');
      expect(resolved.deduplicatedMcpServers).toEqual(['shared-mcp']);
      expect(Object.keys(resolved.mcpServers).sort()).toEqual([
        'base-mcp',
        'extra-mcp',
        'repo-mcp',
      ]);

      expect(resolved.settings).toEqual({
        permissions: {
          allow: ['Bash(repo*)', 'Bash(tsc*)', 'Bash(vitest*)'],
          ask: ['Bash(git push*)'],
          deny: ['Read(.env)', 'Read(.env*)'],
        },
        hooks: {
          PreToolUse: ['project-hook'],
          PostToolUse: ['ts-post'],
        },
      });
      expect(resolved.ignore).toEqual([
        'dist/**',
        '*.log',
        'coverage/**',
        '.cache/**',
        '.env.local',
      ]);

      const agentsFile = buildProjectFiles(resolved).find((f) => f.relativePath === 'AGENTS.md');
      expect(agentsFile?.content).toContain('# AgentHub Managed Rules (my-web-app)');
      expect(agentsFile?.content).toContain('- Profile: `web` (+ `docs-pack`)');
      expect(agentsFile?.content).not.toContain('- Hub:');
      expect(agentsFile?.content).toContain('## [profile] 10-base.md (profiles/base.yaml)');
      expect(agentsFile?.content).toContain('## [overlay] inline_rules (projects/my-web-app.yaml)');
      expect(agentsFile?.content).not.toContain('Global Core Guidelines');
    });

    it('honors project override ?? binding ?? false for targets/git_exclude and binding profile fallback', async () => {
      const paths = getHubPaths(tmpHome);
      const projPath = path.join(tmpHome, 'workspace', 'binding-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(paths.profilesDir, { recursive: true });
      await fs.mkdir(paths.projectsDir, { recursive: true });
      await fs.writeFile(
        path.join(paths.profilesDir, 'binding-prof.yaml'),
        stringifyYaml({ version: 1, id: 'binding-prof' }),
        'utf8',
      );
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude', 'codex'],
          skill_link_mode: 'junction',
          projects: {
            'binding-app': {
              path: projPath,
              profile: 'binding-prof',
              targets: ['claude', 'codex'],
              git_exclude: true,
            },
          },
        }),
        'utf8',
      );

      const withoutOverride = await resolveProject(tmpHome, 'binding-app');
      expect(withoutOverride.profile).toBe('binding-prof');
      expect(withoutOverride.targets).toEqual(['claude', 'codex']);
      expect(withoutOverride.gitExclude).toBe(true);
      expect(withoutOverride.profileExtends).toBeUndefined();

      // 项目补丁显式 false 覆盖 machine binding true
      await fs.writeFile(
        path.join(paths.projectsDir, 'binding-app.yaml'),
        stringifyYaml({
          version: 1,
          profile: 'binding-prof',
          targets: ['claude'],
          git_exclude: false,
        }),
        'utf8',
      );
      const withOverride = await resolveProject(tmpHome, 'binding-app');
      expect(withOverride.targets).toEqual(['claude']);
      expect(withOverride.gitExclude).toBe(false);
    });

    it('supports asset-pool wildcards and builtin: skills in profile and project declarations while deduplicating root baseline', async () => {
      const paths = getHubPaths(tmpHome);
      const projPath = path.join(tmpHome, 'workspace', 'wild-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(paths.profilesDir, { recursive: true });
      await fs.mkdir(paths.projectsDir, { recursive: true });

      await writeRule(tmpHome, 'core/00-global.md', '# Global Rule\n');
      await writeRule(tmpHome, 'ts/strict.md', '# TS Strict\nNever use any.');
      await writeRule(tmpHome, 'ts/loose.md', '# TS Loose\n');
      await writeSkill(tmpHome, 'code-review');
      await writeSkill(tmpHome, 'code-format');
      await fs.mkdir(path.join(tmpHome, 'agents', 'team'), { recursive: true });
      await fs.writeFile(
        path.join(tmpHome, 'agents', 'team', 'qa.md'),
        '# QA Agent\nRun checks.',
        'utf8',
      );
      await fs.writeFile(
        paths.mcpPath,
        stringifyYaml({
          servers: {
            'postgres-dev': { command: 'npx', args: ['-y', 'pg-dev'], enabled: true },
            'postgres-prod': { command: 'npx', args: ['-y', 'pg-prod'], enabled: true },
            'global-util': { command: 'npx', args: ['-y', 'util'], enabled: true },
          },
        }),
        'utf8',
      );
      await fs.writeFile(
        paths.configPath,
        stringifyYaml({
          version: 1,
          rules: ['core/*'],
          skills: ['code-review'],
          agents: [],
          mcp: ['global-util'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'wild.yaml'),
        stringifyYaml({
          version: 1,
          id: 'wild',
          rules: ['ts/*', 'core/00-global.md'],
          skills: ['builtin:agent-hub-workflow', 'code-*'],
          agents: ['team/*'],
          mcp: ['postgres-*'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.projectsDir, 'wild-app.yaml'),
        stringifyYaml({
          version: 1,
          profile: 'wild',
          inline_rules: '# Inline Patch\n',
        }),
        'utf8',
      );
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'wild-app': {
              path: projPath,
              profile: 'wild',
              targets: ['claude'],
              git_exclude: false,
            },
          },
        }),
        'utf8',
      );

      const resolved = await resolveProject(tmpHome, 'wild-app');
      expect(resolved.ruleSegments.map((s) => s.name)).toEqual([
        'ts/loose.md',
        'ts/strict.md',
        'inline_rules',
      ]);
      expect(resolved.skills.map((s) => s.name).sort()).toEqual([
        'agent-hub-workflow',
        'code-format',
      ]);
      expect(resolved.deduplicatedSkills.map((s) => s.name)).toEqual(['code-review']);
      const builtinSkill = resolved.skills.find((s) => s.name === 'agent-hub-workflow');
      expect(builtinSkill?.sourceHub).toBe('builtin');
      expect(resolved.agents.map((a) => a.name)).toEqual(['team/qa']);
      expect(Object.keys(resolved.mcpServers).sort()).toEqual(['postgres-dev', 'postgres-prod']);
    });

    it('rejects legacy <hub>:<asset> prefix in root config.yaml and strict project override hub field', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(paths.profilesDir, { recursive: true });
      await fs.mkdir(paths.projectsDir, { recursive: true });
      await fs.writeFile(
        path.join(paths.profilesDir, 'dev.yaml'),
        stringifyYaml({ version: 1, id: 'dev' }),
        'utf8',
      );
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'p-app': {
              path: path.join(tmpHome, 'p'),
              profile: 'dev',
            },
          },
        }),
        'utf8',
      );

      // 1) 根 config.yaml 的 <hub>:<asset> 前缀
      await fs.writeFile(
        paths.configPath,
        stringifyYaml({ version: 1, skills: ['work:internal-tool'] }),
        'utf8',
      );
      await expect(resolveSystem(tmpHome)).rejects.toThrowError(
        expect.objectContaining({ code: 'CONFIG_VALIDATION_ERROR', exitCode: 2 }),
      );

      // 2) projects/<name>.yaml 拒绝旧版 hub 字段
      await fs.writeFile(
        path.join(paths.projectsDir, 'p-app.yaml'),
        stringifyYaml({ version: 1, hub: 'work', profile: 'dev' }),
        'utf8',
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'CONFIG_VALIDATION_ERROR', exitCode: 2 }),
      );

      // 3) project extends 拒绝 system: 前缀
      await fs.writeFile(
        path.join(paths.projectsDir, 'p-app.yaml'),
        stringifyYaml({ version: 1, profile: 'dev', extends: ['system:default'] }),
        'utf8',
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'CONFIG_VALIDATION_ERROR', exitCode: 2 }),
      );
    });

    it('throws PROJECT_NOT_FOUND when project is not in machine.yaml', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
        'utf8',
      );

      await expect(resolveProject(tmpHome, 'non-existent')).rejects.toThrowError(
        expect.objectContaining({ code: 'PROJECT_NOT_FOUND', exitCode: 2 }),
      );
    });

    it('addProject writes projects/<name>.yaml template without targets and honors machine.yaml target changes', async () => {
      await initGlobalHome({ home: tmpHome });
      const paths = getHubPaths(tmpHome);
      const projDir = path.join(tmpHome, 'sample-app');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'sample-app' }),
        'utf8',
      );

      const added = await addProject(tmpHome, { path: projDir, name: 'sample-app' });
      expect(added.projectFileCreated).toBe(true);
      expect(added.projectFile).toBe(
        path.join(paths.projectsDir, 'sample-app.yaml').replace(/\\/g, '/'),
      );

      const projectContent = await readTextIfExists(added.projectFile);
      expect(projectContent).toBeDefined();
      const parsedProject = parseYaml(projectContent ?? '') as {
        profile?: string;
        targets?: unknown;
        inline_rules?: string;
      };
      expect(parsedProject.profile).toBe('default');
      expect(parsedProject.targets).toBeUndefined();
      expect(parsedProject.inline_rules).toContain('sample-app 项目覆盖规则');

      const machine = await loadMachineConfig(paths.machineConfigPath);
      const projBinding = machine.projects['sample-app'];
      expect(projBinding).toBeDefined();
      if (projBinding) {
        projBinding.targets = ['agy'];
      }
      await fs.writeFile(paths.machineConfigPath, stringifyYaml(machine), 'utf8');

      const resolved = await resolveProject(tmpHome, 'sample-app');
      expect(resolved.targets).toEqual(['agy']);

      const otherDir = path.join(tmpHome, 'missing-profile-app');
      await fs.mkdir(otherDir, { recursive: true });
      await expect(
        addProject(tmpHome, { path: otherDir, name: 'missing-profile-app', profile: 'no-such' }),
      ).rejects.toThrowError(expect.objectContaining({ code: 'PROFILE_NOT_FOUND', exitCode: 2 }));
      const reloaded = await loadMachineConfig(paths.machineConfigPath);
      expect(reloaded.projects['missing-profile-app']).toBeUndefined();
    });
  });

  describe('diamond dependency composition & sync', () => {
    it('deduplicates diamond profile extends and keeps doctor error-free', async () => {
      await initGlobalHome({ home: tmpHome });
      const paths = getHubPaths(tmpHome);
      const projPath = path.join(tmpHome, 'workspace', 'diamond-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.projectsDir, { recursive: true });

      await writeRule(tmpHome, '00-base.md', '# Shared Base\nNever repeat baseline.');
      await writeRule(tmpHome, '10-ts.md', '# TS Standard\nStrict types.');
      await writeRule(tmpHome, '20-workflow.md', '# Engineering Workflow\nUse TDD.');

      await fs.writeFile(
        path.join(paths.profilesDir, 'personal-base.yaml'),
        stringifyYaml({
          version: 1,
          id: 'personal-base',
          rules: ['00-base.md'],
          ignore: ['*.log'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'personal-ts.yaml'),
        stringifyYaml({
          version: 1,
          id: 'personal-ts',
          extends: ['personal-base'],
          rules: ['10-ts.md'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.profilesDir, 'engineering-workflow.yaml'),
        stringifyYaml({
          version: 1,
          id: 'engineering-workflow',
          extends: ['personal-base'],
          rules: ['20-workflow.md'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(paths.projectsDir, 'diamond-app.yaml'),
        stringifyYaml({
          version: 1,
          name: 'diamond-app',
          profile: 'personal-ts',
          extends: ['engineering-workflow'],
        }),
        'utf8',
      );
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'diamond-app': {
              path: projPath,
              profile: 'personal-ts',
              targets: ['claude'],
              git_exclude: false,
            },
          },
        }),
        'utf8',
      );

      const chain = await resolveFlatProfileChain(paths, ['personal-ts', 'engineering-workflow']);
      expect(chain.map((n) => n.key)).toEqual([
        'personal-base',
        'personal-ts',
        'engineering-workflow',
      ]);

      const resolved = await resolveProject(tmpHome, 'diamond-app');
      expect(resolved.ruleSegments.map((s) => `${s.source}/${s.name}`)).toEqual([
        'profiles/personal-base.yaml/00-base.md',
        'profiles/personal-ts.yaml/10-ts.md',
        'profiles/engineering-workflow.yaml/20-workflow.md',
      ]);

      await syncProject(tmpHome, 'diamond-app');
      const agentsContent = await fs.readFile(path.join(projPath, 'AGENTS.md'), 'utf8');
      expect(agentsContent.match(/## \[profile\] 00-base\.md/g)).toHaveLength(1);
      expect(agentsContent).toContain('- Profile: `personal-ts` (+ `engineering-workflow`)');

      const report = await runDoctor(tmpHome, { project: 'diamond-app' });
      expect(report.summary.errors).toBe(0);
    });
  });
});

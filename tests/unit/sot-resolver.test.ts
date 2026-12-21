import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { runDoctor } from '../../src/core/doctor/index.js';
import { getHubPaths } from '../../src/core/sot/home.js';
import { initLegacyHub } from '../../src/core/sot/hub-init.js';
import { discoverHubs, loadMachineConfig, resolveProfileChain } from '../../src/core/sot/loader.js';
import { addProject } from '../../src/core/sot/project-manager.js';
import { resolveProject, resolveSystem } from '../../src/core/sot/resolver.js';
import { buildProjectFiles, syncProject } from '../../src/core/sync/index.js';
import { readTextIfExists } from '../../src/infra/fsutil.js';

describe('sot-resolver module (v1.0 Global Home)', () => {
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

  describe('resolveProfileChain & metadata-driven isolation', () => {
    it('detects circular inheritance between profiles and throws CYCLE_DETECTED', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const profADir = path.join(personalDir, 'profiles', 'profA');
      const profBDir = path.join(personalDir, 'profiles', 'profB');
      await fs.mkdir(profADir, { recursive: true });
      await fs.mkdir(profBDir, { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );

      await fs.writeFile(
        path.join(profADir, 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'profA', extends: ['profB'] }),
      );
      await fs.writeFile(
        path.join(profBDir, 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'profB', extends: ['profA'] }),
      );

      const hubMap = await discoverHubs(paths);
      await expect(resolveProfileChain(paths, 'personal', 'profA', hubMap)).rejects.toThrowError(
        expect.objectContaining({ code: 'CYCLE_DETECTED', exitCode: 2 }),
      );
    });

    it('enforces isolation when a non-isolated hub profile references an isolated: true hub profile', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const workDir = path.join(paths.hubsDir, 'work');
      const profDir = path.join(personalDir, 'profiles', 'my-prof');
      await fs.mkdir(profDir, { recursive: true });
      await fs.mkdir(path.join(workDir, 'profiles', 'sec-profile'), { recursive: true });

      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );
      await fs.writeFile(
        path.join(workDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'work', isolated: true }),
      );
      await fs.writeFile(
        path.join(profDir, 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'my-prof', extends: ['work:sec-profile'] }),
      );

      const hubMap = await discoverHubs(paths);
      await expect(resolveProfileChain(paths, 'personal', 'my-prof', hubMap)).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );
    });
  });

  describe('resolveSystem & resolveProject dual-scope deterministic merge', () => {
    it('separates Layer 0 (system/config.yaml) from Layer 2 (Profile + extends) -> Layer 3 (Overlay)', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const projPath = path.join(tmpHome, 'workspace', 'my-web-app');
      await fs.mkdir(projPath, { recursive: true });

      // 1. .local/machine.yaml
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude', 'codex'],
          skill_link_mode: 'junction',
          projects: {
            'my-web-app': {
              hub: 'personal',
              profile: 'web',
              path: projPath,
            },
          },
        }),
      );

      // 2. Layer 0: system/config.yaml + system/mcp.yaml
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(paths.systemDir, 'config.yaml'),
        stringifyYaml({
          version: 1,
          rules: ['00-global.md'],
          skills: [],
          agents: [],
          mcp: [],
        }),
      );
      await fs.writeFile(
        path.join(paths.systemDir, 'rules', '00-global.md'),
        '# Global Core Guidelines\nAlways write tests.',
      );
      await fs.writeFile(
        path.join(paths.systemDir, 'mcp.yaml'),
        stringifyYaml({
          servers: {
            'global-mcp': { command: 'npx', args: ['-y', 'global-server'] },
          },
        }),
      );

      // 3. Hub manifest + Base profile (extended by web)
      await fs.mkdir(personalDir, { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );
      const baseProfDir = path.join(personalDir, 'profiles', 'base');
      await fs.mkdir(path.join(baseProfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(baseProfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'base',
          rules: ['10-base-coding.md'],
          mcp: ['base-mcp'],
        }),
      );
      await fs.writeFile(
        path.join(baseProfDir, 'rules', '10-base-coding.md'),
        '# Base Coding Standard\nUse TypeScript strict mode.',
      );
      await fs.mkdir(path.join(personalDir, 'mcp'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'mcp', 'base-mcp.yaml'),
        stringifyYaml({
          servers: {
            'base-mcp': { command: 'node', args: ['base-tool.js'] },
          },
        }),
      );

      // 4. Web profile
      const webProfDir = path.join(personalDir, 'profiles', 'web');
      await fs.mkdir(path.join(webProfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(webProfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'web',
          extends: ['base'],
          rules: ['20-web-rules.md'],
          skills: ['git-workflow'],
          agents: ['reviewer'],
        }),
      );
      await fs.writeFile(
        path.join(webProfDir, 'rules', '20-web-rules.md'),
        '# Web Frontend Rules\nUse Vitest for testing.',
      );

      const skillDir = path.join(personalDir, 'skills', 'git-workflow');
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: git-workflow\n---');

      const agentsDir = path.join(personalDir, 'agents');
      await fs.mkdir(agentsDir, { recursive: true });
      await fs.writeFile(path.join(agentsDir, 'reviewer.md'), '# Code Reviewer Agent Persona');

      // 5. Layer 3: Project Overlay (isomorphic BundleSpec fields: skills, mcp)
      const overlayDir = path.join(personalDir, 'overlays', 'my-web-app');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          version: 1,
          name: 'my-web-app',
          hub: 'personal',
          profile: 'web',
          targets: ['claude', 'trae'],
          skills: ['extra-linter'],
          mcp: ['extra-mcp'],
          git_exclude: true,
        }),
      );
      await fs.writeFile(
        path.join(overlayDir, 'overlay.md'),
        '# Project Custom Override\nDisable telemetry.',
      );

      const extraSkillDir = path.join(personalDir, 'skills', 'extra-linter');
      await fs.mkdir(extraSkillDir, { recursive: true });
      await fs.writeFile(path.join(extraSkillDir, 'SKILL.md'), '---\nname: extra-linter\n---');

      await fs.writeFile(
        path.join(personalDir, 'mcp', 'extra-mcp.yaml'),
        stringifyYaml({
          servers: {
            'extra-mcp': { command: 'extra-tool' },
          },
        }),
      );

      const system = await resolveSystem(tmpHome);
      expect(system.hub).toBe('system');
      expect(system.ruleSegments).toHaveLength(1);
      expect(system.ruleSegments[0]).toMatchObject({
        layer: 'global',
        name: '00-global.md',
        source: 'system',
        activation: 'always',
      });
      expect(Object.keys(system.mcpServers)).toEqual(['global-mcp']);

      const resolved = await resolveProject(tmpHome, 'my-web-app');

      expect(resolved.projectName).toBe('my-web-app');
      expect(resolved.projectPath).toBe(projPath);
      expect(resolved.hub).toBe('personal');
      expect(resolved.profile).toBe('web');
      expect(resolved.profileExtends).toBeUndefined();
      expect(resolved.targets).toEqual(['claude', 'trae']);
      expect(resolved.gitExclude).toBe(true);
      expect(resolved.skillLinkMode).toBe('junction');

      expect(resolved.ruleSegments).toHaveLength(3);
      expect(resolved.ruleSegments[0]).toMatchObject({
        layer: 'profile',
        name: '10-base-coding.md',
        source: 'personal:base',
      });
      expect(resolved.ruleSegments[1]).toMatchObject({
        layer: 'profile',
        name: '20-web-rules.md',
        source: 'personal:web',
      });
      expect(resolved.ruleSegments[2]).toMatchObject({
        layer: 'overlay',
        name: 'overlay.md',
        source: 'personal:overlays/my-web-app',
      });
      expect(resolved.inheritedSystem.systemRuleNames).toEqual(['00-global.md']);
      expect(resolved.inheritedSystem.systemMcpNames).toEqual(['global-mcp']);

      const skillNames = resolved.skills.map((s) => s.name);
      expect(skillNames).toContain('git-workflow');
      expect(skillNames).toContain('extra-linter');

      expect(resolved.agents).toHaveLength(1);
      expect(resolved.agents[0]?.name).toBe('reviewer');
      expect(resolved.agents[0]?.content).toBe('# Code Reviewer Agent Persona');

      expect(Object.keys(resolved.mcpServers).sort()).toEqual(['base-mcp', 'extra-mcp']);

      // Verify byte-for-byte legacy AGENTS.md projection format when overlay.extends is omitted
      const agentsFile = buildProjectFiles(resolved).find((f) => f.relativePath === 'AGENTS.md');
      expect(agentsFile?.content).toBe(
        [
          '# AgentHub Managed Rules (my-web-app)',
          '',
          '- Hub: `personal`',
          '- Profile: `web`',
          '- Skills: `git-workflow`, `extra-linter`',
          '',
          '## [profile] 10-base-coding.md (personal:base)',
          '',
          '# Base Coding Standard',
          'Use TypeScript strict mode.',
          '',
          '## [profile] 20-web-rules.md (personal:web)',
          '',
          '# Web Frontend Rules',
          'Use Vitest for testing.',
          '',
          '## [overlay] overlay.md (personal:overlays/my-web-app)',
          '',
          '# Project Custom Override',
          'Disable telemetry.',
        ].join('\n'),
      );
    });

    it('enforces isolation when system/config.yaml references an isolated: true hub skill', async () => {
      const paths = getHubPaths(tmpHome);
      const workDir = path.join(paths.hubsDir, 'work');
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.mkdir(path.join(workDir, 'skills', 'internal-tool'), { recursive: true });

      await fs.writeFile(
        path.join(workDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'work', isolated: true }),
      );
      await fs.writeFile(
        path.join(paths.systemDir, 'config.yaml'),
        stringifyYaml({
          version: 1,
          skills: ['work:internal-tool'],
        }),
      );
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
      );

      await expect(resolveSystem(tmpHome)).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );
    });

    it('enforces isolation when a personal project overlay declares an isolated: true hub', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const workDir = path.join(paths.hubsDir, 'work');
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(personalDir, { recursive: true });
      await fs.mkdir(workDir, { recursive: true });

      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );
      await fs.writeFile(
        path.join(workDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'work', isolated: true }),
      );

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'personal-proj': {
              hub: 'personal',
              profile: 'dev',
              path: path.join(tmpHome, 'p'),
            },
          },
        }),
      );

      const overlayDir = path.join(personalDir, 'overlays', 'personal-proj');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          version: 1,
          name: 'personal-proj',
          hub: 'work',
          profile: 'dev',
        }),
      );

      await expect(resolveProject(tmpHome, 'personal-proj')).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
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
      );

      await expect(resolveProject(tmpHome, 'non-existent')).rejects.toThrowError(
        expect.objectContaining({ code: 'PROJECT_NOT_FOUND', exitCode: 2 }),
      );
    });

    it('addProject does not write targets to overlay.yaml and honors machine.yaml target changes', async () => {
      const projDir = path.join(tmpHome, 'sample-app');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'sample-app' }),
      );

      await initLegacyHub({ home: tmpHome });
      const paths = getHubPaths(tmpHome);

      await addProject(tmpHome, { path: projDir, name: 'sample-app' });

      const overlayYamlPath = path.join(
        paths.hubsDir,
        'default',
        'overlays',
        'sample-app',
        'overlay.yaml',
      );
      const overlayContent = await readTextIfExists(overlayYamlPath);
      expect(overlayContent).toBeDefined();
      const parsedOverlay = parseYaml(overlayContent ?? '');
      expect(parsedOverlay.targets).toBeUndefined();

      const machine = await loadMachineConfig(paths.machineConfigPath);
      const projBinding = machine.projects['sample-app'];
      expect(projBinding).toBeDefined();
      if (projBinding) {
        projBinding.targets = ['agy'];
      }
      await fs.writeFile(paths.machineConfigPath, stringifyYaml(machine), 'utf8');

      const resolved = await resolveProject(tmpHome, 'sample-app');
      expect(resolved.targets).toEqual(['agy']);
    });
  });

  describe('overlay.yaml extends multi-profile composition & isolation', () => {
    it('merges profile + overlay.extends + overlay in precedence order across rules, skills, agents, mcp, settings, and ignore', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const extraDir = path.join(paths.hubsDir, 'extra');
      const projPath = path.join(tmpHome, 'workspace', 'composed-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.mkdir(personalDir, { recursive: true });
      await fs.mkdir(extraDir, { recursive: true });

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'composed-app': {
              hub: 'personal',
              profile: 'ts-cli',
              path: projPath,
            },
          },
        }),
      );

      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );
      await fs.writeFile(
        path.join(extraDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'extra', isolated: false }),
      );

      // Skills in personal and extra (same skill name `shared-skill` to verify override precedence)
      await fs.mkdir(path.join(personalDir, 'skills', 'shared-skill'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'skills', 'shared-skill', 'SKILL.md'),
        '---\nname: shared-skill\ndescription: personal version\n---',
      );
      await fs.mkdir(path.join(extraDir, 'skills', 'shared-skill'), { recursive: true });
      await fs.writeFile(
        path.join(extraDir, 'skills', 'shared-skill', 'SKILL.md'),
        '---\nname: shared-skill\ndescription: extra version\n---',
      );
      await fs.mkdir(path.join(personalDir, 'skills', 'overlay-skill'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'skills', 'overlay-skill', 'SKILL.md'),
        '---\nname: overlay-skill\ndescription: overlay skill\n---',
      );

      // Agents in personal and extra
      await fs.mkdir(path.join(personalDir, 'agents'), { recursive: true });
      await fs.writeFile(path.join(personalDir, 'agents', 'reviewer.md'), '# Personal Reviewer');
      await fs.mkdir(path.join(extraDir, 'agents'), { recursive: true });
      await fs.writeFile(path.join(extraDir, 'agents', 'reviewer.md'), '# Extra Reviewer');
      await fs.writeFile(path.join(personalDir, 'agents', 'local-agent.md'), '# Local Agent');

      // MCP definitions in personal and extra
      await fs.mkdir(path.join(personalDir, 'mcp'), { recursive: true });
      await fs.mkdir(path.join(extraDir, 'mcp'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'mcp', 'ts-mcp.yaml'),
        stringifyYaml({
          servers: {
            'shared-mcp': { command: 'from-ts' },
            'ts-only': { command: 'ts-cmd' },
          },
        }),
      );
      await fs.writeFile(
        path.join(extraDir, 'mcp', 'wf-mcp.yaml'),
        stringifyYaml({
          servers: {
            'shared-mcp': { command: 'from-extra-wf' },
            'wf-only': { command: 'wf-cmd' },
          },
        }),
      );
      await fs.writeFile(
        path.join(personalDir, 'mcp', 'overlay-mcp.yaml'),
        stringifyYaml({
          servers: {
            'shared-mcp': { command: 'from-overlay' },
            'overlay-only': { command: 'overlay-cmd' },
          },
        }),
      );

      // Profile 1: personal:ts-cli
      const tsDir = path.join(personalDir, 'profiles', 'ts-cli');
      await fs.mkdir(path.join(tsDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(tsDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'ts-cli',
          rules: ['10-ts.md'],
          skills: ['shared-skill'],
          agents: ['reviewer'],
          mcp: ['ts-mcp'],
          settings: {
            permissions: { allow: ['Bash(tsc*)'] },
            hooks: { PreToolUse: ['ts-hook'], PostToolUse: ['ts-post'] },
          },
          ignore: ['dist/**'],
        }),
      );
      await fs.writeFile(path.join(tsDir, 'rules', '10-ts.md'), 'TS rule body');

      // Profile 2 (extended #1): extra:workflow
      const wfDir = path.join(extraDir, 'profiles', 'workflow');
      await fs.mkdir(path.join(wfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(wfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'workflow',
          rules: ['20-workflow.md'],
          skills: ['shared-skill'],
          agents: ['reviewer'],
          mcp: ['wf-mcp'],
          settings: {
            permissions: {
              allow: ['Bash(vitest*)', 'Bash(tsc*)'],
              ask: ['Bash(git push*)'],
            },
            hooks: { PreToolUse: ['wf-hook'], Stop: ['wf-stop'] },
          },
          ignore: ['coverage/**', 'dist/**'],
        }),
      );
      await fs.writeFile(path.join(wfDir, 'rules', '20-workflow.md'), 'Workflow rule body');

      // Profile 3 (extended #2): personal:docs-pack
      const docsDir = path.join(personalDir, 'profiles', 'docs-pack');
      await fs.mkdir(path.join(docsDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(docsDir, 'profile.yaml'),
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
      );
      await fs.writeFile(path.join(docsDir, 'rules', '30-docs.md'), 'Docs rule body');

      // Overlay with extends + own overrides
      const overlayDir = path.join(personalDir, 'overlays', 'composed-app');
      await fs.mkdir(path.join(overlayDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          version: 1,
          name: 'composed-app',
          profile: 'ts-cli',
          extends: ['extra:workflow', 'docs-pack'],
          rules: ['40-local.md'],
          skills: ['overlay-skill'],
          agents: ['local-agent'],
          mcp: ['overlay-mcp'],
          settings: {
            permissions: { deny: ['Read(.env*)'] },
            hooks: { PreToolUse: ['overlay-hook'] },
          },
          ignore: ['.env.local'],
        }),
      );
      await fs.writeFile(path.join(overlayDir, 'rules', '40-local.md'), 'Overlay rule file');
      await fs.writeFile(path.join(overlayDir, 'overlay.md'), 'Overlay markdown');

      const resolved = await resolveProject(tmpHome, 'composed-app');
      expect(resolved.profile).toBe('ts-cli');
      expect(resolved.profileExtends).toEqual(['extra:workflow', 'docs-pack']);

      expect(resolved.ruleSegments.map((s) => `${s.layer}:${s.source}:${s.name}`)).toEqual([
        'profile:personal:ts-cli:10-ts.md',
        'profile:extra:workflow:20-workflow.md',
        'profile:personal:docs-pack:30-docs.md',
        'overlay:personal:overlays/composed-app:40-local.md',
        'overlay:personal:overlays/composed-app:overlay.md',
      ]);

      // Later extends (`extra:workflow`) overrides `ts-cli` for `shared-skill` and `reviewer`
      const sharedSkill = resolved.skills.find((s) => s.name === 'shared-skill');
      expect(sharedSkill?.sourceHub).toBe('extra');
      expect(resolved.skills.map((s) => s.name)).toEqual(['shared-skill', 'overlay-skill']);

      const reviewer = resolved.agents.find((a) => a.name === 'reviewer');
      expect(reviewer?.sourceHub).toBe('extra');
      expect(reviewer?.content).toBe('# Extra Reviewer');
      expect(resolved.agents.map((a) => a.name)).toEqual(['reviewer', 'local-agent']);

      // Overlay MCP overrides earlier layers for `shared-mcp`
      expect(resolved.mcpServers['shared-mcp']?.command).toBe('from-overlay');
      expect(Object.keys(resolved.mcpServers).sort()).toEqual([
        'overlay-only',
        'shared-mcp',
        'ts-only',
        'wf-only',
      ]);

      expect(resolved.settings).toEqual({
        permissions: {
          allow: ['Bash(tsc*)', 'Bash(vitest*)'],
          ask: ['Bash(git push*)'],
          deny: ['Read(.env)', 'Read(.env*)'],
        },
        hooks: {
          PreToolUse: ['overlay-hook'],
          PostToolUse: ['ts-post'],
          Stop: ['wf-stop'],
        },
      });
      expect(resolved.ignore).toEqual(['dist/**', 'coverage/**', '.cache/**', '.env.local']);

      const agentsMd = buildProjectFiles(resolved).find((f) => f.relativePath === 'AGENTS.md');
      expect(agentsMd?.content).toContain('- Profile: `ts-cli` (+ `extra:workflow`, `docs-pack`)');
    });

    it('deduplicates diamond dependencies shared between profile and overlay.extends', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const projPath = path.join(tmpHome, 'workspace', 'diamond-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.mkdir(personalDir, { recursive: true });

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'diamond-app': {
              hub: 'personal',
              profile: 'personal-ts',
              path: projPath,
            },
          },
        }),
      );
      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );

      // Shared diamond base profile
      const baseDir = path.join(personalDir, 'profiles', 'personal-base');
      await fs.mkdir(path.join(baseDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(baseDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'personal-base',
          rules: ['00-base.md'],
          ignore: ['*.log'],
        }),
      );
      await fs.writeFile(
        path.join(baseDir, 'rules', '00-base.md'),
        '# Shared Base\nNever repeat baseline.',
      );

      // Branch 1: personal-ts extends personal-base
      const tsDir = path.join(personalDir, 'profiles', 'personal-ts');
      await fs.mkdir(path.join(tsDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(tsDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'personal-ts',
          extends: ['personal-base'],
          rules: ['10-ts.md'],
        }),
      );
      await fs.writeFile(path.join(tsDir, 'rules', '10-ts.md'), '# TS Standard\nStrict types.');

      // Branch 2: engineering-workflow also extends personal-base
      const wfDir = path.join(personalDir, 'profiles', 'engineering-workflow');
      await fs.mkdir(path.join(wfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(wfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'engineering-workflow',
          extends: ['personal-base'],
          rules: ['20-workflow.md'],
        }),
      );
      await fs.writeFile(
        path.join(wfDir, 'rules', '20-workflow.md'),
        '# Engineering Workflow\nUse TDD.',
      );

      const overlayDir = path.join(personalDir, 'overlays', 'diamond-app');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          version: 1,
          name: 'diamond-app',
          profile: 'personal-ts',
          extends: ['engineering-workflow'],
        }),
      );

      const hubMap = await discoverHubs(paths);
      const chain = await resolveProfileChain(
        paths,
        'personal',
        ['personal-ts', 'engineering-workflow'],
        hubMap,
      );
      expect(chain.map((n) => n.key)).toEqual([
        'personal:personal-base',
        'personal:personal-ts',
        'personal:engineering-workflow',
      ]);

      const resolved = await resolveProject(tmpHome, 'diamond-app');
      expect(resolved.ruleSegments.map((s) => `${s.source}/${s.name}`)).toEqual([
        'personal:personal-base/00-base.md',
        'personal:personal-ts/10-ts.md',
        'personal:engineering-workflow/20-workflow.md',
      ]);

      await syncProject(tmpHome, 'diamond-app');
      const agentsContent = await fs.readFile(path.join(projPath, 'AGENTS.md'), 'utf8');
      expect(agentsContent.match(/## \[profile\] 00-base\.md/g)).toHaveLength(1);
      expect(agentsContent).toContain('- Profile: `personal-ts` (+ `engineering-workflow`)');

      const report = await runDoctor(tmpHome, { project: 'diamond-app' });
      expect(report.summary.errors).toBe(0);
    });

    it('allows an isolated hub project overlay.extends to reuse a non-isolated hub profile', async () => {
      const paths = getHubPaths(tmpHome);
      const workDir = path.join(paths.hubsDir, 'work');
      const personalDir = path.join(paths.hubsDir, 'personal');
      const projPath = path.join(tmpHome, 'workspace', 'work-api');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.mkdir(workDir, { recursive: true });
      await fs.mkdir(personalDir, { recursive: true });

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'work-api': {
              hub: 'work',
              profile: 'work-backend',
              path: projPath,
            },
          },
        }),
      );
      await fs.writeFile(
        path.join(workDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'work', isolated: true }),
      );
      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );

      const workProfDir = path.join(workDir, 'profiles', 'work-backend');
      await fs.mkdir(path.join(workProfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(workProfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'work-backend',
          rules: ['10-work.md'],
        }),
      );
      await fs.writeFile(path.join(workProfDir, 'rules', '10-work.md'), 'Work backend rules');

      const wfProfDir = path.join(personalDir, 'profiles', 'engineering-workflow');
      await fs.mkdir(path.join(wfProfDir, 'rules'), { recursive: true });
      await fs.mkdir(path.join(personalDir, 'skills', 'tdd'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'skills', 'tdd', 'SKILL.md'),
        '---\nname: tdd\ndescription: tdd skill\n---',
      );
      await fs.writeFile(
        path.join(wfProfDir, 'profile.yaml'),
        stringifyYaml({
          version: 1,
          id: 'engineering-workflow',
          rules: ['20-workflow.md'],
          skills: ['tdd'],
        }),
      );
      await fs.writeFile(path.join(wfProfDir, 'rules', '20-workflow.md'), 'Workflow rules');

      const overlayDir = path.join(workDir, 'overlays', 'work-api');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          version: 1,
          name: 'work-api',
          profile: 'work-backend',
          extends: ['personal:engineering-workflow'],
        }),
      );

      const resolved = await resolveProject(tmpHome, 'work-api');
      expect(resolved.hub).toBe('work');
      expect(resolved.profile).toBe('work-backend');
      expect(resolved.profileExtends).toEqual(['personal:engineering-workflow']);
      expect(resolved.ruleSegments.map((s) => `${s.source}/${s.name}`)).toEqual([
        'work:work-backend/10-work.md',
        'personal:engineering-workflow/20-workflow.md',
      ]);
      expect(resolved.skills.map((s) => `${s.sourceHub}:${s.name}`)).toEqual(['personal:tdd']);
    });

    it('rejects isolated: true cross-hub references, system:* references, and cycles in overlay.extends', async () => {
      const paths = getHubPaths(tmpHome);
      const personalDir = path.join(paths.hubsDir, 'personal');
      const workDir = path.join(paths.hubsDir, 'work');
      const projPath = path.join(tmpHome, 'workspace', 'p-app');
      await fs.mkdir(projPath, { recursive: true });
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });
      await fs.mkdir(personalDir, { recursive: true });
      await fs.mkdir(workDir, { recursive: true });

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'p-app': {
              hub: 'personal',
              profile: 'dev',
              path: projPath,
            },
          },
        }),
      );
      await fs.writeFile(
        path.join(personalDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'personal', isolated: false }),
      );
      await fs.writeFile(
        path.join(workDir, 'hub.yaml'),
        stringifyYaml({ version: 1, id: 'work', isolated: true }),
      );

      await fs.mkdir(path.join(personalDir, 'profiles', 'dev'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'profiles', 'dev', 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'dev' }),
      );
      await fs.mkdir(path.join(workDir, 'profiles', 'sec-profile'), { recursive: true });
      await fs.writeFile(
        path.join(workDir, 'profiles', 'sec-profile', 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'sec-profile' }),
      );
      await fs.mkdir(path.join(personalDir, 'profiles', 'bridge'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'profiles', 'bridge', 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'bridge', extends: ['work:sec-profile'] }),
      );
      await fs.mkdir(path.join(personalDir, 'profiles', 'cycle-a'), { recursive: true });
      await fs.mkdir(path.join(personalDir, 'profiles', 'cycle-b'), { recursive: true });
      await fs.writeFile(
        path.join(personalDir, 'profiles', 'cycle-a', 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'cycle-a', extends: ['cycle-b'] }),
      );
      await fs.writeFile(
        path.join(personalDir, 'profiles', 'cycle-b', 'profile.yaml'),
        stringifyYaml({ version: 1, id: 'cycle-b', extends: ['cycle-a'] }),
      );

      const overlayYamlPath = path.join(personalDir, 'overlays', 'p-app', 'overlay.yaml');
      await fs.mkdir(path.dirname(overlayYamlPath), { recursive: true });

      // 1) Direct cross-hub reference to isolated: true hub
      await fs.writeFile(
        overlayYamlPath,
        stringifyYaml({ version: 1, profile: 'dev', extends: ['work:sec-profile'] }),
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );

      // 2) Transitive reference to isolated: true hub via overlay.extends
      await fs.writeFile(
        overlayYamlPath,
        stringifyYaml({ version: 1, profile: 'dev', extends: ['bridge'] }),
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );

      // 3) Reference to system:* in overlay.extends
      await fs.writeFile(
        overlayYamlPath,
        stringifyYaml({ version: 1, profile: 'dev', extends: ['system:default'] }),
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'CONFIG_VALIDATION_ERROR', exitCode: 2 }),
      );

      // 4) Cycle inside profile referenced by overlay.extends
      await fs.writeFile(
        overlayYamlPath,
        stringifyYaml({ version: 1, profile: 'dev', extends: ['cycle-a'] }),
      );
      await expect(resolveProject(tmpHome, 'p-app')).rejects.toThrowError(
        expect.objectContaining({ code: 'CYCLE_DETECTED', exitCode: 2 }),
      );
    });
  });
});

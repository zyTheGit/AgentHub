import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { getHubPaths } from '../../src/core/sot/home.js';
import { initHub } from '../../src/core/sot/hub-init.js';
import { discoverHubs, loadMachineConfig, resolveProfileChain } from '../../src/core/sot/loader.js';
import { addProject } from '../../src/core/sot/project-manager.js';
import { resolveProject, resolveSystem } from '../../src/core/sot/resolver.js';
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

      await initHub({ home: tmpHome });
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
});

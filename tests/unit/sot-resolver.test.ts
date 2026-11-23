import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { getHubPaths } from '../../src/core/sot/home.js';
import { initHub } from '../../src/core/sot/hub-init.js';
import { loadMachineConfig, resolveProfileChain } from '../../src/core/sot/loader.js';
import { addProject } from '../../src/core/sot/project-manager.js';
import { resolveProject, resolveSystem } from '../../src/core/sot/resolver.js';
import { detectProjectStack } from '../../src/core/sot/stack-detector.js';
import { readTextIfExists } from '../../src/infra/fsutil.js';

describe('sot-resolver module', () => {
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

  describe('detectProjectStack', () => {
    it('detects company UI library from profile.yaml detect.package_names config', async () => {
      const paths = getHubPaths(tmpHome);
      const profDir = path.join(paths.companyDir, 'profiles', 'company-ui-lib');
      await fs.mkdir(profDir, { recursive: true });
      await fs.writeFile(
        path.join(profDir, 'profile.yaml'),
        stringifyYaml({
          id: 'company-ui-lib',
          detect: { package_names: ['@acme/ui-kit', 'acme-ui-kit'] },
        }),
      );

      const projDir = path.join(tmpHome, 'ui-lib');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: '@acme/ui-kit', version: '1.0.0' }),
      );

      const detected = await detectProjectStack(projDir, { paths });
      expect(detected.hub).toBe('company');
      expect(detected.profile).toBe('company-ui-lib');
      expect(detected.confidence).toBe('high');
      expect(detected.gitExclude).toBe(true);

      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'acme-ui-kit', version: '1.0.0' }),
      );
      const detectedBase = await detectProjectStack(projDir, { paths });
      expect(detectedBase.profile).toBe('company-ui-lib');
    });

    it('detects company web app from profile.yaml detect.dependencies config', async () => {
      const paths = getHubPaths(tmpHome);
      const profDir = path.join(paths.companyDir, 'profiles', 'company-web-app');
      await fs.mkdir(profDir, { recursive: true });
      await fs.writeFile(
        path.join(profDir, 'profile.yaml'),
        stringifyYaml({
          id: 'company-web-app',
          detect: { dependencies: ['@acme/ui-kit', '@acme/web-sdk'] },
        }),
      );

      const projDir = path.join(tmpHome, 'web-app');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({
          name: 'acme-shop-web',
          dependencies: {
            react: '^19.0.0',
            '@acme/ui-kit': '^0.1.0',
          },
        }),
      );

      const detected = await detectProjectStack(projDir, { paths });
      expect(detected.hub).toBe('company');
      expect(detected.profile).toBe('company-web-app');
      expect(detected.confidence).toBe('high');
      expect(detected.gitExclude).toBe(true);
    });

    it('detects company backend service from profile.yaml detect.file_contains config', async () => {
      const paths = getHubPaths(tmpHome);
      const profDir = path.join(paths.companyDir, 'profiles', 'company-api-service');
      await fs.mkdir(profDir, { recursive: true });
      await fs.writeFile(
        path.join(profDir, 'profile.yaml'),
        stringifyYaml({
          id: 'company-api-service',
          detect: {
            file_contains: [{ file: 'go.mod', contains: 'github.com/acme-corp/' }],
          },
        }),
      );

      const projDir = path.join(tmpHome, 'api-service');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'go.mod'),
        'module github.com/acme-corp/order-api\n\ngo 1.23\n',
      );

      const detected = await detectProjectStack(projDir, { paths });
      expect(detected.hub).toBe('company');
      expect(detected.profile).toBe('company-api-service');
      expect(detected.confidence).toBe('high');
      expect(detected.gitExclude).toBe(true);
    });

    it('detects personal dev for standard TS package.json or pyproject.toml', async () => {
      const tsDir = path.join(tmpHome, 'personal-ts');
      await fs.mkdir(tsDir, { recursive: true });
      await fs.writeFile(
        path.join(tsDir, 'package.json'),
        JSON.stringify({ name: 'my-agent-tool', dependencies: { typescript: '^5.0' } }),
      );

      const detectedTs = await detectProjectStack(tsDir);
      expect(detectedTs.hub).toBe('personal');
      expect(detectedTs.profile).toBe('personal-dev');
      expect(detectedTs.confidence).toBe('medium');
      expect(detectedTs.gitExclude).toBe(false);

      const pyDir = path.join(tmpHome, 'personal-py');
      await fs.mkdir(pyDir, { recursive: true });
      await fs.writeFile(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "tool"\n');

      const detectedPy = await detectProjectStack(pyDir);
      expect(detectedPy.hub).toBe('personal');
      expect(detectedPy.profile).toBe('personal-dev');
      expect(detectedPy.confidence).toBe('medium');
    });

    it('falls back to low confidence personal-dev for unknown empty project', async () => {
      const emptyDir = path.join(tmpHome, 'unknown');
      await fs.mkdir(emptyDir, { recursive: true });

      const detected = await detectProjectStack(emptyDir);
      expect(detected.hub).toBe('personal');
      expect(detected.profile).toBe('personal-dev');
      expect(detected.confidence).toBe('low');
    });
  });

  describe('resolveProfileChain & cycle detection', () => {
    it('detects circular inheritance between profiles and throws CYCLE_DETECTED', async () => {
      const paths = getHubPaths(tmpHome);

      // Profile A extends B, Profile B extends A
      const profADir = path.join(paths.personalDir, 'profiles', 'profA');
      const profBDir = path.join(paths.personalDir, 'profiles', 'profB');
      await fs.mkdir(profADir, { recursive: true });
      await fs.mkdir(profBDir, { recursive: true });

      await fs.writeFile(
        path.join(profADir, 'profile.yaml'),
        stringifyYaml({ id: 'profA', extends: ['profB'] }),
      );
      await fs.writeFile(
        path.join(profBDir, 'profile.yaml'),
        stringifyYaml({ id: 'profB', extends: ['profA'] }),
      );

      await expect(resolveProfileChain(paths, 'personal', 'profA')).rejects.toThrowError(
        expect.objectContaining({ code: 'CYCLE_DETECTED', exitCode: 2 }),
      );
    });

    it('enforces isolation when personal profile references company profile', async () => {
      const paths = getHubPaths(tmpHome);
      const profDir = path.join(paths.personalDir, 'profiles', 'my-prof');
      await fs.mkdir(profDir, { recursive: true });

      await fs.writeFile(
        path.join(profDir, 'profile.yaml'),
        stringifyYaml({ id: 'my-prof', extends: ['company:sec-profile'] }),
      );

      await expect(resolveProfileChain(paths, 'personal', 'my-prof')).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );
    });
  });

  describe('resolveSystem & resolveProject dual-scope deterministic merge', () => {
    it('separates Layer 0 (System) from Layer 1 (Profile + extends) -> Layer 2 (Overlay)', async () => {
      const paths = getHubPaths(tmpHome);
      const projPath = path.join(tmpHome, 'workspace', 'my-web-app');
      await fs.mkdir(projPath, { recursive: true });

      // 1. Machine config
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude', 'codex'],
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

      // 2. Layer 0: Personal Global
      const globalRulesDir = path.join(paths.personalDir, 'global', 'rules');
      await fs.mkdir(globalRulesDir, { recursive: true });
      await fs.writeFile(
        path.join(globalRulesDir, '00-global.md'),
        '# Global Core Guidelines\nAlways write tests.',
      );
      await fs.writeFile(
        path.join(paths.personalDir, 'global', 'mcp.yaml'),
        stringifyYaml({
          servers: {
            'global-mcp': { command: 'npx', args: ['-y', 'global-server'] },
          },
        }),
      );

      // 3. Layer 1: Base profile (extended by web)
      const baseProfDir = path.join(paths.personalDir, 'profiles', 'base');
      await fs.mkdir(path.join(baseProfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(baseProfDir, 'profile.yaml'),
        stringifyYaml({
          id: 'base',
          rules: ['10-base-coding.md'],
          mcp: ['base-mcp'],
        }),
      );
      await fs.writeFile(
        path.join(baseProfDir, 'rules', '10-base-coding.md'),
        '# Base Coding Standard\nUse TypeScript strict mode.',
      );
      await fs.mkdir(path.join(paths.personalDir, 'mcp'), { recursive: true });
      await fs.writeFile(
        path.join(paths.personalDir, 'mcp', 'base-mcp.yaml'),
        stringifyYaml({
          servers: {
            'base-mcp': { command: 'node', args: ['base-tool.js'] },
          },
        }),
      );

      // 4. Layer 1: Web profile
      const webProfDir = path.join(paths.personalDir, 'profiles', 'web');
      await fs.mkdir(path.join(webProfDir, 'rules'), { recursive: true });
      await fs.writeFile(
        path.join(webProfDir, 'profile.yaml'),
        stringifyYaml({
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

      // Skills and Agents for web profile
      const skillDir = path.join(paths.personalDir, 'skills', 'git-workflow');
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: git-workflow\n---');

      const agentsDir = path.join(paths.personalDir, 'agents');
      await fs.mkdir(agentsDir, { recursive: true });
      await fs.writeFile(path.join(agentsDir, 'reviewer.md'), '# Code Reviewer Agent Persona');

      // 5. Layer 2: Project Overlay
      const overlayDir = path.join(paths.personalDir, 'overlays', 'my-web-app');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          name: 'my-web-app',
          hub: 'personal',
          profile: 'web',
          targets: ['claude', 'trae'],
          extra_skills: ['extra-linter'],
          extra_mcp: ['extra-mcp'],
          git_exclude: true,
        }),
      );
      await fs.writeFile(
        path.join(overlayDir, 'overlay.md'),
        '# Project Custom Override\nDisable telemetry.',
      );

      const extraSkillDir = path.join(paths.personalDir, 'skills', 'extra-linter');
      await fs.mkdir(extraSkillDir, { recursive: true });
      await fs.writeFile(path.join(extraSkillDir, 'SKILL.md'), '---\nname: extra-linter\n---');

      await fs.writeFile(
        path.join(paths.personalDir, 'mcp', 'extra-mcp.yaml'),
        stringifyYaml({
          servers: {
            'extra-mcp': { command: 'extra-tool' },
          },
        }),
      );

      // Run resolveSystem (Layer 0) & resolveProject (Layer 1 -> Layer 2, orthogonal to System)
      const system = await resolveSystem(tmpHome);
      expect(system.hub).toBe('personal');
      expect(system.ruleSegments).toHaveLength(1);
      expect(system.ruleSegments[0]).toMatchObject({
        layer: 'global',
        name: '00-global.md',
        source: 'personal:global',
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

      // Project rule segments contain ONLY Layer 1 base -> Layer 1 web -> Layer 2 overlay (no Layer 0 global)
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

      // Check skills
      const skillNames = resolved.skills.map((s) => s.name);
      expect(skillNames).toContain('git-workflow');
      expect(skillNames).toContain('extra-linter');

      // Check agents
      expect(resolved.agents).toHaveLength(1);
      expect(resolved.agents[0]?.name).toBe('reviewer');
      expect(resolved.agents[0]?.content).toBe('# Code Reviewer Agent Persona');

      // Check MCP servers merged from base + extra (global-mcp stays in System Scope)
      expect(Object.keys(resolved.mcpServers).sort()).toEqual(['base-mcp', 'extra-mcp']);
    });

    it('enforces isolation when personal project overlay declares hub: company', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude'],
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

      const overlayDir = path.join(paths.personalDir, 'overlays', 'personal-proj');
      await fs.mkdir(overlayDir, { recursive: true });
      await fs.writeFile(
        path.join(overlayDir, 'overlay.yaml'),
        stringifyYaml({
          name: 'personal-proj',
          hub: 'company', // Illegal for personal project
          profile: 'dev',
        }),
      );

      await expect(resolveProject(tmpHome, 'personal-proj')).rejects.toThrowError(
        expect.objectContaining({ code: 'ISOLATION_VIOLATION' }),
      );
    });

    it('throws PROJECT_NOT_FOUND when project is not in machine.local.yaml', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
      );

      await expect(resolveProject(tmpHome, 'non-existent')).rejects.toThrowError(
        expect.objectContaining({ code: 'PROJECT_NOT_FOUND', exitCode: 2 }),
      );
    });

    it('resolves system scope from independent system directory when available', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(paths.systemDir, { recursive: true });
      await fs.mkdir(path.join(paths.systemDir, 'rules'), { recursive: true });

      await fs.writeFile(
        path.join(paths.systemDir, 'rules', '00-habits.md'),
        '# Core Habits\nLanguage: Chinese',
      );
      await fs.writeFile(
        path.join(paths.systemDir, 'profile.yaml'),
        stringifyYaml({
          id: 'system',
          rules: ['00-habits.md'],
        }),
      );

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { system: paths.systemDir, personal: './personal', company: './company' },
          targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
      );

      const resolved = await resolveSystem(tmpHome);
      expect(resolved.hub).toBe('system');
      expect(resolved.globalDir).toBe(paths.systemDir);
      expect(resolved.ruleSegments).toHaveLength(1);
      expect(resolved.ruleSegments[0]?.name).toBe('00-habits.md');
      expect(resolved.ruleSegments[0]?.source).toBe('system:global');
    });

    it('falls back gracefully to personal/global when system directory does not exist', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.mkdir(path.join(paths.personalDir, 'global', 'rules'), { recursive: true });

      await fs.writeFile(
        path.join(paths.personalDir, 'global', 'rules', '00-habits.md'),
        '# Personal Core Habits',
      );

      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
      );

      const resolved = await resolveSystem(tmpHome);
      expect(resolved.hub).toBe('personal');
      expect(resolved.globalDir).toBe(path.join(paths.personalDir, 'global'));
      expect(resolved.ruleSegments).toHaveLength(1);
      expect(resolved.ruleSegments[0]?.source).toBe('personal:global');
    });

    it('addProject does not write targets to overlay.yaml and honors machine.local.yaml target changes', async () => {
      const projDir = path.join(tmpHome, 'sample-app');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, 'package.json'),
        JSON.stringify({ name: 'sample-app' }),
      );

      await initHub({ home: tmpHome });
      const paths = getHubPaths(tmpHome);

      // 1. addProject 纳管项目
      await addProject(tmpHome, { path: projDir, name: 'sample-app' });

      // 2. 检查生成的 overlay.yaml 绝不包含 targets 属性
      const overlayYamlPath = path.join(
        paths.personalDir,
        'overlays',
        'sample-app',
        'overlay.yaml',
      );
      const overlayContent = await readTextIfExists(overlayYamlPath);
      expect(overlayContent).toBeDefined();
      const parsedOverlay = parseYaml(overlayContent ?? '');
      expect(parsedOverlay.targets).toBeUndefined();

      // 3. 用户在 machine.local.yaml 中调整 targets 仅保留 agy
      const machine = await loadMachineConfig(paths.machineConfigPath);
      const projBinding = machine.projects['sample-app'];
      expect(projBinding).toBeDefined();
      if (projBinding) {
        projBinding.targets = ['agy'];
      }
      await fs.writeFile(paths.machineConfigPath, stringifyYaml(machine), 'utf8');

      // 4. resolveProject 能够直接生效 machine.local.yaml 中的设定
      const resolved = await resolveProject(tmpHome, 'sample-app');
      expect(resolved.targets).toEqual(['agy']);
    });
  });
});

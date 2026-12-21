import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ResolvedProjectConfig } from '../../src/core/sot/resolver.js';
import { filterEnabledServers, mergeJsonMcpFile } from '../../src/core/sync/mcp-formats.js';
import { planProjectProjections } from '../../src/core/sync/projectors.js';
import {
  BUILTIN_TARGET_IDS,
  createTargetRegistry,
  parseRuleFrontmatter,
} from '../../src/core/sync/target-registry.js';
import { CustomTargetsRegistrySchema } from '../../src/schema/index.js';

function parseFrontmatterBlock(content: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---/.exec(content);
  if (!match || match[1] === undefined) {
    return {};
  }
  return parseYaml(match[1]) as Record<string, unknown>;
}

describe('14-target builtin matrix & scoped frontmatter transpilation', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-targets-14-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('registers all 14 builtin targets with expected system and project capabilities', () => {
    expect(BUILTIN_TARGET_IDS).toHaveLength(14);
    const fakeHome = path.join(tmpDir, 'home');
    const registry = createTargetRegistry({ userHomeDir: fakeHome });

    for (const id of BUILTIN_TARGET_IDS) {
      expect(registry.has(id)).toBe(true);
    }

    const cursor = registry.require('cursor');
    expect(cursor.project.readsAgentsMd).toBe(true);
    expect(cursor.project.rules.scopedDir).toBe('.cursor/rules');
    expect(cursor.project.rules.scopedExt).toBe('.mdc');
    expect(cursor.project.skillsDir).toBe('.cursor/skills');
    expect(cursor.project.mcp).toMatchObject({
      sharedPath: '.cursor/mcp.json',
      rootKey: 'mcpServers',
    });

    const copilot = registry.require('copilot');
    expect(copilot.project.readsAgentsMd).toBe(false);
    expect(copilot.project.rules.alwaysOnMode).toBe('single-file');
    expect(copilot.project.rules.singleFile).toBe('.github/copilot-instructions.md');
    expect(copilot.project.rules.scopedDir).toBe('.github/instructions');
    expect(copilot.project.rules.scopedExt).toBe('.instructions.md');
    expect(copilot.project.mcp).toMatchObject({
      sharedPath: '.vscode/mcp.json',
      rootKey: 'servers',
    });

    const windsurf = registry.require('windsurf');
    expect(windsurf.project.readsAgentsMd).toBe(true);
    expect(windsurf.project.rules.scopedDir).toBe('.windsurf/rules');
    expect(windsurf.system.mcp?.filePath).toBe(
      path.join(fakeHome, '.codeium', 'windsurf', 'mcp_config.json'),
    );

    const cline = registry.require('cline');
    expect(cline.project.readsAgentsMd).toBe(false);
    expect(cline.project.rules.singleFile).toBe('.clinerules/00-agenthub.md');
    expect(cline.project.rules.scopedDir).toBe('.clinerules');

    const roo = registry.require('roo');
    expect(roo.project.readsAgentsMd).toBe(true);
    expect(roo.project.rules.scopedDir).toBe('.roo/rules');
    expect(roo.project.mcp).toMatchObject({
      sharedPath: '.roo/mcp.json',
      rootKey: 'mcpServers',
    });

    const gemini = registry.require('gemini');
    expect(gemini.project.readsAgentsMd).toBe(false);
    expect(gemini.project.rules.singleFile).toBe('GEMINI.md');
    expect(gemini.system.rules).toMatchObject({
      strategy: 'managed-block',
      filePath: path.join(fakeHome, '.gemini', 'GEMINI.md'),
    });
    expect(gemini.project.mcp).toMatchObject({
      sharedPath: '.gemini/settings.json',
      rootKey: 'mcpServers',
    });

    const opencode = registry.require('opencode');
    expect(opencode.project.readsAgentsMd).toBe(true);
    expect(opencode.project.mcp).toMatchObject({
      sharedPath: 'opencode.json',
      rootKey: 'mcp',
    });
  });

  it('shares a single AGENTS.md slot across all AGENTS.md-capable targets and transpiles scoped frontmatter', () => {
    const fakeHome = path.join(tmpDir, 'home');
    const projectPath = path.join(tmpDir, 'proj');
    const registry = createTargetRegistry({ userHomeDir: fakeHome });

    const rawScoped = [
      '---',
      'description: TypeScript coding standards',
      'globs:',
      '  - "src/**/*.ts"',
      '  - "tests/**/*.ts"',
      '---',
      '',
      'Always use strict TypeScript types.',
    ].join('\n');
    const parsedScoped = parseRuleFrontmatter(rawScoped);

    const resolved: ResolvedProjectConfig = {
      projectName: 'proj',
      projectPath,
      profile: 'default',
      targets: [...BUILTIN_TARGET_IDS],
      gitExclude: false,
      skillLinkMode: 'junction',
      ruleSegments: [
        {
          layer: 'profile',
          source: 'default',
          name: '00-always.md',
          content: 'Always-on rule body.',
          rawContent: 'Always-on rule body.',
          activation: 'always',
          trigger: { activation: 'always' },
        },
        {
          layer: 'profile',
          source: 'default',
          name: 'ts-rules.md',
          content: parsedScoped.body,
          rawContent: rawScoped,
          activation: parsedScoped.activation,
          trigger: parsedScoped.trigger,
        },
      ],
      skills: [],
      agents: [],
      mcpServers: {},
      deduplicatedSkills: [],
      deduplicatedMcpServers: [],
      inheritedSystem: {
        declaredInExtends: false,
        strippedProfileKeys: [],
        systemRuleNames: [],
        systemSkillNames: [],
        systemMcpNames: [],
      },
    };

    const plan = planProjectProjections(resolved, registry);

    // Single AGENTS.md slot
    const agentsFiles = plan.files.filter((f) => f.relativePath === 'AGENTS.md');
    expect(agentsFiles).toHaveLength(1);
    expect(agentsFiles[0]?.content).toContain('Always-on rule body.');
    expect(agentsFiles[0]?.content).not.toContain('Always use strict TypeScript types.');

    // Non-AGENTS.md single-file targets
    expect(plan.files.some((f) => f.relativePath === '.github/copilot-instructions.md')).toBe(true);
    expect(plan.files.some((f) => f.relativePath === '.clinerules/00-agenthub.md')).toBe(true);
    expect(plan.files.some((f) => f.relativePath === 'GEMINI.md')).toBe(true);
    expect(plan.files.some((f) => f.relativePath === '.trae/rules/project_rules.md')).toBe(true);

    // Cursor .mdc frontmatter
    const cursorRule = plan.files.find((f) => f.relativePath === '.cursor/rules/01-ts-rules.mdc');
    expect(cursorRule).toBeDefined();
    if (!cursorRule) {
      throw new Error('expected cursor rule');
    }
    expect(parseFrontmatterBlock(cursorRule.content)).toEqual({
      description: 'TypeScript coding standards',
      globs: 'src/**/*.ts, tests/**/*.ts',
      alwaysApply: false,
    });

    // Copilot .instructions.md frontmatter
    const copilotRule = plan.files.find(
      (f) => f.relativePath === '.github/instructions/01-ts-rules.instructions.md',
    );
    expect(copilotRule).toBeDefined();
    if (!copilotRule) {
      throw new Error('expected copilot rule');
    }
    expect(parseFrontmatterBlock(copilotRule.content)).toEqual({
      applyTo: 'src/**/*.ts,tests/**/*.ts',
    });

    // Windsurf frontmatter
    const windsurfRule = plan.files.find(
      (f) => f.relativePath === '.windsurf/rules/01-ts-rules.md',
    );
    expect(windsurfRule).toBeDefined();
    if (!windsurfRule) {
      throw new Error('expected windsurf rule');
    }
    expect(parseFrontmatterBlock(windsurfRule.content)).toEqual({
      trigger: 'glob',
      globs: 'src/**/*.ts, tests/**/*.ts',
    });

    // Claude & Cline paths array frontmatter
    const claudeRule = plan.files.find((f) => f.relativePath === '.claude/rules/01-ts-rules.md');
    expect(claudeRule).toBeDefined();
    if (!claudeRule) {
      throw new Error('expected claude rule');
    }
    expect(parseFrontmatterBlock(claudeRule.content)).toEqual({
      paths: ['src/**/*.ts', 'tests/**/*.ts'],
    });

    const clineRule = plan.files.find((f) => f.relativePath === '.clinerules/01-ts-rules.md');
    expect(clineRule).toBeDefined();
    if (!clineRule) {
      throw new Error('expected cline rule');
    }
    expect(parseFrontmatterBlock(clineRule.content)).toEqual({
      paths: ['src/**/*.ts', 'tests/**/*.ts'],
    });
  });

  it('merges MCP servers using target-specific root keys (mcpServers / servers / mcp)', async () => {
    const servers = filterEnabledServers({
      demo: { command: 'npx', args: ['-y', 'demo-mcp'], enabled: true },
    });

    const copilotOut = JSON.parse(
      await mergeJsonMcpFile(path.join(tmpDir, 'vscode-mcp.json'), servers, 'servers'),
    ) as Record<string, unknown>;
    expect(copilotOut.servers).toBeDefined();
    expect(copilotOut.mcpServers).toBeUndefined();

    const opencodeOut = JSON.parse(
      await mergeJsonMcpFile(path.join(tmpDir, 'opencode.json'), servers, 'mcp'),
    ) as Record<string, unknown>;
    expect(opencodeOut.mcp).toBeDefined();
    expect(opencodeOut.mcpServers).toBeUndefined();

    const cursorOut = JSON.parse(
      await mergeJsonMcpFile(path.join(tmpDir, 'cursor-mcp.json'), servers, 'mcpServers'),
    ) as Record<string, unknown>;
    expect(cursorOut.mcpServers).toBeDefined();
  });

  it('validates custom-targets.yaml v1 variant inheritance and rejects legacy v0.x flat fields', () => {
    const fakeHome = path.join(tmpDir, 'home');
    const valid = CustomTargetsRegistrySchema.parse({
      version: 1,
      targets: {
        'my-cursor': {
          extends: 'cursor',
          home_root: '~/.my-cursor',
          description: 'Custom Cursor',
        },
      },
    });
    const registry = createTargetRegistry({
      userHomeDir: fakeHome,
      customTargets: valid.targets,
    });
    const myCursor = registry.require('my-cursor');
    expect(myCursor.extendsFrom).toBe('cursor');
    expect(myCursor.system.homeRoot).toBe(path.join(fakeHome, '.my-cursor'));
    expect(myCursor.project.rules.scopedExt).toBe('.mdc');

    const legacyFlat = CustomTargetsRegistrySchema.safeParse({
      version: 1,
      targets: {
        legacy: {
          rules: { single_file: '.legacyrules' },
          mcp: { path: '.legacy/mcp.json' },
        },
      },
    });
    expect(legacyFlat.success).toBe(false);
    if (!legacyFlat.success) {
      const messages = legacyFlat.error.issues.map((i) => i.message).join(' | ');
      expect(messages).toContain('v1.0');
    }
  });
});

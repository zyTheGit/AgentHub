import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { removeManagedBlock, upsertManagedBlock } from '../../src/core/markers.js';
import { initHub } from '../../src/core/sot/hub-init.js';
import { addProject } from '../../src/core/sot/project-manager.js';
import { cleanProjectProjections } from '../../src/core/sync/cleaner.js';
import { syncProject } from '../../src/core/sync/engine.js';

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

describe('custom-targets & cleanProjectProjections', () => {
  let tmpDir: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-custom-clean-'));
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpDir, 'cfg');
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(tmpDir, 'user-home'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevConfigRoot === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('removeManagedBlock preserves user handwritten content outside markers', () => {
    const original = '# My Hand-Written Header\n\nCustom notes.\n';
    const withManaged = upsertManagedBlock(original, 'Injected rule content');
    const cleaned = removeManagedBlock(withManaged);

    expect(cleaned.removed).toBe(true);
    expect(cleaned.isEmpty).toBe(false);
    expect(cleaned.content).toContain('# My Hand-Written Header');
    expect(cleaned.content).toContain('Custom notes.');
    expect(cleaned.content).not.toContain('BEGIN AGENTHUB');
    expect(cleaned.content).not.toContain('Injected rule content');
  });

  it('removeManagedBlock reports isEmpty=true when file had only managed block', () => {
    const onlyManaged = upsertManagedBlock('', 'Only generated content');
    const cleaned = removeManagedBlock(onlyManaged);

    expect(cleaned.removed).toBe(true);
    expect(cleaned.isEmpty).toBe(true);
    expect(cleaned.content).toBe('');
  });

  it('projects custom target rules, MCP, skills, exclude and cleanly removes them while preserving user notes', async () => {
    const hubHome = path.join(tmpDir, 'hub');
    const projectDir = path.join(tmpDir, 'demo-app');
    await fs.mkdir(path.join(projectDir, '.git', 'info'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo-app' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, 'AGENTS.md'),
      '# User Custom Project Guide\n\nKeep me forever!\n',
      'utf8',
    );

    await initHub({ home: hubHome });

    // Prepare skill & MCP in default hub
    const defaultHubDir = path.join(hubHome, 'hubs', 'default');
    const skillDir = path.join(defaultHubDir, 'skills', 'demo-skill');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n# demo\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(defaultHubDir, 'profiles', 'default', 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        description: 'default dev',
        skills: ['demo-skill'],
        mcp: ['default'],
      }),
      'utf8',
    );
    await fs.mkdir(path.join(defaultHubDir, 'mcp'), { recursive: true });
    await fs.writeFile(
      path.join(defaultHubDir, 'mcp', 'default.yaml'),
      stringifyYaml({
        servers: {
          demoMcp: {
            command: 'npx',
            args: ['-y', 'demo-mcp'],
            enabled: true,
          },
        },
      }),
      'utf8',
    );

    // Declare custom target "cursor" in custom-targets.yaml
    await fs.writeFile(
      path.join(hubHome, 'custom-targets.yaml'),
      stringifyYaml({
        targets: {
          cursor: {
            description: 'Cursor IDE',
            rules: { single_file: '.cursorrules', dir: '.cursor/rules', ext: '.mdc' },
            mcp: { path: '.cursor/mcp.json', format: 'json_mcp_servers' },
            skills_dir: '.cursor/skills',
          },
        },
      }),
      'utf8',
    );

    await addProject(hubHome, { path: projectDir, hub: 'default', profile: 'default' });

    // Enable cursor target & git_exclude in overlay.yaml
    const overlayYamlPath = path.join(defaultHubDir, 'overlays', 'demo-app', 'overlay.yaml');
    await fs.writeFile(
      overlayYamlPath,
      stringifyYaml({
        version: 1,
        name: 'demo-app',
        hub: 'default',
        profile: 'default',
        targets: ['claude', 'cursor'],
        git_exclude: true,
      }),
      'utf8',
    );

    // 1. Sync: verify custom target rules, MCP, skills, and git exclude are ALL created
    await syncProject(hubHome, 'demo-app');
    expect(await pathExists(path.join(projectDir, '.cursorrules'))).toBe(true);
    expect(await pathExists(path.join(projectDir, '.cursor', 'mcp.json'))).toBe(true);
    expect(
      await pathExists(path.join(projectDir, '.cursor', 'skills', 'demo-skill', 'SKILL.md')),
    ).toBe(true);
    const excludeText = await fs.readFile(path.join(projectDir, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeText).toContain('.cursorrules');
    expect(excludeText).toContain('.cursor/mcp.json');
    expect(excludeText).toContain('.cursor/skills/demo-skill');

    // 2. Clean: verify AGENTS.md keeps user notes, pure generated files & dirs are removed
    const cleanRes = await cleanProjectProjections(projectDir, ['claude', 'cursor'], {
      cursor: {
        description: 'Cursor IDE',
        rules: { single_file: '.cursorrules', dir: '.cursor/rules', ext: '.mdc' },
        mcp: { path: '.cursor/mcp.json', format: 'json_mcp_servers', root_key: 'mcpServers' },
        skills_dir: '.cursor/skills',
      },
    });
    expect(cleanRes.cleanedFiles).toContain(path.join(projectDir, 'AGENTS.md'));
    expect(cleanRes.removedFiles).toContain(path.join(projectDir, '.cursorrules'));
    expect(cleanRes.excludeCleaned).toBe(true);

    const remainingAgents = await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(remainingAgents).toContain('# User Custom Project Guide');
    expect(remainingAgents).toContain('Keep me forever!');
    expect(remainingAgents).not.toContain('BEGIN AGENTHUB');
    expect(await pathExists(path.join(projectDir, '.cursorrules'))).toBe(false);
    expect(await pathExists(path.join(projectDir, '.cursor', 'skills'))).toBe(false);
  });
});

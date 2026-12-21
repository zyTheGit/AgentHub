import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCli } from '../../src/cli.js';
import { executeAdopt, scanAdoptCandidates } from '../../src/core/adopt/index.js';
import { runDoctorCi } from '../../src/core/doctor/index.js';
import { extractManagedBlock } from '../../src/core/markers.js';
import { revertSnapshot } from '../../src/core/sync/index.js';

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

describe('ahub adopt (import) onboarding & revert', () => {
  let tmpRoot: string;
  let projectDir: string;
  let origHomeEnv: string | undefined;
  let origConfigRootEnv: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-adopt-'));
    projectDir = path.join(tmpRoot, 'repo');
    await fs.mkdir(projectDir, { recursive: true });
    origHomeEnv = process.env.AGENT_HUB_HOME;
    origConfigRootEnv = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_HOME = path.join(tmpRoot, 'nonexistent-home');
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpRoot, 'nonexistent-config');
  });

  afterEach(async () => {
    if (origHomeEnv === undefined) {
      delete process.env.AGENT_HUB_HOME;
    } else {
      process.env.AGENT_HUB_HOME = origHomeEnv;
    }
    if (origConfigRootEnv === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = origConfigRootEnv;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('migrates .rulesync/ config into .agenthub/ and passes ahub doctor --ci', async () => {
    const rsDir = path.join(projectDir, '.rulesync');
    await fs.mkdir(path.join(rsDir, 'rules'), { recursive: true });
    await fs.writeFile(
      path.join(rsDir, 'rules', '00-overview.md'),
      '---\nactivation: always\n---\n# Overview\nAlways write unit tests.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(rsDir, 'mcp.jsonc'),
      '{\n  // comment\n  "mcpServers": {\n    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }\n  }\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(rsDir, 'permissions.jsonc'),
      '{\n  "allow": ["Bash(npm test*)"],\n  "deny": ["Read(.env*)"]\n}\n',
      'utf8',
    );

    const cli = buildCli();
    await cli.parseAsync(['node', 'ahub', 'adopt', projectDir, '--from', 'rulesync', '-y']);

    expect(await exists(path.join(projectDir, '.agenthub', 'config.yaml'))).toBe(true);
    expect(await exists(path.join(projectDir, '.agenthub', 'rules', '00-overview.md'))).toBe(true);
    expect(await exists(path.join(projectDir, '.agenthub', 'mcp.yaml'))).toBe(true);

    const agentsMd = await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(extractManagedBlock(agentsMd).found).toBe(true);
    expect(agentsMd).toContain('Always write unit tests.');

    const doctorReport = await runDoctorCi(projectDir);
    expect(doctorReport.summary.passed).toBe(true);
  });

  it('migrates .ruler/ config into .agenthub/ and passes ahub doctor --ci', async () => {
    const rulerDir = path.join(projectDir, '.ruler');
    await fs.mkdir(rulerDir, { recursive: true });
    await fs.writeFile(
      path.join(rulerDir, 'ruler.toml'),
      'default_agents = ["claude", "cursor"]\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(rulerDir, 'coding.md'),
      '# Coding Style\nPrefer small pure functions.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(rulerDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['docs.js'] } } }),
      'utf8',
    );

    const cli = buildCli();
    await cli.parseAsync(['node', 'ahub', 'import', projectDir, '--from', 'ruler', '-y']);

    const agentsMd = await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('Prefer small pure functions.');
    expect(await exists(path.join(projectDir, '.mcp.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.cursor', 'mcp.json'))).toBe(true);

    const doctorReport = await runDoctorCi(projectDir);
    expect(doctorReport.summary.passed).toBe(true);
  });

  it('supports partial adoption of handwritten AGENTS.md, preserves unselected sections, private MCP, and reverts cleanly', async () => {
    const origAgents = [
      '# Project Foo',
      '',
      '## Shared Standards',
      '',
      'Use strict TypeScript.',
      '',
      '## Local Project Notes',
      '',
      'Port 4321 is reserved for local dev.',
      '',
    ].join('\n');
    const origMcp = `${JSON.stringify(
      {
        mcpServers: {
          sharedMcp: { command: 'npx', args: ['-y', 'shared'] },
          privateTool: { command: 'node', args: ['private.js'] },
        },
      },
      null,
      2,
    )}\n`;
    const origSettings = `${JSON.stringify(
      {
        env: { CUSTOM_ENV: 'keep-me' },
        model: 'claude-sonnet-4',
        permissions: { allow: ['Read(docs/**)'] },
      },
      null,
      2,
    )}\n`;

    await fs.writeFile(path.join(projectDir, 'AGENTS.md'), origAgents, 'utf8');
    await fs.writeFile(path.join(projectDir, '.mcp.json'), origMcp, 'utf8');
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(projectDir, '.claude', 'settings.json'), origSettings, 'utf8');

    const scan = await scanAdoptCandidates(projectDir, 'agents');
    const sharedRule = scan.rules.find((r) => r.title.includes('Shared Standards'));
    expect(sharedRule).toBeDefined();
    if (!sharedRule) {
      throw new Error('expected Shared Standards rule');
    }

    // Only adopt "Shared Standards" and "sharedMcp"; leave "Local Project Notes" & "privateTool" untouched
    const report = await executeAdopt(projectDir, scan, {
      selectedRuleIds: [sharedRule.id],
      selectedMcpNames: ['sharedMcp'],
      selectedPermissionIds: [],
      targets: ['claude', 'agy'],
    });

    expect(report.adoptedRules).toHaveLength(1);
    expect(report.adoptedMcp).toEqual(['sharedMcp']);
    expect(report.preservedAgentsSections).toBe(1);
    expect(report.txId).toBeDefined();

    const updatedAgents = await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    const block = extractManagedBlock(updatedAgents);
    expect(block.found).toBe(true);
    expect(block.body).toContain('Use strict TypeScript.');
    // Unselected section remains outside the managed block!
    expect(block.before).toContain('## Local Project Notes');
    expect(block.before).toContain('Port 4321 is reserved for local dev.');
    expect(block.before).not.toContain('## Shared Standards');

    // Private MCP & Claude settings env/permissions remain intact
    const updatedMcp = JSON.parse(
      await fs.readFile(path.join(projectDir, '.mcp.json'), 'utf8'),
    ) as {
      mcpServers: Record<string, unknown>;
    };
    expect(updatedMcp.mcpServers.sharedMcp).toBeDefined();
    expect(updatedMcp.mcpServers.privateTool).toBeDefined();

    const updatedSettings = JSON.parse(
      await fs.readFile(path.join(projectDir, '.claude', 'settings.json'), 'utf8'),
    ) as { env: Record<string, string>; permissions: { allow: string[] } };
    expect(updatedSettings.env).toEqual({ CUSTOM_ENV: 'keep-me' });
    expect(updatedSettings.permissions.allow).toEqual(['Read(docs/**)']);

    // Revert restores everything byte-for-byte!
    await revertSnapshot(path.join(projectDir, '.agenthub'));
    expect(await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8')).toBe(origAgents);
    expect(await fs.readFile(path.join(projectDir, '.mcp.json'), 'utf8')).toBe(origMcp);
    expect(await exists(path.join(projectDir, '.agenthub', 'config.yaml'))).toBe(false);
    expect(await exists(path.join(projectDir, 'CLAUDE.md'))).toBe(false);
  });
});

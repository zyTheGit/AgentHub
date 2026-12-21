import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import { EXIT_CODES } from '../../src/core/errors.js';
import { initLegacyHub } from '../../src/core/sot/index.js';
import {
  getManifestPath,
  listSnapshots,
  loadManifest,
  revertSnapshot,
  syncProject,
  syncSystem,
} from '../../src/core/sync/index.js';

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

describe('diff renderer & transactional snapshot/revert', () => {
  let tmpRoot: string;
  let homeDir: string;
  let userHomeDir: string;
  let projectDir: string;
  let origHomeEnv: string | undefined;
  let origConfigRootEnv: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-diff-revert-'));
    homeDir = path.join(tmpRoot, 'hub-home');
    userHomeDir = path.join(tmpRoot, 'user-home');
    projectDir = path.join(tmpRoot, 'my-project');

    await fs.mkdir(userHomeDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    origHomeEnv = process.env.AGENT_HUB_HOME;
    origConfigRootEnv = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_HOME = homeDir;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpRoot, 'config-root');

    await initLegacyHub({ home: homeDir });

    // 配置 machine.yaml：纳管 my-project，启用 claude + cursor + codex
    const machinePath = path.join(homeDir, '.local', 'machine.yaml');
    await fs.writeFile(
      machinePath,
      stringifyYaml({
        version: 1,
        global_targets: ['claude', 'cursor'],
        skill_link_mode: 'copy',
        projects: {
          'my-project': {
            hub: 'default',
            path: projectDir,
            profile: 'default',
            targets: ['claude', 'cursor', 'codex'],
            git_exclude: false,
          },
        },
      }),
      'utf8',
    );

    // 配置 default hub 的规则、条件规则、Skill 与 MCP
    const hubDir = path.join(homeDir, 'hubs', 'default');
    const profileDir = path.join(hubDir, 'profiles', 'default');
    await fs.mkdir(path.join(profileDir, 'rules'), { recursive: true });
    await fs.mkdir(path.join(hubDir, 'skills', 'demo-skill'), { recursive: true });
    await fs.mkdir(path.join(hubDir, 'mcp'), { recursive: true });

    await fs.writeFile(
      path.join(profileDir, 'rules', 'base.md'),
      '---\nactivation: always\n---\n# Base Rule\nAlways use strict types.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(profileDir, 'rules', 'ts-only.md'),
      '---\nactivation: scoped\nglobs:\n  - "**/*.ts"\ndescription: TS rules\n---\nPrefer const.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(hubDir, 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n# Demo Skill\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(hubDir, 'mcp', 'servers.yaml'),
      stringifyYaml({
        version: 1,
        servers: {
          context7: {
            command: 'npx',
            args: ['-y', '@upstash/context7-mcp'],
          },
        },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(profileDir, 'profile.yaml'),
      stringifyYaml({
        version: 1,
        id: 'default',
        rules: ['base', 'ts-only'],
        skills: ['demo-skill'],
        mcp: ['servers'],
      }),
      'utf8',
    );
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

  it('diff computes in-memory unified diffs for managed blocks and JSON merges with zero disk writes', async () => {
    const agentsPath = path.join(projectDir, 'AGENTS.md');
    const mcpJsonPath = path.join(projectDir, '.mcp.json');
    const preAgents = '# Hand-written header\nKeep this untouched.\n';
    const preMcp = `${JSON.stringify({ mcpServers: { userCustom: { command: 'node' } } }, null, 2)}\n`;
    await fs.writeFile(agentsPath, preAgents, 'utf8');
    await fs.writeFile(mcpJsonPath, preMcp, 'utf8');

    const report = await syncProject(homeDir, 'my-project', { diff: true, userHomeDir });

    expect(report.dryRun).toBe(true);
    expect(report.diffs).toBeDefined();
    expect((report.diffs ?? []).length).toBeGreaterThanOrEqual(3);

    const agentsDiff = report.diffs?.find((d) => path.resolve(d.filePath) === path.resolve(agentsPath));
    expect(agentsDiff).toBeDefined();
    expect(agentsDiff?.status).toBe('modified');
    expect(agentsDiff?.unifiedDiff).toContain('---');
    expect(agentsDiff?.unifiedDiff).toContain('+++');
    expect(agentsDiff?.unifiedDiff).toContain('@@');
    expect(agentsDiff?.unifiedDiff).toContain('+<!-- BEGIN AGENTHUB -->');

    const mcpDiff = report.diffs?.find((d) => path.resolve(d.filePath) === path.resolve(mcpJsonPath));
    expect(mcpDiff).toBeDefined();
    expect(mcpDiff?.status).toBe('modified');
    expect(mcpDiff?.unifiedDiff).toContain('+    "context7"');

    const codexDiff = report.diffs?.find(
      (d) => path.resolve(d.filePath) === path.resolve(path.join(projectDir, '.codex', 'config.toml')),
    );
    expect(codexDiff).toBeDefined();
    expect(codexDiff?.status).toBe('added');
    expect(codexDiff?.unifiedDiff).toContain('+# BEGIN AGENTHUB');

    // 验证零写盘：磁盘内容、manifest、snapshots 均未改动
    expect(await fs.readFile(agentsPath, 'utf8')).toBe(preAgents);
    expect(await fs.readFile(mcpJsonPath, 'utf8')).toBe(preMcp);
    expect(await exists(path.join(projectDir, '.codex', 'config.toml'))).toBe(false);
    expect(await exists(getManifestPath(homeDir, 'project', 'my-project'))).toBe(false);
    expect(await listSnapshots(homeDir)).toHaveLength(0);
  });

  it('ahub diff and ahub sync --diff CLI commands execute without writing to disk', async () => {
    const cli = buildCli();
    await cli.parseAsync(['node', 'ahub', '-H', homeDir, 'diff', 'my-project']);
    await cli.parseAsync(['node', 'ahub', '-H', homeDir, 'sync', 'my-project', '--diff']);

    expect(await exists(path.join(projectDir, 'AGENTS.md'))).toBe(false);
    expect(await listSnapshots(homeDir)).toHaveLength(0);
  });

  it('does not create empty snapshots on idempotent no-op sync runs', async () => {
    await syncProject(homeDir, 'my-project', { userHomeDir });
    const afterFirst = await listSnapshots(homeDir);
    expect(afterFirst).toHaveLength(1);

    // 重复同步无变更
    await syncProject(homeDir, 'my-project', { userHomeDir });
    const afterSecond = await listSnapshots(homeDir);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]?.txId).toBe(afterFirst[0]?.txId);
  });

  it('sync -> revert restores pre-existing bytes, removes new files & skill links, and restores manifest', async () => {
    const agentsPath = path.join(projectDir, 'AGENTS.md');
    // 故意使用 CRLF + 手写内容验证字节级精确还原
    const preAgentsBuf = Buffer.from('# My Custom Agents\r\nDo not lose CRLF.\r\n', 'utf8');
    const preAgentsSha = sha256Buf(preAgentsBuf);
    await fs.writeFile(agentsPath, preAgentsBuf);

    await syncProject(homeDir, 'my-project', { userHomeDir });

    expect(await exists(path.join(projectDir, '.mcp.json'))).toBe(true);
    expect(await exists(path.join(projectDir, '.cursor', 'rules', '01-ts-only.mdc'))).toBe(true);
    expect(await exists(path.join(projectDir, '.claude', 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
    expect(await loadManifest(getManifestPath(homeDir, 'project', 'my-project'))).toBeDefined();

    const reverted = await revertSnapshot(homeDir);
    expect(reverted.restoredFiles.length).toBeGreaterThanOrEqual(1);
    expect(reverted.removedFiles.length).toBeGreaterThanOrEqual(1);

    // 字节级还原 AGENTS.md
    const restoredAgentsBuf = await fs.readFile(agentsPath);
    expect(sha256Buf(restoredAgentsBuf)).toBe(preAgentsSha);

    // 新建的文件与 Skill 链接均被移除
    expect(await exists(path.join(projectDir, '.mcp.json'))).toBe(false);
    expect(await exists(path.join(projectDir, '.cursor', 'rules', '01-ts-only.mdc'))).toBe(false);
    expect(await exists(path.join(projectDir, '.claude', 'skills', 'demo-skill'))).toBe(false);
    expect(await exists(getManifestPath(homeDir, 'project', 'my-project'))).toBe(false);
    expect(await listSnapshots(homeDir)).toHaveLength(0);
  });

  it('detach -> revert restores machine.yaml, manifest, projected files, and skill links', async () => {
    await syncProject(homeDir, 'my-project', { userHomeDir });
    const mcpBeforeDetach = await fs.readFile(path.join(projectDir, '.mcp.json'));
    const machineBeforeDetach = await fs.readFile(path.join(homeDir, '.local', 'machine.yaml'));
    const manifestBeforeDetach = await fs.readFile(getManifestPath(homeDir, 'project', 'my-project'));

    const cli = buildCli();
    await cli.parseAsync(['node', 'ahub', '-H', homeDir, 'detach', 'my-project']);

    expect(await exists(path.join(projectDir, '.mcp.json'))).toBe(false);
    expect(await exists(path.join(projectDir, '.claude', 'skills', 'demo-skill'))).toBe(false);
    expect(await exists(getManifestPath(homeDir, 'project', 'my-project'))).toBe(false);

    const snaps = await listSnapshots(homeDir);
    expect(snaps[0]?.operation).toBe('detach');

    await revertSnapshot(homeDir);

    expect(await fs.readFile(path.join(projectDir, '.mcp.json'))).toEqual(mcpBeforeDetach);
    expect(await fs.readFile(path.join(homeDir, '.local', 'machine.yaml'))).toEqual(
      machineBeforeDetach,
    );
    expect(await fs.readFile(getManifestPath(homeDir, 'project', 'my-project'))).toEqual(
      manifestBeforeDetach,
    );
    expect(await exists(path.join(projectDir, '.claude', 'skills', 'demo-skill', 'SKILL.md'))).toBe(
      true,
    );
  });

  it('aborts revert on external edit conflict unless --force is passed', async () => {
    const agentsPath = path.join(projectDir, 'AGENTS.md');
    await fs.writeFile(agentsPath, '# Original\n', 'utf8');

    await syncProject(homeDir, 'my-project', { userHomeDir });

    // 外部手工篡改 AGENTS.md
    await fs.writeFile(agentsPath, '# Externally edited after sync\n', 'utf8');

    await expect(revertSnapshot(homeDir)).rejects.toMatchObject({
      code: 'REVERT_CONFLICT',
      exitCode: EXIT_CODES.CONFLICT,
    });

    // 冲突中止后文件保持原样
    expect(await fs.readFile(agentsPath, 'utf8')).toBe('# Externally edited after sync\n');

    // 使用 force: true 强制恢复
    await revertSnapshot(homeDir, { force: true });
    expect(await fs.readFile(agentsPath, 'utf8')).toBe('# Original\n');
  });

  it('retains a rolling window of the 10 most recent snapshots and prunes older ones', async () => {
    const baseRulePath = path.join(homeDir, 'hubs', 'default', 'profiles', 'default', 'rules', 'base.md');

    for (let i = 1; i <= 12; i += 1) {
      await fs.writeFile(
        baseRulePath,
        `---\nactivation: always\n---\n# Base Rule\nIteration ${i}\n`,
        'utf8',
      );
      await syncProject(homeDir, 'my-project', { userHomeDir });
    }

    const snapshots = await listSnapshots(homeDir);
    expect(snapshots).toHaveLength(10);

    const snapshotsDir = path.join(homeDir, '.local', 'state', 'snapshots');
    const dirEntries = await fs.readdir(snapshotsDir);
    expect(dirEntries).toHaveLength(10);
  });

  it('system sync also records snapshots and supports diff + revert', async () => {
    const systemRulePath = path.join(homeDir, 'rules', 'core', 'sys.md');
    await fs.mkdir(path.dirname(systemRulePath), { recursive: true });
    await fs.writeFile(systemRulePath, '---\nactivation: always\n---\n# System Rule\n', 'utf8');
    await fs.writeFile(
      path.join(homeDir, 'config.yaml'),
      stringifyYaml({ version: 1, rules: ['core/*'] }),
      'utf8',
    );

    const diffReport = await syncSystem(homeDir, { diff: true, userHomeDir });
    expect(diffReport.dryRun).toBe(true);
    expect((diffReport.diffs ?? []).length).toBeGreaterThanOrEqual(1);
    expect(await listSnapshots(homeDir)).toHaveLength(0);

    await syncSystem(homeDir, { userHomeDir });
    const snaps = await listSnapshots(homeDir);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.operation).toBe('sync-system');

    await revertSnapshot(homeDir);
    expect(await listSnapshots(homeDir)).toHaveLength(0);
  });
});

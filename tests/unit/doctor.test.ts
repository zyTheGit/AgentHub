import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { buildCli } from '../../src/cli.js';
import {
  checkRuleDrift,
  checkSkillsJunctions,
  checkSyncedSkillDocs,
  runDoctor,
} from '../../src/core/doctor/index.js';
import { getHubPaths, type HubPaths } from '../../src/core/sot/home.js';
import { addProject, initGlobalHome, loadMachineConfig } from '../../src/core/sot/index.js';
import { syncProject, syncSystem } from '../../src/core/sync/index.js';
import type { ProjectBinding } from '../../src/schema/index.js';

function rawSha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('doctor checks', () => {
  let tmpRoot: string;
  let paths: HubPaths;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-doctor-test-'));
    paths = getHubPaths(tmpRoot);
    await fs.mkdir(path.join(paths.skillsDir, 'acme-ui-docs'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('detects 3-gram duplicate prompt content across layers and outputs in both human and --json doctor reports', async () => {
    const hubHome = path.join(tmpRoot, 'hub-dedup');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    await fs.mkdir(fakeUserHome, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);

    await initGlobalHome({ home: hubHome });
    const dedupPaths = getHubPaths(hubHome);

    const sharedRule =
      '在提交任何代码变更之前必须先运行完整单元测试与类型检查，禁止跳过失败的断言或注释测试。';
    await fs.mkdir(path.join(dedupPaths.rulesDir, 'core'), { recursive: true });
    await fs.writeFile(
      dedupPaths.configPath,
      stringifyYaml({ version: 1, rules: ['core/*'] }),
      'utf8',
    );
    await fs.writeFile(
      path.join(dedupPaths.rulesDir, 'core', '00-core-habits.md'),
      `# 全局核心习惯\n\n- ${sharedRule}\n`,
      'utf8',
    );

    const projDir = path.join(tmpRoot, 'dedup-app');
    await fs.mkdir(projDir, { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'AGENTS.md'),
      `# 手写项目说明\n\n- ${sharedRule}\n`,
      'utf8',
    );

    await addProject(hubHome, { path: projDir, profile: 'default' });
    await syncSystem(hubHome, { userHomeDir: fakeUserHome });
    await syncProject(hubHome, 'dedup-app', { userHomeDir: fakeUserHome });

    const report = await runDoctor(hubHome, { project: 'dedup-app', userHomeDir: fakeUserHome });
    const dupIssue = report.issues.find((i) => i.code === 'DUPLICATE_RULE_CONTENT');
    expect(dupIssue).toBeDefined();
    expect(dupIssue?.level).toBe('warn');
    expect(dupIssue?.project).toBe('dedup-app');
    expect(dupIssue?.message).toContain('疑似重复提示词');

    const jsonLogs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      jsonLogs.push(args.map((a) => String(a)).join(' '));
    });
    const cliJson = buildCli();
    cliJson.exitOverride();
    await cliJson.parseAsync(['node', 'ahub', '-H', hubHome, 'doctor', 'dedup-app', '--json']);
    const parsed = JSON.parse(jsonLogs.join('\n')) as {
      issues: Array<{ code: string; project?: string }>;
    };
    expect(parsed.issues.some((i) => i.code === 'DUPLICATE_RULE_CONTENT')).toBe(true);

    jsonLogs.length = 0;
    const cliHuman = buildCli();
    cliHuman.exitOverride();
    await cliHuman.parseAsync(['node', 'ahub', '-H', hubHome, 'doctor', 'dedup-app']);
    logSpy.mockRestore();
    expect(jsonLogs.some((l) => l.includes('DUPLICATE_RULE_CONTENT'))).toBe(true);
  });

  it('supports check_diff.py total_files and files (raw byte sha256) manifest format', async () => {
    const uiKitDir = path.join(tmpRoot, 'acme-ui-kit');
    const docsDir = path.join(uiKitDir, 'docs', 'components');
    await fs.mkdir(docsDir, { recursive: true });

    const docABuf = Buffer.from('# Doc A\r\ncontent\r\n', 'utf8');
    const docBBuf = Buffer.from('# Doc B\ncontent\n', 'utf8');
    await fs.writeFile(path.join(docsDir, 'a.md'), docABuf);
    await fs.writeFile(path.join(docsDir, 'b.md'), docBBuf);

    const manifestPath = path.join(
      paths.skillsDir,
      'acme-ui-docs',
      '.sync-manifest.json',
    );
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          total_files: 2,
          files: {
            'a.md': rawSha256(docABuf),
            'b.md': rawSha256(docBBuf),
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const projects: Record<string, ProjectBinding> = {
      'acme-ui-kit': {
        path: uiKitDir,
        profile: 'work-ui-lib',
        targets: ['claude'],
        git_exclude: true,
      },
    };

    const cleanIssues = await checkSyncedSkillDocs(paths, projects);
    expect(cleanIssues).toEqual([]);

    // 修改 b.md 内容，应检出内容变更
    await fs.writeFile(path.join(docsDir, 'b.md'), '# Doc B\nupdated content\n', 'utf8');
    const modifiedIssues = await checkSyncedSkillDocs(paths, projects);
    expect(modifiedIssues).toHaveLength(1);
    expect(modifiedIssues[0]?.code).toBe('SKILL_DOCS_CONTENT_DRIFT');

    // 新增 c.md，应检出篇数漂移
    await fs.writeFile(path.join(docsDir, 'c.md'), '# Doc C\n', 'utf8');
    const countDriftIssues = await checkSyncedSkillDocs(paths, projects);
    expect(countDriftIssues).toHaveLength(1);
    expect(countDriftIssues[0]?.code).toBe('SKILL_DOCS_COUNT_DRIFT');
  });

  it('warns on zero-match wildcard/exact asset declarations in flat Global Home config', async () => {
    const hubHome = path.join(tmpRoot, 'hub-unmatched');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    await fs.mkdir(fakeUserHome, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);

    await initGlobalHome({ home: hubHome });
    const hubPaths = getHubPaths(hubHome);
    await fs.mkdir(path.join(hubPaths.rulesDir, 'core'), { recursive: true });
    await fs.writeFile(
      path.join(hubPaths.rulesDir, 'core', '00-core-habits.md'),
      '# Core\n\n- Keep changes minimal.\n',
      'utf8',
    );
    await fs.writeFile(
      hubPaths.configPath,
      stringifyYaml({
        version: 1,
        rules: ['core/*', 'missing/*', 'typo-rule.md'],
        skills: ['no-such-skill', 'builtin:no-builtin-skill'],
        agents: ['ghost-agent.md'],
        mcp: ['ghost-mcp'],
      }),
      'utf8',
    );

    const report = await runDoctor(hubHome, { userHomeDir: fakeUserHome });
    const unmatched = report.issues.filter((i) => i.code === 'ASSET_REF_NO_MATCH');
    expect(unmatched.length).toBeGreaterThan(0);
    expect(unmatched.every((i) => i.level === 'warn')).toBe(true);
    const messages = unmatched.map((i) => i.message).join('\n');
    expect(messages).toContain('missing/*');
    expect(messages).toContain('typo-rule.md');
    expect(messages).toContain('no-such-skill');
    expect(messages).toContain('builtin:no-builtin-skill');
    expect(messages).toContain('ghost-agent.md');
    expect(messages).toContain('ghost-mcp');
    expect(messages).not.toContain('core/*');

    const jsonLogs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      jsonLogs.push(args.map((a) => String(a)).join(' '));
    });
    const cli = buildCli();
    cli.exitOverride();
    await cli.parseAsync(['node', 'ahub', '-H', hubHome, 'doctor', '--json']);
    logSpy.mockRestore();
    const parsed = JSON.parse(jsonLogs.join('\n')) as { issues: Array<{ code: string }> };
    expect(parsed.issues.some((i) => i.code === 'ASSET_REF_NO_MATCH')).toBe(true);
  });

  it('checkRuleDrift detects both SoT SHA-256 drift and manual edits, and checkSkillsJunctions skips system-covered skills', async () => {
    const hubHome = path.join(tmpRoot, 'hub-drift');
    const fakeUserHome = path.join(tmpRoot, 'user-home');
    const projDir = path.join(tmpRoot, 'demo-proj');
    await fs.mkdir(fakeUserHome, { recursive: true });
    await fs.mkdir(projDir, { recursive: true });
    const prevCfg = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(fakeUserHome, '.config', 'agent-hub');
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeUserHome);

    try {
      await initGlobalHome({ home: hubHome });
      const hubPaths = getHubPaths(hubHome);

      const sysSkillDir = path.join(hubPaths.skillsDir, 'sys-skill');
      const projSkillDir = path.join(hubPaths.skillsDir, 'proj-skill');
      await fs.mkdir(sysSkillDir, { recursive: true });
      await fs.mkdir(projSkillDir, { recursive: true });
      await fs.writeFile(
        path.join(sysSkillDir, 'SKILL.md'),
        '---\nname: sys-skill\ndescription: sys\n---\n# Sys\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(projSkillDir, 'SKILL.md'),
        '---\nname: proj-skill\ndescription: proj\n---\n# Proj\n',
        'utf8',
      );

      await fs.writeFile(
        hubPaths.configPath,
        stringifyYaml({ version: 1, rules: ['core/*'], skills: ['sys-skill'] }),
        'utf8',
      );
      const devRulePath = path.join(hubPaths.rulesDir, '10-dev.md');
      await fs.writeFile(devRulePath, '# Dev Rules v1\n', 'utf8');
      await fs.writeFile(
        path.join(hubPaths.profilesDir, 'default.yaml'),
        stringifyYaml({
          version: 1,
          id: 'default',
          rules: ['10-dev.md'],
          skills: ['sys-skill', 'proj-skill'],
        }),
        'utf8',
      );
      await fs.writeFile(
        hubPaths.machineConfigPath,
        stringifyYaml({
          version: 1,
          global_targets: ['agy', 'qoder'],
          skill_link_mode: 'copy',
          projects: {
            'demo-proj': {
              path: projDir,
              profile: 'default',
              targets: ['agy', 'qoder'],
              git_exclude: false,
            },
          },
        }),
        'utf8',
      );

      await syncSystem(hubHome, { userHomeDir: fakeUserHome });
      await syncProject(hubHome, 'demo-proj', { userHomeDir: fakeUserHome });

      const machine = await loadMachineConfig(hubPaths.machineConfigPath);
      expect(await checkRuleDrift(machine.projects, hubHome, fakeUserHome)).toEqual([]);
      // sys-skill is deduplicated into system scope, so checkSkillsJunctions must NOT false-alarm on it
      expect(await checkSkillsJunctions(hubHome, machine.projects, fakeUserHome)).toEqual([]);

      // 1. Modify SoT rule -> detects SHA-256 RULE_DRIFT
      await fs.writeFile(devRulePath, '# Dev Rules v2 (updated in SoT)\n', 'utf8');
      const sotDrift = await checkRuleDrift(machine.projects, hubHome, fakeUserHome);
      expect(sotDrift.some((i) => i.code === 'RULE_DRIFT')).toBe(true);

      // 2. Restore SoT & manually tamper with project AGENTS.md -> detects RULE_DRIFT_MANUAL_EDIT
      await fs.writeFile(devRulePath, '# Dev Rules v1\n', 'utf8');
      const agentsPath = path.join(projDir, 'AGENTS.md');
      const current = await fs.readFile(agentsPath, 'utf8');
      await fs.writeFile(agentsPath, current.replace('# Dev Rules v1', '# Tampered'), 'utf8');
      const manualDrift = await checkRuleDrift(machine.projects, hubHome, fakeUserHome);
      expect(manualDrift.some((i) => i.code === 'RULE_DRIFT_MANUAL_EDIT')).toBe(true);
    } finally {
      homedirSpy.mockRestore();
      if (prevCfg === undefined) {
        delete process.env.AGENT_HUB_CONFIG_ROOT;
      } else {
        process.env.AGENT_HUB_CONFIG_ROOT = prevCfg;
      }
    }
  });
});

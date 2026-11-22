import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  checkPendingCards,
  checkPmsElementUiDocs,
  checkRuleDrift,
  checkSkillsJunctions,
} from '../../src/core/doctor/index.js';
import { getHubPaths, type HubPaths } from '../../src/core/sot/home.js';
import { initHub, loadMachineConfig } from '../../src/core/sot/index.js';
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
    await fs.mkdir(paths.pendingDir, { recursive: true });
    await fs.mkdir(path.join(paths.companyDir, 'skills', 'pms-element-ui'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('detects yaml pending cards in .local/pending/ and returns empty after cleanup', async () => {
    await fs.writeFile(
      path.join(paths.pendingDir, 'learn-001.yaml'),
      'id: learn-001\ntitle: test\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(paths.pendingDir, 'learn-002.yml'),
      'id: learn-002\ntitle: test2\n',
      'utf8',
    );

    const issues = await checkPendingCards(paths);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe('PENDING_CARDS_AWAITING_REVIEW');
    expect(issues[0]?.message).toContain('2 张待审核经验卡');

    await fs.rm(path.join(paths.pendingDir, 'learn-001.yaml'));
    await fs.rm(path.join(paths.pendingDir, 'learn-002.yml'));

    const emptyIssues = await checkPendingCards(paths);
    expect(emptyIssues).toEqual([]);
  });

  it('supports check_diff.py total_files and files (raw byte sha256) manifest format', async () => {
    const baseElementDir = path.join(tmpRoot, 'pms-base-element');
    const docsDir = path.join(baseElementDir, 'examples', 'docs', 'zh-CN');
    await fs.mkdir(docsDir, { recursive: true });

    const docABuf = Buffer.from('# Doc A\r\ncontent\r\n', 'utf8');
    const docBBuf = Buffer.from('# Doc B\ncontent\n', 'utf8');
    await fs.writeFile(path.join(docsDir, 'a.md'), docABuf);
    await fs.writeFile(path.join(docsDir, 'b.md'), docBBuf);

    const manifestPath = path.join(
      paths.companyDir,
      'skills',
      'pms-element-ui',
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
      'pms-base-element': {
        hub: 'company',
        path: baseElementDir,
        profile: 'company-fe-lib',
        targets: ['claude'],
        git_exclude: true,
      },
    };

    const cleanIssues = await checkPmsElementUiDocs(paths, projects);
    expect(cleanIssues).toEqual([]);

    // 修改 b.md 内容，应检出内容变更
    await fs.writeFile(path.join(docsDir, 'b.md'), '# Doc B\nupdated content\n', 'utf8');
    const modifiedIssues = await checkPmsElementUiDocs(paths, projects);
    expect(modifiedIssues).toHaveLength(1);
    expect(modifiedIssues[0]?.code).toBe('PMS_DOCS_CONTENT_DRIFT');

    // 新增 c.md，应检出篇数漂移
    await fs.writeFile(path.join(docsDir, 'c.md'), '# Doc C\n', 'utf8');
    const countDriftIssues = await checkPmsElementUiDocs(paths, projects);
    expect(countDriftIssues).toHaveLength(1);
    expect(countDriftIssues[0]?.code).toBe('PMS_DOCS_COUNT_DRIFT');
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
      await initHub({ home: hubHome });
      const hubPaths = getHubPaths(hubHome);

      const sysSkillDir = path.join(hubPaths.personalDir, 'skills', 'sys-skill');
      const projSkillDir = path.join(hubPaths.personalDir, 'skills', 'proj-skill');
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
        path.join(hubPaths.personalDir, 'global', 'profile.yaml'),
        stringifyYaml({ id: 'global', rules: ['00-core-habits'], skills: ['sys-skill'] }),
        'utf8',
      );
      await fs.writeFile(
        path.join(hubPaths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
        stringifyYaml({
          id: 'personal-dev',
          rules: ['10-dev.md'],
          skills: ['sys-skill', 'proj-skill'],
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(hubPaths.personalDir, 'profiles', 'personal-dev', 'rules', '10-dev.md'),
        '# Dev Rules v1\n',
        'utf8',
      );
      await fs.writeFile(
        hubPaths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: hubHome,
          hubs: { personal: hubPaths.personalDir },
          targets: { global: ['agy', 'qoder'] },
          skill_link_mode: 'copy',
          projects: {
            'demo-proj': {
              hub: 'personal',
              path: projDir,
              profile: 'personal-dev',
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
      await fs.writeFile(
        path.join(hubPaths.personalDir, 'profiles', 'personal-dev', 'rules', '10-dev.md'),
        '# Dev Rules v2 (updated in SoT)\n',
        'utf8',
      );
      const sotDrift = await checkRuleDrift(machine.projects, hubHome, fakeUserHome);
      expect(sotDrift.some((i) => i.code === 'RULE_DRIFT')).toBe(true);

      // 2. Restore SoT & manually tamper with project AGENTS.md -> detects RULE_DRIFT_MANUAL_EDIT
      await fs.writeFile(
        path.join(hubPaths.personalDir, 'profiles', 'personal-dev', 'rules', '10-dev.md'),
        '# Dev Rules v1\n',
        'utf8',
      );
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

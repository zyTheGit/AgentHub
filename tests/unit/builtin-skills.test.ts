import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_HUB_ID,
  getBuiltinRootDir,
  getHubPaths,
  parseScopedRef,
  resolveProfileChain,
  resolveRepoLocalProject,
  resolveSystem,
} from '../../src/core/sot/index.js';
import { cleanLocalProjections, syncLocalProject, syncSystem } from '../../src/core/sync/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('builtin:<name> skills resolution and sync', () => {
  it('resolves builtin root dir with merged agent-hub-workflow skill and references', async () => {
    const root = getBuiltinRootDir();
    const skillMdPath = path.join(root, 'skills', 'agent-hub-workflow', 'SKILL.md');
    const structurePath = path.join(
      root,
      'skills',
      'agent-hub-workflow',
      'references',
      'structure.md',
    );
    const templatesPath = path.join(
      root,
      'skills',
      'agent-hub-workflow',
      'references',
      'templates.md',
    );

    expect(existsSync(skillMdPath)).toBe(true);
    expect(existsSync(structurePath)).toBe(true);
    expect(existsSync(templatesPath)).toBe(true);

    const skillLines = (await readFile(skillMdPath, 'utf8')).split('\n').length;
    const structureLines = (await readFile(structurePath, 'utf8')).split('\n').length;
    const templatesLines = (await readFile(templatesPath, 'utf8')).split('\n').length;
    expect(skillLines).toBeLessThanOrEqual(120);
    expect(structureLines).toBeLessThanOrEqual(200);
    expect(templatesLines).toBeLessThanOrEqual(200);

    expect(parseScopedRef('builtin:agent-hub-workflow', 'system')).toEqual({
      hub: BUILTIN_HUB_ID,
      name: 'agent-hub-workflow',
    });
  });

  it('syncs and cleans builtin skill from system/config.yaml without touching builtin source', async () => {
    const homeDir = await makeTempDir('ahub-builtin-home-');
    const userHome = await makeTempDir('ahub-builtin-user-');

    await mkdir(path.join(homeDir, 'system'), { recursive: true });
    await mkdir(path.join(homeDir, '.local'), { recursive: true });
    await writeFile(
      path.join(homeDir, '.local', 'machine.yaml'),
      ['version: 1', 'global_targets:', '  - claude', 'skill_link_mode: copy', 'projects: {}'].join(
        '\n',
      ),
      'utf8',
    );
    await writeFile(
      path.join(homeDir, 'system', 'config.yaml'),
      ['version: 1', 'skills:', '  - builtin:agent-hub-workflow'].join('\n'),
      'utf8',
    );

    const resolved = await resolveSystem(homeDir);
    expect(resolved.skills).toHaveLength(1);
    expect(resolved.skills[0]?.sourceHub).toBe('builtin');
    expect(resolved.skills[0]?.name).toBe('agent-hub-workflow');

    const report = await syncSystem(homeDir, { userHomeDir: userHome });
    expect(report.skillResults).toHaveLength(1);
    expect(report.skillResults[0]?.action).toBe('copied');

    const installedSkillDir = path.join(userHome, '.claude', 'skills', 'agent-hub-workflow');
    expect(existsSync(path.join(installedSkillDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(installedSkillDir, 'references', 'structure.md'))).toBe(true);

    // 移除 builtin 引用后再次同步，验证旧副本可被精确回收且不破坏源码
    await writeFile(
      path.join(homeDir, 'system', 'config.yaml'),
      ['version: 1', 'skills: []'].join('\n'),
      'utf8',
    );
    await syncSystem(homeDir, { userHomeDir: userHome });
    expect(existsSync(installedSkillDir)).toBe(false);
    expect(
      existsSync(path.join(getBuiltinRootDir(), 'skills', 'agent-hub-workflow', 'SKILL.md')),
    ).toBe(true);
  });

  it('supports builtin skill in repo-local .agenthub/config.yaml and cleans on detach', async () => {
    const projectDir = await makeTempDir('ahub-builtin-repo-');
    await mkdir(path.join(projectDir, '.agenthub'), { recursive: true });
    await writeFile(
      path.join(projectDir, '.agenthub', 'config.yaml'),
      [
        'version: 1',
        'targets:',
        '  - claude',
        'skill_link_mode: copy',
        'skills:',
        '  - builtin:agent-hub-workflow',
      ].join('\n'),
      'utf8',
    );

    const resolved = await resolveRepoLocalProject(projectDir);
    expect(resolved.skills).toHaveLength(1);
    expect(resolved.skills[0]?.sourceHub).toBe('builtin');

    await syncLocalProject(projectDir);
    const syncedSkillDir = path.join(projectDir, '.claude', 'skills', 'agent-hub-workflow');
    expect(existsSync(path.join(syncedSkillDir, 'SKILL.md'))).toBe(true);

    await cleanLocalProjections(projectDir);
    expect(existsSync(syncedSkillDir)).toBe(false);
    expect(
      existsSync(path.join(getBuiltinRootDir(), 'skills', 'agent-hub-workflow', 'SKILL.md')),
    ).toBe(true);
  });

  it('rejects extending builtin namespace in profile inheritance chain', async () => {
    const homeDir = await makeTempDir('ahub-builtin-extends-');
    const paths = getHubPaths(homeDir);
    await expect(
      resolveProfileChain(paths, 'default', 'builtin:agent-hub-workflow', new Map()),
    ).rejects.toThrow(/builtin/);
  });
});

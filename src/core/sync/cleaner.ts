import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import { removeManagedBlock } from '../markers.js';
import { removeGitExclude } from './exclude.js';

export interface CleanReport {
  readonly cleanedFiles: string[];
  readonly removedFiles: string[];
  readonly removedDirs: string[];
  readonly excludeCleaned: boolean;
}

async function safeUnlink(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

async function safeRemoveDir(dirPath: string): Promise<boolean> {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function removeDirIfEmpty(dirPath: string): Promise<void> {
  try {
    const entries = await fs.readdir(dirPath);
    if (entries.length === 0) {
      await fs.rmdir(dirPath);
    }
  } catch {
    // 忽略不存在或非空目录
  }
}

async function cleanManagedFile(
  filePath: string,
  report: { cleanedFiles: string[]; removedFiles: string[] },
): Promise<void> {
  const existing = await readTextIfExists(filePath);
  if (existing === undefined) {
    return;
  }
  const res = removeManagedBlock(existing);
  if (!res.removed) {
    return;
  }
  if (res.isEmpty) {
    if (await safeUnlink(filePath)) {
      report.removedFiles.push(filePath);
    }
  } else {
    await writeTextAtomic(filePath, res.content);
    report.cleanedFiles.push(filePath);
  }
}

/**
 * 安全清理指定项目中的 AgentHub 投影生成物：
 * - 对含托管块的文件（AGENTS.md / CLAUDE.md / project_rules.md / 自定义 single_file）：
 *   若块外有用户手写内容则仅移除托管块；若文件为空则安全删除。
 * - 清理各客户端生成的 rules / skills / agents 子目录（若父目录变空则一并清理）。
 * - 清理 .git/info/exclude 中的 AGENTHUB 托管块。
 */
export async function cleanProjectProjections(
  projectPath: string,
  targets: TargetId[],
  customTargets?: Record<string, CustomTargetDefinition>,
): Promise<CleanReport> {
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const targetSet = new Set<string>(targets);

  const managedFiles = new Set<string>([
    path.join(projectPath, 'AGENTS.md'),
    path.join(projectPath, 'CLAUDE.md'),
    path.join(projectPath, '.trae', 'rules', 'project_rules.md'),
  ]);

  const dirsToRemove = new Set<string>();
  const parentDirsToPrune = new Set<string>();

  if (targetSet.has('claude')) {
    dirsToRemove.add(path.join(projectPath, '.claude', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.claude', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.claude'));
  }
  if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
    dirsToRemove.add(path.join(projectPath, '.agents', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.agents', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.agents'));
  }
  if (targetSet.has('qoder')) {
    dirsToRemove.add(path.join(projectPath, '.qoder', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.qoder', 'agents'));
    dirsToRemove.add(path.join(projectPath, '.qoder', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.qoder'));
  }
  if (targetSet.has('trae')) {
    dirsToRemove.add(path.join(projectPath, '.trae', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.trae', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.trae'));
  }

  if (customTargets) {
    for (const [name, def] of Object.entries(customTargets)) {
      if (!targetSet.has(name)) {
        continue;
      }
      if (def.rules?.single_file) {
        managedFiles.add(path.join(projectPath, def.rules.single_file));
      }
      if (def.rules?.dir) {
        dirsToRemove.add(path.join(projectPath, def.rules.dir));
        parentDirsToPrune.add(path.dirname(path.join(projectPath, def.rules.dir)));
      }
      if (def.skills_dir) {
        dirsToRemove.add(path.join(projectPath, def.skills_dir));
        parentDirsToPrune.add(path.dirname(path.join(projectPath, def.skills_dir)));
      }
    }
  }

  for (const filePath of managedFiles) {
    await cleanManagedFile(filePath, { cleanedFiles, removedFiles });
  }

  for (const dirPath of dirsToRemove) {
    try {
      await fs.access(dirPath);
      if (await safeRemoveDir(dirPath)) {
        removedDirs.push(dirPath);
      }
    } catch {
      // 目录不存在则跳过
    }
  }

  for (const parentDir of parentDirsToPrune) {
    if (path.resolve(parentDir) !== path.resolve(projectPath)) {
      await removeDirIfEmpty(parentDir);
    }
  }

  const excludeRes = await removeGitExclude(projectPath);

  return {
    cleanedFiles,
    removedFiles,
    removedDirs,
    excludeCleaned: excludeRes.updated,
  };
}

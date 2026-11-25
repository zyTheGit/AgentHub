import { type Dirent, promises as fs } from 'node:fs';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { runProcess } from '../../infra/shell.js';
import { MARKER_END, MARKER_START, removeManagedBlock } from '../markers.js';
import { fileExists, safeRemoveDir, safeUnlink } from './clean-helpers.js';
import type { ManifestDiff, StaleJsonKeyDiff, StaleJsonSetDiff } from './manifest.js';
import { removeManagedJsonKeys } from './mcp-matrix.js';
import { removeManagedJsonSetItems } from './settings-merger.js';
import { inspectManagedSkillTarget, removeManagedSkillTarget } from './skill-linker.js';
import type { StaleCleanupItem } from './types.js';

export type CleanupSnapshot =
  | {
      readonly kind: 'file';
      readonly filePath: string;
      readonly existed: boolean;
      readonly previousContent: string | undefined;
    }
  | {
      readonly kind: 'symlink';
      readonly linkPath: string;
      readonly target: string;
    };

export interface ApplyManifestDiffOptions {
  readonly rootDir?: string;
  readonly projectPath?: string;
  readonly hubRoots?: readonly string[];
  readonly dryRun?: boolean;
  readonly snapshots?: CleanupSnapshot[];
  readonly foldedJsonKeys?: readonly StaleJsonKeyDiff[];
  readonly foldedJsonSets?: readonly StaleJsonSetDiff[];
}

/** 校验规则文件首行是否匹配 AgentHub 托管特征 `<!-- Source: `。 */
export async function hasSourceHeaderSignature(filePath: string): Promise<boolean> {
  const content = await readTextIfExists(filePath);
  if (content === undefined) {
    return false;
  }
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  return firstLine.startsWith('<!-- Source: ');
}

/** 检测文件是否处于 Git 索引跟踪中（非 git 仓库返回 false）。 */
export async function isGitTracked(projectPath: string, filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(path.join(projectPath, '.git'));
    if (!st.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const rel = path.relative(projectPath, filePath).replaceAll('\\', '/');
  if (!rel || rel.startsWith('..')) {
    return false;
  }
  const res = await runProcess('git', ['ls-files', '--error-unmatch', '--', rel], {
    cwd: projectPath,
  });
  return res.code === 0;
}

async function snapshotRegularFilesInDir(
  dirPath: string,
  snapshots: CleanupSnapshot[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await snapshotRegularFilesInDir(full, snapshots);
    } else if (entry.isFile()) {
      const content = await readTextIfExists(full);
      snapshots.push({ kind: 'file', filePath: full, existed: true, previousContent: content });
    }
  }
}

/** 自底向上安全移除变空的父目录，不超过 stopDir。 */
export async function pruneEmptyParentsUpTo(
  startDir: string,
  stopDir: string | undefined,
  removedDirs?: string[],
): Promise<void> {
  const stopKey = stopDir ? pathIdentityKey(stopDir).replace(/\/+$/, '') : undefined;
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const curKey = pathIdentityKey(current).replace(/\/+$/, '');
    if (stopKey && curKey === stopKey) {
      break;
    }
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) {
        break;
      }
      await fs.rmdir(current);
      removedDirs?.push(current);
      const parent = path.dirname(current);
      if (pathIdentityKey(parent) === curKey) {
        break;
      }
      current = parent;
    } catch {
      break;
    }
  }
}

/** 回滚事务过程中捕获的文件与软链快照。 */
export async function rollbackCleanupSnapshots(
  snapshots: readonly CleanupSnapshot[],
): Promise<void> {
  for (let i = snapshots.length - 1; i >= 0; i -= 1) {
    const snap = snapshots[i];
    if (!snap) {
      continue;
    }
    try {
      if (snap.kind === 'file') {
        if (snap.existed && snap.previousContent !== undefined) {
          await writeTextAtomic(snap.filePath, snap.previousContent);
        } else if (!snap.existed) {
          await fs.unlink(snap.filePath).catch(() => {});
        }
      } else if (snap.kind === 'symlink') {
        await fs.mkdir(path.dirname(snap.linkPath), { recursive: true });
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        await fs.symlink(snap.target, snap.linkPath, linkType);
      }
    } catch {
      // 回滚阶段尽力恢复每项快照
    }
  }
}

/**
 * 执行（或 dry-run 预览）`prevManifest - nextManifest` 精确差集回收：
 * - 仅删除差集中的独占文件、托管 `agenthub-*` 插件目录、Hub 托管 Skill 链接与共享 JSON 托管键；
 * - 绝不执行无差别的整目录 `rm -rf`，绝不删除宿主共享 JSON 文件自身。
 */
export async function applyManifestDiffCleanup(
  diff: ManifestDiff,
  opts: ApplyManifestDiffOptions = {},
): Promise<StaleCleanupItem[]> {
  const dryRun = opts.dryRun ?? false;
  const items: StaleCleanupItem[] = [];
  const snapshots = opts.snapshots;

  for (const folded of opts.foldedJsonKeys ?? []) {
    items.push({
      kind: 'json-keys',
      path: folded.filePath,
      keys: [...folded.keys],
      reason: `移除共享 JSON 中已下线的托管键 (${folded.rootKey})`,
    });
  }

  for (const foldedSet of opts.foldedJsonSets ?? []) {
    items.push({
      kind: 'json-set',
      path: foldedSet.filePath,
      keys: [...foldedSet.items],
      reason: `移除共享 Settings 中已下线的托管权限条目 (${foldedSet.jsonPath})`,
    });
  }

  for (const pluginDir of diff.stalePluginDirs) {
    const baseName = path.basename(pluginDir);
    if (!baseName.startsWith('agenthub-') || !(await fileExists(pluginDir))) {
      continue;
    }
    if (!dryRun) {
      if (snapshots) {
        await snapshotRegularFilesInDir(pluginDir, snapshots);
      }
      await safeRemoveDir(pluginDir);
      await pruneEmptyParentsUpTo(path.dirname(pluginDir), opts.rootDir);
    }
    items.push({
      kind: 'plugin-dir',
      path: pluginDir,
      reason: '移除不再需要的托管插件目录',
    });
  }

  for (const filePath of diff.staleFiles) {
    if (!(await fileExists(filePath))) {
      continue;
    }
    if (!dryRun) {
      if (snapshots) {
        const prev = await readTextIfExists(filePath);
        snapshots.push({
          kind: 'file',
          filePath,
          existed: prev !== undefined,
          previousContent: prev,
        });
      }
      await safeUnlink(filePath);
      await pruneEmptyParentsUpTo(path.dirname(filePath), opts.rootDir);
    }
    items.push({
      kind: 'file',
      path: filePath,
      reason: '移除已从同步计划下线的托管文件',
    });
  }

  for (const block of diff.staleBlocks) {
    const existing = await readTextIfExists(block.filePath);
    if (existing === undefined) {
      continue;
    }
    const res = removeManagedBlock(
      existing,
      block.startMarker ?? MARKER_START,
      block.endMarker ?? MARKER_END,
    );
    if (!res.removed) {
      continue;
    }
    if (!dryRun) {
      if (snapshots) {
        snapshots.push({
          kind: 'file',
          filePath: block.filePath,
          existed: true,
          previousContent: existing,
        });
      }
      if (res.isEmpty) {
        await safeUnlink(block.filePath);
        await pruneEmptyParentsUpTo(path.dirname(block.filePath), opts.rootDir);
      } else {
        await writeTextAtomic(block.filePath, res.content);
      }
    }
    items.push({
      kind: 'managed-block',
      path: block.filePath,
      reason: res.isEmpty ? '剥离已下线托管块并删除空文件' : '剥离已下线托管块（保留手写内容）',
    });
  }

  for (const skillPath of diff.staleSkillLinks) {
    const inspection = await inspectManagedSkillTarget(skillPath, opts.hubRoots);
    if (!inspection.managed) {
      continue;
    }
    if (!dryRun) {
      if (snapshots && inspection.kind === 'symlink' && inspection.linkTarget) {
        snapshots.push({ kind: 'symlink', linkPath: skillPath, target: inspection.linkTarget });
      }
      await removeManagedSkillTarget(skillPath, { hubRoots: opts.hubRoots, dryRun: false });
      await pruneEmptyParentsUpTo(path.dirname(skillPath), opts.rootDir);
    }
    items.push({
      kind: 'skill-link',
      path: skillPath,
      reason: inspection.reason ?? '移除已下线或上提系统级的托管 Skill',
    });
  }

  for (const jsonDiff of diff.staleJsonKeys) {
    if (!dryRun && snapshots) {
      const prev = await readTextIfExists(jsonDiff.filePath);
      if (prev !== undefined) {
        snapshots.push({
          kind: 'file',
          filePath: jsonDiff.filePath,
          existed: true,
          previousContent: prev,
        });
      }
    }
    const res = await removeManagedJsonKeys(jsonDiff.filePath, jsonDiff.rootKey, jsonDiff.keys, {
      preserveFileWhenEmpty: jsonDiff.preserveFileWhenEmpty,
      projectPath: opts.projectPath,
      dryRun,
    });
    if (res.action !== 'none') {
      if (!dryRun && res.action === 'removed') {
        await pruneEmptyParentsUpTo(path.dirname(jsonDiff.filePath), opts.rootDir);
      }
      items.push({
        kind: 'json-keys',
        path: jsonDiff.filePath,
        keys: res.removedKeys,
        reason:
          res.action === 'removed'
            ? `移除旧托管键并清理空 MCP 文件 (${jsonDiff.rootKey})`
            : `移除旧托管键 (${jsonDiff.rootKey})，保留宿主文件与其他键`,
      });
    }
  }

  for (const setDiff of diff.staleJsonSets) {
    if (!dryRun && snapshots) {
      const prev = await readTextIfExists(setDiff.filePath);
      if (prev !== undefined) {
        snapshots.push({
          kind: 'file',
          filePath: setDiff.filePath,
          existed: true,
          previousContent: prev,
        });
      }
    }
    const res = await removeManagedJsonSetItems(setDiff.filePath, setDiff.jsonPath, setDiff.items, {
      preserveFileWhenEmpty: setDiff.preserveFileWhenEmpty,
      projectPath: opts.projectPath,
      dryRun,
    });
    if (res.action !== 'none') {
      if (!dryRun && res.action === 'removed') {
        await pruneEmptyParentsUpTo(path.dirname(setDiff.filePath), opts.rootDir);
      }
      items.push({
        kind: 'json-set',
        path: setDiff.filePath,
        keys: res.removedItems,
        reason:
          res.action === 'removed'
            ? `移除旧托管权限条目并清理空 Settings 文件 (${setDiff.jsonPath})`
            : `移除旧托管权限条目 (${setDiff.jsonPath})，保留宿主文件与手写权限`,
      });
    }
  }

  return items;
}

import { createHash, randomBytes } from 'node:crypto';
import { type Dirent, promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../../infra/fsutil.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { getHubPaths } from '../sot/home.js';
import type { RevertResult, SnapshotMetadata, SnapshotSummary } from './snapshot.js';

export function getSnapshotsDir(homeDir: string): string {
  return path.join(getHubPaths(homeDir).stateDir, 'snapshots');
}

export function sha256Bytes(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export async function writeBytesAtomic(filePath: string, data: Buffer): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmpPath, data);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EEXIST') {
      try {
        await fs.unlink(filePath);
        await fs.rename(tmpPath, filePath);
        return;
      } catch {
        // 回退抛出原错误
      }
    }
    throw err;
  } finally {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

export async function removeTargetPath(targetPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    st = await fs.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    if (process.platform === 'win32') {
      try {
        await fs.rmdir(targetPath);
        return;
      } catch {
        await fs.unlink(targetPath);
        return;
      }
    }
    await fs.unlink(targetPath);
    return;
  }

  if (st.isDirectory()) {
    await fs.rm(targetPath, { recursive: true, force: true });
    return;
  }

  await fs.unlink(targetPath);
}

export async function inspectCurrentPath(targetPath: string): Promise<{
  exists: boolean;
  isSymlink: boolean;
  isDirectory: boolean;
  symlinkTarget?: string;
  bytes?: Buffer;
  sha256?: string;
}> {
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    st = await fs.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, isSymlink: false, isDirectory: false };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    const symlinkTarget = await fs.readlink(targetPath);
    return { exists: true, isSymlink: true, isDirectory: false, symlinkTarget };
  }
  if (st.isDirectory()) {
    return { exists: true, isSymlink: false, isDirectory: true };
  }
  const bytes = await fs.readFile(targetPath);
  return {
    exists: true,
    isSymlink: false,
    isDirectory: false,
    bytes,
    sha256: sha256Bytes(bytes),
  };
}

export async function readSnapshotMeta(txDir: string): Promise<SnapshotMetadata | undefined> {
  try {
    const raw = await fs.readFile(path.join(txDir, 'meta.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<SnapshotMetadata>;
    if (parsed && parsed.version === 1 && typeof parsed.txId === 'string') {
      return parsed as SnapshotMetadata;
    }
  } catch {
    // 忽略损坏快照
  }
  return undefined;
}

export async function pruneOldSnapshots(snapshotsDir: string, maxKeep: number): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(snapshotsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const metas: Array<{ dir: string; txId: string; timestamp: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(snapshotsDir, entry.name);
    const meta = await readSnapshotMeta(dir);
    if (meta) {
      metas.push({ dir, txId: meta.txId, timestamp: meta.timestamp });
    }
  }
  metas.sort((a, b) => b.txId.localeCompare(a.txId));
  for (const old of metas.slice(maxKeep)) {
    await fs.rm(old.dir, { recursive: true, force: true });
  }
}

/** 列出最近（最多 10 笔）本地事务快照，按时间倒序排列。 */
export async function listSnapshots(homeDir: string): Promise<SnapshotSummary[]> {
  const snapshotsDir = getSnapshotsDir(homeDir);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(snapshotsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const list: SnapshotSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const meta = await readSnapshotMeta(path.join(snapshotsDir, entry.name));
    if (!meta) {
      continue;
    }
    list.push({
      txId: meta.txId,
      timestamp: meta.timestamp,
      operation: meta.operation,
      ...(meta.scope ? { scope: meta.scope } : {}),
      ...(meta.projectName ? { projectName: meta.projectName } : {}),
      fileCount: meta.files.length,
    });
  }
  return list.sort((a, b) => b.txId.localeCompare(a.txId));
}

/** 字节级原子恢复指定（或最近一笔）事务快照；若检测到外部手工修改则中止并报错（--force 可覆盖）。 */
export async function revertSnapshot(
  homeDir: string,
  opts: { readonly txId?: string; readonly force?: boolean } = {},
): Promise<RevertResult> {
  const snapshots = await listSnapshots(homeDir);
  if (snapshots.length === 0) {
    throw new AgentHubError(
      'SNAPSHOT_NOT_FOUND',
      '未找到任何可回滚的本地事务快照',
      EXIT_CODES.ERROR,
    );
  }

  const targetSummary = opts.txId ? snapshots.find((s) => s.txId === opts.txId) : snapshots[0];
  if (!targetSummary) {
    throw new AgentHubError(
      'SNAPSHOT_NOT_FOUND',
      `未找到指定事务快照: ${opts.txId}`,
      EXIT_CODES.ERROR,
    );
  }

  const txDir = path.join(getSnapshotsDir(homeDir), targetSummary.txId);
  const meta = await readSnapshotMeta(txDir);
  if (!meta) {
    throw new AgentHubError(
      'SNAPSHOT_CORRUPT',
      `事务快照元数据缺失或损坏: ${targetSummary.txId}`,
      EXIT_CODES.ERROR,
    );
  }

  if (!opts.force) {
    const conflicts: string[] = [];
    for (const file of meta.files) {
      const cur = await inspectCurrentPath(file.filePath);
      if (file.existsAfter !== cur.exists) {
        conflicts.push(file.filePath);
        continue;
      }
      if (file.existsAfter) {
        if (file.isSymlink !== cur.isSymlink) {
          conflicts.push(file.filePath);
        } else if (!file.isSymlink && !file.isDirectory && file.sha256After !== cur.sha256) {
          conflicts.push(file.filePath);
        }
      }
    }
    if (conflicts.length > 0) {
      throw new AgentHubError(
        'REVERT_CONFLICT',
        `回滚中止：检测到 ${conflicts.length} 个文件在事务后被外部修改（${conflicts.join(', ')}）`,
        EXIT_CODES.CONFLICT,
        { hint: '如确认要覆盖外部修改，请追加 --force 参数重试。', details: conflicts },
      );
    }
  }

  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];
  const restoredManifests: string[] = [];

  for (const file of meta.files) {
    if (!file.existed) {
      await removeTargetPath(file.filePath);
      removedFiles.push(file.filePath);
      continue;
    }

    if (file.isSymlink && file.symlinkTarget) {
      await removeTargetPath(file.filePath);
      await ensureDir(path.dirname(file.filePath));
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.symlink(file.symlinkTarget, file.filePath, linkType);
      restoredFiles.push(file.filePath);
      continue;
    }

    if (file.backupRelPath) {
      const bytes = await fs.readFile(path.join(txDir, file.backupRelPath));
      await writeBytesAtomic(file.filePath, bytes);
      restoredFiles.push(file.filePath);
    }
  }

  for (const manifest of meta.manifests) {
    if (!manifest.existed) {
      await removeTargetPath(manifest.manifestPath);
      continue;
    }
    if (manifest.backupRelPath) {
      const bytes = await fs.readFile(path.join(txDir, manifest.backupRelPath));
      await writeBytesAtomic(manifest.manifestPath, bytes);
      restoredManifests.push(manifest.manifestPath);
    }
  }

  await fs.rm(txDir, { recursive: true, force: true });

  return {
    txId: meta.txId,
    operation: meta.operation,
    restoredFiles,
    removedFiles,
    restoredManifests,
  };
}

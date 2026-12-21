import { randomBytes } from 'node:crypto';
import { type Dirent, promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDir, pathIdentityKey, writeTextAtomic } from '../../infra/fsutil.js';
import { getHubPaths } from '../sot/home.js';
import { getRepoLocalPaths } from '../sot/local-resolver.js';
import { getManifestPath, loadManifest } from './manifest.js';
import {
  getSnapshotsDir,
  inspectCurrentPath,
  listSnapshots,
  pruneOldSnapshots,
  revertSnapshot,
  writeBytesAtomic,
} from './snapshot-revert.js';

export const MAX_SNAPSHOTS = 10;
export { getSnapshotsDir, listSnapshots, revertSnapshot };

export type SnapshotOperation = 'sync' | 'sync-system' | 'sync-project' | 'detach' | 'adopt';

export interface SnapshotFileEntry {
  readonly filePath: string;
  readonly existed: boolean;
  readonly isSymlink: boolean;
  readonly isDirectory?: boolean;
  readonly symlinkTarget?: string;
  readonly backupRelPath?: string;
  readonly sha256Before?: string;
  readonly existsAfter: boolean;
  readonly sha256After?: string;
}

export interface SnapshotManifestBackup {
  readonly manifestPath: string;
  readonly existed: boolean;
  readonly backupRelPath?: string;
}

export interface SnapshotMetadata {
  readonly version: 1;
  readonly txId: string;
  readonly timestamp: string;
  readonly operation: SnapshotOperation;
  readonly scope?: 'global' | 'project' | 'mixed';
  readonly projectName?: string;
  readonly files: SnapshotFileEntry[];
  readonly manifests: SnapshotManifestBackup[];
}

export interface SnapshotSummary {
  readonly txId: string;
  readonly timestamp: string;
  readonly operation: SnapshotOperation;
  readonly scope?: 'global' | 'project' | 'mixed';
  readonly projectName?: string;
  readonly fileCount: number;
}

export interface RevertResult {
  readonly txId: string;
  readonly operation: SnapshotOperation;
  readonly restoredFiles: string[];
  readonly removedFiles: string[];
  readonly restoredManifests: string[];
}

interface CapturedBeforeFile {
  readonly filePath: string;
  readonly existed: boolean;
  readonly isSymlink: boolean;
  readonly isDirectory: boolean;
  readonly symlinkTarget?: string;
  readonly beforeBytes?: Buffer;
  readonly sha256Before?: string;
}

interface CapturedBeforeManifest {
  readonly manifestPath: string;
  readonly existed: boolean;
  readonly beforeBytes?: Buffer;
  readonly sha256Before?: string;
}

let txSequence = 0;

function generateTxId(now: Date): string {
  txSequence = (txSequence + 1) % 10_000;
  const isoCompact = now.toISOString().replace(/[-:.]/g, '');
  const seq = String(txSequence).padStart(4, '0');
  const rand = randomBytes(2).toString('hex');
  return `${isoCompact}-${seq}-${rand}`;
}

/** 事务快照记录器：在变更前采集字节级现场，仅在真实发生写盘变更时落盘。 */
export class SnapshotRecorder {
  private readonly homeDir: string;
  private readonly operation: SnapshotOperation;
  private readonly scope?: 'global' | 'project' | 'mixed';
  private readonly projectName?: string;
  private readonly files = new Map<string, CapturedBeforeFile>();
  private readonly manifests = new Map<string, CapturedBeforeManifest>();

  constructor(
    homeDir: string,
    operation: SnapshotOperation,
    meta: { readonly scope?: 'global' | 'project' | 'mixed'; readonly projectName?: string } = {},
  ) {
    this.homeDir = homeDir;
    this.operation = operation;
    this.scope = meta.scope;
    this.projectName = meta.projectName;
  }

  /** 在变更前采集单个文件或软链状态（同一路径幂等，仅保留首次改前状态）。 */
  async captureBefore(filePath: string): Promise<void> {
    const key = pathIdentityKey(filePath);
    if (this.files.has(key)) {
      return;
    }

    const cur = await inspectCurrentPath(filePath);
    if (!cur.exists) {
      this.files.set(key, {
        filePath,
        existed: false,
        isSymlink: false,
        isDirectory: false,
      });
      return;
    }

    if (cur.isSymlink) {
      this.files.set(key, {
        filePath,
        existed: true,
        isSymlink: true,
        isDirectory: false,
        symlinkTarget: cur.symlinkTarget,
      });
      return;
    }

    if (cur.isDirectory) {
      await this.captureDirectoryChildren(filePath);
      return;
    }

    this.files.set(key, {
      filePath,
      existed: true,
      isSymlink: false,
      isDirectory: false,
      beforeBytes: cur.bytes,
      sha256Before: cur.sha256,
    });
  }

  /** 递归采集目录内所有文件与软链的改前字节状态（用于目录删除/覆盖场景）。 */
  async captureDirectoryChildren(dirPath: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink() || entry.isFile()) {
        await this.captureBefore(full);
      } else if (entry.isDirectory()) {
        await this.captureDirectoryChildren(full);
      }
    }
  }

  /** 在变更前采集 Manifest 状态。 */
  async captureManifestBefore(manifestPath: string): Promise<void> {
    const key = pathIdentityKey(manifestPath);
    if (this.manifests.has(key)) {
      return;
    }
    const cur = await inspectCurrentPath(manifestPath);
    if (!cur.exists || cur.isDirectory || cur.isSymlink) {
      this.manifests.set(key, { manifestPath, existed: false });
      return;
    }
    this.manifests.set(key, {
      manifestPath,
      existed: true,
      beforeBytes: cur.bytes,
      sha256Before: cur.sha256,
    });
  }

  /** 提交快照：若无任何实际文件或 Manifest 变更，则不写盘（零空快照）。 */
  async commitIfChanged(): Promise<string | undefined> {
    const changedFiles: Array<{
      before: CapturedBeforeFile;
      after: Awaited<ReturnType<typeof inspectCurrentPath>>;
    }> = [];
    for (const before of this.files.values()) {
      const after = await inspectCurrentPath(before.filePath);
      const changed =
        before.existed !== after.exists ||
        before.isSymlink !== after.isSymlink ||
        (before.isSymlink && before.symlinkTarget !== after.symlinkTarget) ||
        (!before.isSymlink && before.sha256Before !== after.sha256);
      if (changed) {
        changedFiles.push({ before, after });
      }
    }

    const changedManifests: Array<{
      before: CapturedBeforeManifest;
      after: Awaited<ReturnType<typeof inspectCurrentPath>>;
    }> = [];
    for (const before of this.manifests.values()) {
      const after = await inspectCurrentPath(before.manifestPath);
      const changed =
        before.existed !== after.exists ||
        (before.existed && after.exists && before.sha256Before !== after.sha256);
      if (changed) {
        changedManifests.push({ before, after });
      }
    }

    // 仅当有实际投影文件/软链/配置发生变更时才落盘事务快照（避免 manifest updatedAt 引起空快照）
    if (changedFiles.length === 0) {
      return undefined;
    }

    const now = new Date();
    const txId = generateTxId(now);
    const snapshotsDir = getSnapshotsDir(this.homeDir);
    const txDir = path.join(snapshotsDir, txId);
    await ensureDir(txDir);

    const fileEntries: SnapshotFileEntry[] = [];
    for (let i = 0; i < changedFiles.length; i += 1) {
      const pair = changedFiles[i];
      if (!pair) {
        continue;
      }
      const { before, after } = pair;
      let backupRelPath: string | undefined;
      if (before.existed && !before.isSymlink && before.beforeBytes !== undefined) {
        backupRelPath = `files/${i}.bin`;
        await writeBytesAtomic(path.join(txDir, backupRelPath), before.beforeBytes);
      }
      fileEntries.push({
        filePath: before.filePath,
        existed: before.existed,
        isSymlink: before.existed ? before.isSymlink : after.isSymlink,
        ...(after.isDirectory ? { isDirectory: true } : {}),
        ...(before.symlinkTarget ? { symlinkTarget: before.symlinkTarget } : {}),
        ...(backupRelPath ? { backupRelPath } : {}),
        ...(before.sha256Before ? { sha256Before: before.sha256Before } : {}),
        existsAfter: after.exists,
        ...(after.sha256 ? { sha256After: after.sha256 } : {}),
      });
    }

    const manifestEntries: SnapshotManifestBackup[] = [];
    for (let i = 0; i < changedManifests.length; i += 1) {
      const pair = changedManifests[i];
      if (!pair) {
        continue;
      }
      const { before } = pair;
      let backupRelPath: string | undefined;
      if (before.existed && before.beforeBytes !== undefined) {
        backupRelPath = `manifests/${i}.bin`;
        await writeBytesAtomic(path.join(txDir, backupRelPath), before.beforeBytes);
      }
      manifestEntries.push({
        manifestPath: before.manifestPath,
        existed: before.existed,
        ...(backupRelPath ? { backupRelPath } : {}),
      });
    }

    const meta: SnapshotMetadata = {
      version: 1,
      txId,
      timestamp: now.toISOString(),
      operation: this.operation,
      ...(this.scope ? { scope: this.scope } : {}),
      ...(this.projectName ? { projectName: this.projectName } : {}),
      files: fileEntries,
      manifests: manifestEntries,
    };
    await writeTextAtomic(path.join(txDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    await pruneOldSnapshots(snapshotsDir, MAX_SNAPSHOTS);
    return txId;
  }
}

/** 在 detach 前采集 machine.yaml、Manifest、指纹与所有托管投影文件的改前字节状态。 */
export async function captureProjectDetachBefore(
  recorder: SnapshotRecorder,
  homeDir: string,
  projectName: string,
  projectPath?: string,
): Promise<void> {
  const paths = getHubPaths(homeDir);
  await recorder.captureBefore(paths.machineConfigPath);
  await recorder.captureBefore(path.join(paths.stateDir, 'fingerprints', `${projectName}.json`));

  const manifestPath = getManifestPath(homeDir, 'project', projectName);
  await recorder.captureManifestBefore(manifestPath);
  const manifest = await loadManifest(manifestPath);
  if (manifest) {
    for (const f of manifest.managedFiles) {
      await recorder.captureBefore(f);
    }
    for (const b of manifest.managedBlocks) {
      await recorder.captureBefore(b.filePath);
    }
    for (const j of manifest.managedJsonKeys) {
      await recorder.captureBefore(j.filePath);
    }
    for (const setRec of manifest.managedJsonSets ?? []) {
      await recorder.captureBefore(setRec.filePath);
    }
    for (const dir of manifest.pluginDirs) {
      await recorder.captureDirectoryChildren(dir);
    }
    for (const link of manifest.skillLinks) {
      await recorder.captureBefore(link);
    }
  }
  if (projectPath) {
    await recorder.captureBefore(path.join(projectPath, '.git', 'info', 'exclude'));
  }
}

/** 在单仓 `.agenthub/` detach 前采集 Manifest、指纹与所有托管投影文件的改前字节状态。 */
export async function captureLocalDetachBefore(
  recorder: SnapshotRecorder,
  projectDir: string,
): Promise<void> {
  const localPaths = getRepoLocalPaths(projectDir);
  const manifest = await loadManifest(localPaths.manifestPath);
  await recorder.captureBefore(localPaths.manifestPath);
  await recorder.captureBefore(localPaths.fingerprintsPath);

  if (!manifest) {
    await recorder.captureBefore(path.join(localPaths.projectDir, 'AGENTS.md'));
    return;
  }

  const resolveLocalPath = (filePath: string, relativePath?: string): string =>
    relativePath ? path.resolve(localPaths.projectDir, relativePath) : filePath;

  for (const filePath of manifest.managedFiles) {
    await recorder.captureBefore(resolveLocalPath(filePath));
  }
  for (const block of manifest.managedBlocks) {
    await recorder.captureBefore(resolveLocalPath(block.filePath, block.relativePath));
  }
  for (const jsonRec of manifest.managedJsonKeys) {
    await recorder.captureBefore(resolveLocalPath(jsonRec.filePath, jsonRec.relativePath));
  }
  for (const setRec of manifest.managedJsonSets ?? []) {
    await recorder.captureBefore(resolveLocalPath(setRec.filePath, setRec.relativePath));
  }
  for (const pluginDir of manifest.pluginDirs) {
    await recorder.captureDirectoryChildren(pluginDir);
  }
  for (const link of manifest.skillLinks) {
    await recorder.captureBefore(link);
  }
}

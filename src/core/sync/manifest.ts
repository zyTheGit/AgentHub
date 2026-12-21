import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { getHubPaths } from '../sot/home.js';
import type { ProjectedFile } from './types.js';

export interface ManagedJsonRecord {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly rootKey: string;
  readonly keys: string[];
  readonly preserveFileWhenEmpty?: boolean;
}

export interface ManagedJsonSetRecord {
  readonly filePath: string;
  readonly relativePath?: string;
  /** 点分 JSON 路径，如 "permissions.allow" | "permissions.ask" | "permissions.deny" */
  readonly jsonPath: string;
  /** 本次由 AgentHub 注入的托管元素集合 */
  readonly items: string[];
  readonly preserveFileWhenEmpty?: boolean;
}

export interface ManagedBlockRecord {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly startMarker?: string;
  readonly endMarker?: string;
  readonly hash?: string;
}

/** 持久化在 `.local/state/manifests/` 下的精确托管清单。 */
export interface ManagedManifest {
  readonly version: 1;
  readonly scope: 'global' | 'project';
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly updatedAt: string;
  /** 本次同步写入的独占普通文件（不含托管插件目录内文件与共享 JSON） */
  readonly managedFiles: string[];
  /** 本次同步维护的 managed-block 文件（移除时仅剥离托管块，空才删） */
  readonly managedBlocks: ManagedBlockRecord[];
  /** 本次同步维护的独占插件目录（agenthub-*） */
  readonly pluginDirs: string[];
  /** 本次同步维护的 Skill Junction/副本目录绝对路径 */
  readonly skillLinks: string[];
  /** 本次同步在共享 JSON 中写入的托管键 */
  readonly managedJsonKeys: ManagedJsonRecord[];
  /** 本次同步在共享 JSON 数组路径中注入的托管元素集合（如 permissions.allow） */
  readonly managedJsonSets?: ManagedJsonSetRecord[];
}

export interface StaleJsonKeyDiff {
  readonly filePath: string;
  readonly rootKey: string;
  readonly keys: string[];
  readonly preserveFileWhenEmpty: boolean;
}

export interface StaleJsonSetDiff {
  readonly filePath: string;
  readonly jsonPath: string;
  readonly items: string[];
  readonly preserveFileWhenEmpty: boolean;
}

export interface ManifestDiff {
  readonly staleFiles: string[];
  readonly staleBlocks: ManagedBlockRecord[];
  readonly stalePluginDirs: string[];
  readonly staleSkillLinks: string[];
  readonly staleJsonKeys: StaleJsonKeyDiff[];
  readonly staleJsonSets: StaleJsonSetDiff[];
}

export interface BuildManifestInput {
  readonly scope: 'global' | 'project';
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly projectedFiles: readonly ProjectedFile[];
  readonly blockHashes: ReadonlyMap<string, string>;
  readonly skillLinks: readonly string[];
}

/** 返回系统级（`__global__.json`）或项目级（`<project>.json`）Manifest 路径。 */
export function getManifestPath(
  homeDir: string,
  scope: 'global' | 'project',
  projectName?: string,
): string {
  const paths = getHubPaths(homeDir);
  const fileName = scope === 'global' ? '__global__.json' : `${projectName ?? 'unknown'}.json`;
  return path.join(paths.stateDir, 'manifests', fileName);
}

/** 读取既有 Manifest；缺失或损坏时返回 undefined。 */
export async function loadManifest(manifestPath: string): Promise<ManagedManifest | undefined> {
  const raw = await readTextIfExists(manifestPath);
  if (!raw || raw.trim() === '') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ManagedManifest>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === 1 &&
      (parsed.scope === 'global' || parsed.scope === 'project')
    ) {
      return {
        version: 1,
        scope: parsed.scope,
        ...(parsed.projectName ? { projectName: parsed.projectName } : {}),
        ...(parsed.projectPath ? { projectPath: parsed.projectPath } : {}),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
        managedFiles: Array.isArray(parsed.managedFiles) ? parsed.managedFiles : [],
        managedBlocks: Array.isArray(parsed.managedBlocks) ? parsed.managedBlocks : [],
        pluginDirs: Array.isArray(parsed.pluginDirs) ? parsed.pluginDirs : [],
        skillLinks: Array.isArray(parsed.skillLinks) ? parsed.skillLinks : [],
        managedJsonKeys: Array.isArray(parsed.managedJsonKeys) ? parsed.managedJsonKeys : [],
        managedJsonSets: Array.isArray(parsed.managedJsonSets) ? parsed.managedJsonSets : [],
      };
    }
  } catch {
    // Manifest 损坏时视为无历史清单
  }
  return undefined;
}

/** 原子化保存 Manifest 到 `.local/state/manifests/`。 */
export async function saveManifest(manifestPath: string, manifest: ManagedManifest): Promise<void> {
  await writeTextAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function dedupePaths(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = pathIdentityKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function isInsideAnyDir(filePath: string, dirs: readonly string[]): boolean {
  const fileKey = pathIdentityKey(filePath);
  for (const dir of dirs) {
    const dirKey = pathIdentityKey(dir).replace(/\/+$/, '');
    if (fileKey === dirKey || fileKey.startsWith(`${dirKey}/`)) {
      return true;
    }
  }
  return false;
}

/** 根据本次同步计划构造下一份精确托管清单。 */
export function buildManifestFromProjection(input: BuildManifestInput): ManagedManifest {
  const pluginDirList: string[] = [];
  for (const file of input.projectedFiles) {
    if (file.pluginDir) {
      pluginDirList.push(file.pluginDir);
    }
  }
  const pluginDirs = dedupePaths(pluginDirList);

  const managedFileList: string[] = [];
  const blockMap = new Map<string, ManagedBlockRecord>();
  const jsonKeyMap = new Map<string, ManagedJsonRecord>();
  const jsonSetMap = new Map<string, ManagedJsonSetRecord>();

  for (const file of input.projectedFiles) {
    const key = pathIdentityKey(file.filePath);
    const jsonKeyMetas = [
      ...(file.managedJson ? [file.managedJson] : []),
      ...(file.managedJsonList ?? []),
    ];
    for (const meta of jsonKeyMetas) {
      const composite = `${key}::${meta.rootKey}`;
      const existing = jsonKeyMap.get(composite);
      const mergedKeys = Array.from(new Set([...(existing?.keys ?? []), ...meta.keys])).sort(
        (a, b) => a.localeCompare(b),
      );
      jsonKeyMap.set(composite, {
        filePath: file.filePath,
        ...(file.relativePath ? { relativePath: file.relativePath } : {}),
        rootKey: meta.rootKey,
        keys: mergedKeys,
        preserveFileWhenEmpty:
          Boolean(existing?.preserveFileWhenEmpty) || Boolean(meta.preserveFileWhenEmpty),
      });
    }

    for (const setMeta of file.managedJsonSets ?? []) {
      const composite = `${key}::${setMeta.jsonPath}`;
      const existing = jsonSetMap.get(composite);
      const mergedItems = Array.from(new Set([...(existing?.items ?? []), ...setMeta.items])).sort(
        (a, b) => a.localeCompare(b),
      );
      jsonSetMap.set(composite, {
        filePath: file.filePath,
        ...(file.relativePath ? { relativePath: file.relativePath } : {}),
        jsonPath: setMeta.jsonPath,
        items: mergedItems,
        preserveFileWhenEmpty:
          Boolean(existing?.preserveFileWhenEmpty) || Boolean(setMeta.preserveFileWhenEmpty),
      });
    }

    if (jsonKeyMetas.length > 0 || (file.managedJsonSets?.length ?? 0) > 0) {
      continue;
    }

    if (file.strategy === 'managed-block' || (file.startMarker && file.endMarker)) {
      const hash = input.blockHashes.get(key);
      blockMap.set(key, {
        filePath: file.filePath,
        ...(file.relativePath ? { relativePath: file.relativePath } : {}),
        ...(file.startMarker ? { startMarker: file.startMarker } : {}),
        ...(file.endMarker ? { endMarker: file.endMarker } : {}),
        ...(hash ? { hash } : {}),
      });
      continue;
    }

    if (!isInsideAnyDir(file.filePath, pluginDirs)) {
      managedFileList.push(file.filePath);
    }
  }

  return {
    version: 1,
    scope: input.scope,
    ...(input.projectName ? { projectName: input.projectName } : {}),
    ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    updatedAt: new Date().toISOString(),
    managedFiles: dedupePaths(managedFileList),
    managedBlocks: Array.from(blockMap.values()).sort((a, b) =>
      a.filePath.localeCompare(b.filePath),
    ),
    pluginDirs,
    skillLinks: dedupePaths(input.skillLinks),
    managedJsonKeys: Array.from(jsonKeyMap.values()).sort(
      (a, b) => a.filePath.localeCompare(b.filePath) || a.rootKey.localeCompare(b.rootKey),
    ),
    managedJsonSets: Array.from(jsonSetMap.values()).sort(
      (a, b) => a.filePath.localeCompare(b.filePath) || a.jsonPath.localeCompare(b.jsonPath),
    ),
  };
}

/** 计算 `prevManifest - nextManifest` 精确待回收差集。 */
export function diffManifest(
  prev: ManagedManifest | undefined,
  next: ManagedManifest,
): ManifestDiff {
  if (!prev) {
    return {
      staleFiles: [],
      staleBlocks: [],
      stalePluginDirs: [],
      staleSkillLinks: [],
      staleJsonKeys: [],
      staleJsonSets: [],
    };
  }

  const nextPluginSet = new Set(next.pluginDirs.map((p) => pathIdentityKey(p)));
  const stalePluginDirs = prev.pluginDirs.filter((p) => !nextPluginSet.has(pathIdentityKey(p)));

  const nextFileSet = new Set(next.managedFiles.map((p) => pathIdentityKey(p)));
  const staleFiles = prev.managedFiles.filter(
    (p) => !nextFileSet.has(pathIdentityKey(p)) && !isInsideAnyDir(p, stalePluginDirs),
  );

  const nextBlockSet = new Set(next.managedBlocks.map((b) => pathIdentityKey(b.filePath)));
  const staleBlocks = prev.managedBlocks.filter(
    (b) => !nextBlockSet.has(pathIdentityKey(b.filePath)),
  );

  const nextSkillSet = new Set(next.skillLinks.map((p) => pathIdentityKey(p)));
  const staleSkillLinks = prev.skillLinks.filter((p) => !nextSkillSet.has(pathIdentityKey(p)));

  const nextJsonKeyLookup = new Map<string, Set<string>>();
  for (const rec of next.managedJsonKeys) {
    const composite = `${pathIdentityKey(rec.filePath)}::${rec.rootKey}`;
    nextJsonKeyLookup.set(composite, new Set(rec.keys));
  }

  const staleJsonKeys: StaleJsonKeyDiff[] = [];
  for (const prevRec of prev.managedJsonKeys) {
    const composite = `${pathIdentityKey(prevRec.filePath)}::${prevRec.rootKey}`;
    const nextKeys = nextJsonKeyLookup.get(composite);
    const removed = prevRec.keys.filter((k) => !nextKeys?.has(k));
    if (removed.length > 0) {
      staleJsonKeys.push({
        filePath: prevRec.filePath,
        rootKey: prevRec.rootKey,
        keys: removed,
        preserveFileWhenEmpty: Boolean(prevRec.preserveFileWhenEmpty),
      });
    }
  }

  const nextJsonSetLookup = new Map<string, Set<string>>();
  for (const rec of next.managedJsonSets ?? []) {
    const composite = `${pathIdentityKey(rec.filePath)}::${rec.jsonPath}`;
    nextJsonSetLookup.set(composite, new Set(rec.items));
  }

  const staleJsonSets: StaleJsonSetDiff[] = [];
  for (const prevRec of prev.managedJsonSets ?? []) {
    const composite = `${pathIdentityKey(prevRec.filePath)}::${prevRec.jsonPath}`;
    const nextItems = nextJsonSetLookup.get(composite);
    const removed = prevRec.items.filter((item) => !nextItems?.has(item));
    if (removed.length > 0) {
      staleJsonSets.push({
        filePath: prevRec.filePath,
        jsonPath: prevRec.jsonPath,
        items: removed,
        preserveFileWhenEmpty: Boolean(prevRec.preserveFileWhenEmpty),
      });
    }
  }

  return {
    staleFiles,
    staleBlocks,
    stalePluginDirs,
    staleSkillLinks,
    staleJsonKeys,
    staleJsonSets,
  };
}

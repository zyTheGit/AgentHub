import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type { BundleSettings, SettingsPermissions, TargetId } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import type { ResolvedProjectConfig } from '../sot/resolver.js';
import { isPlainObject } from './clean-helpers.js';
import type { ManagedManifest, ManifestDiff, StaleJsonSetDiff } from './manifest.js';
import { isFileTrackedByGit } from './mcp-formats.js';
import type { ManagedJsonKeyMeta, ManagedJsonSetMeta, ProjectedFile } from './types.js';

export const IGNORE_BLOCK_START = '# BEGIN AGENTHUB';
export const IGNORE_BLOCK_END = '# END AGENTHUB';
export const PERMISSION_CATEGORIES = ['allow', 'ask', 'deny'] as const;

export interface SettingsTargetDescriptor {
  readonly target: TargetId;
  readonly relativePath: string;
  readonly filePath: string;
}

export interface IgnoreTargetDescriptor {
  readonly target: TargetId | 'shared';
  readonly relativePath: string;
  readonly filePath: string;
}

export interface MergeJsonSettingsInput {
  readonly existingContent: string | undefined;
  readonly permissions?: SettingsPermissions;
  readonly hooks?: Record<string, unknown>;
  readonly staleSets?: ReadonlyMap<string, readonly string[]>;
  readonly staleHookKeys?: readonly string[];
  readonly filePathForError?: string;
}

export interface RemoveManagedJsonSetOptions {
  readonly preserveFileWhenEmpty?: boolean;
  readonly projectPath?: string;
  readonly dryRun?: boolean;
}

export interface RemoveManagedJsonSetResult {
  readonly action: 'none' | 'updated' | 'removed';
  readonly removedItems: string[];
}

/** 根据项目启用的目标客户端解析 Settings 投影目标文件。 */
export function resolveSettingsTargetFiles(
  resolved: Pick<ResolvedProjectConfig, 'targets' | 'projectPath' | 'gitExclude'>,
): SettingsTargetDescriptor[] {
  const out: SettingsTargetDescriptor[] = [];
  if (resolved.targets.includes('claude')) {
    const relativePath = resolved.gitExclude
      ? '.claude/settings.local.json'
      : '.claude/settings.json';
    out.push({
      target: 'claude',
      relativePath,
      filePath: path.resolve(resolved.projectPath, relativePath),
    });
  }
  if (resolved.targets.includes('gemini')) {
    const relativePath = '.gemini/settings.json';
    out.push({
      target: 'gemini',
      relativePath,
      filePath: path.resolve(resolved.projectPath, relativePath),
    });
  }
  return out;
}

/** 根据项目启用的目标客户端解析 Ignore 投影目标文件。 */
export function resolveIgnoreTargetFiles(
  resolved: Pick<ResolvedProjectConfig, 'targets' | 'projectPath'>,
): IgnoreTargetDescriptor[] {
  const out: IgnoreTargetDescriptor[] = [];
  if (resolved.targets.includes('claude')) {
    out.push({
      target: 'claude',
      relativePath: '.claudeignore',
      filePath: path.resolve(resolved.projectPath, '.claudeignore'),
    });
  }
  if (resolved.targets.includes('cursor')) {
    out.push({
      target: 'cursor',
      relativePath: '.cursorignore',
      filePath: path.resolve(resolved.projectPath, '.cursorignore'),
    });
  }
  if (resolved.targets.some((t) => t !== 'claude' && t !== 'cursor')) {
    out.push({
      target: 'shared',
      relativePath: '.aiignore',
      filePath: path.resolve(resolved.projectPath, '.aiignore'),
    });
  }
  return out;
}

function parseJsonObjectStrict(
  raw: string | undefined,
  fileLabel: string,
): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AgentHubError(
      'SETTINGS_PARSE_ERROR',
      `无法解析 Settings JSON 文件 (${fileLabel}): ${msg}`,
      EXIT_CODES.ERROR,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new AgentHubError(
      'SETTINGS_PARSE_ERROR',
      `Settings JSON 文件根节点必须为对象 (${fileLabel})`,
      EXIT_CODES.ERROR,
    );
  }
  return { ...parsed };
}

/**
 * 手术刀式合并客户端 Settings JSON（`permissions.allow/ask/deny` 集合级 + `hooks` 键级）：
 * - 100% 保留未纳管顶层字段（如 `env`、`model`、`statusLine`）；
 * - 100% 保留用户手写权限条目；仅剔除 `staleSets` 中记录的旧托管条目并追加新托管条目。
 */
export function mergeJsonSettingsFile(input: MergeJsonSettingsInput): string {
  const root = parseJsonObjectStrict(
    input.existingContent,
    input.filePathForError ?? 'settings.json',
  );
  const hasPermChanges =
    Boolean(input.permissions) || Boolean(input.staleSets && input.staleSets.size > 0);

  if (hasPermChanges) {
    const existingPerms = isPlainObject(root.permissions) ? { ...root.permissions } : {};
    for (const cat of PERMISSION_CATEGORIES) {
      const jsonPath = `permissions.${cat}`;
      const staleSet = new Set(input.staleSets?.get(jsonPath) ?? []);
      const desiredItems = input.permissions?.[cat] ?? [];
      const currentArr = Array.isArray(existingPerms[cat]) ? existingPerms[cat] : undefined;

      if (!currentArr && desiredItems.length === 0) {
        continue;
      }

      const nextArr: unknown[] = [];
      const seenStrings = new Set<string>();
      for (const entry of currentArr ?? []) {
        if (typeof entry === 'string') {
          if (staleSet.has(entry) || seenStrings.has(entry)) {
            continue;
          }
          seenStrings.add(entry);
        }
        nextArr.push(entry);
      }

      for (const item of desiredItems) {
        if (!seenStrings.has(item)) {
          seenStrings.add(item);
          nextArr.push(item);
        }
      }

      if (nextArr.length === 0) {
        delete existingPerms[cat];
      } else {
        existingPerms[cat] = nextArr;
      }
    }

    if (Object.keys(existingPerms).length === 0) {
      delete root.permissions;
    } else {
      root.permissions = existingPerms;
    }
  }

  const hookEntries = input.hooks ? Object.entries(input.hooks) : [];
  const staleHookKeys = input.staleHookKeys ?? [];
  if (hookEntries.length > 0 || staleHookKeys.length > 0) {
    const nextHooks = isPlainObject(root.hooks) ? { ...root.hooks } : {};
    for (const staleKey of staleHookKeys) {
      delete nextHooks[staleKey];
    }
    for (const [key, value] of hookEntries) {
      nextHooks[key] = value;
    }
    if (Object.keys(nextHooks).length === 0) {
      delete root.hooks;
    } else {
      root.hooks = nextHooks;
    }
  }

  return `${JSON.stringify(root, null, 2)}\n`;
}

/**
 * 从共享 Settings JSON 的点分路径数组中仅移除 Manifest 登记过的托管元素：
 * - 用户手写权限与 `env`/`model` 等顶层字段 100% 保留；
 * - 非空宿主文件绝不删除。
 */
export async function removeManagedJsonSetItems(
  filePath: string,
  jsonPath: string,
  itemsToRemove: readonly string[],
  opts: RemoveManagedJsonSetOptions = {},
): Promise<RemoveManagedJsonSetResult> {
  if (itemsToRemove.length === 0) {
    return { action: 'none', removedItems: [] };
  }
  const raw = await readTextIfExists(filePath);
  if (raw === undefined || raw.trim() === '') {
    return { action: 'none', removedItems: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { action: 'none', removedItems: [] };
  }
  if (!isPlainObject(parsed)) {
    return { action: 'none', removedItems: [] };
  }

  const segments = jsonPath.split('.').filter(Boolean);
  if (segments.length === 0) {
    return { action: 'none', removedItems: [] };
  }

  const root: Record<string, unknown> = { ...parsed };
  const chain: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cursor: Record<string, unknown> = root;
  for (const seg of segments.slice(0, -1)) {
    const child = cursor[seg];
    if (!isPlainObject(child)) {
      return { action: 'none', removedItems: [] };
    }
    const clonedChild = { ...child };
    cursor[seg] = clonedChild;
    chain.push({ parent: cursor, key: seg });
    cursor = clonedChild;
  }

  const leafKey = segments.at(-1);
  if (leafKey === undefined) {
    return { action: 'none', removedItems: [] };
  }
  const targetArr = cursor[leafKey];
  if (!Array.isArray(targetArr)) {
    return { action: 'none', removedItems: [] };
  }

  const removeSet = new Set(itemsToRemove);
  const removedItems: string[] = [];
  const nextArr: unknown[] = [];
  for (const entry of targetArr) {
    if (typeof entry === 'string' && removeSet.has(entry)) {
      removedItems.push(entry);
      continue;
    }
    nextArr.push(entry);
  }
  if (removedItems.length === 0) {
    return { action: 'none', removedItems: [] };
  }

  if (nextArr.length === 0) {
    delete cursor[leafKey];
    for (const node of [...chain].reverse()) {
      const childObj = node.parent[node.key];
      if (isPlainObject(childObj) && Object.keys(childObj).length === 0) {
        delete node.parent[node.key];
      }
    }
  } else {
    cursor[leafKey] = nextArr;
  }

  const isEmptyRoot = Object.keys(root).length === 0;
  const shouldKeepFile =
    Boolean(opts.preserveFileWhenEmpty) ||
    (isEmptyRoot && opts.projectPath !== undefined
      ? await isFileTrackedByGit(opts.projectPath, filePath)
      : false);

  if (isEmptyRoot && !shouldKeepFile) {
    if (!opts.dryRun) {
      await fs.unlink(filePath).catch(() => {});
    }
    return { action: 'removed', removedItems };
  }

  if (!opts.dryRun) {
    await writeTextAtomic(filePath, `${JSON.stringify(root, null, 2)}\n`);
  }
  return { action: 'updated', removedItems };
}

/** 拆分需要在新 Settings 写入中就地剔除的旧集合条目，与需单独由 stale-cleaner 清理的旧集合条目。 */
export function partitionFoldedStaleJsonSets(
  prevManifest: ManagedManifest | undefined,
  activeSetTargets: ReadonlyMap<string, ReadonlySet<string>>,
): {
  staleSetsByFile: Map<string, Map<string, string[]>>;
  foldedSetComposites: Set<string>;
} {
  const staleSetsByFile = new Map<string, Map<string, string[]>>();
  const foldedSetComposites = new Set<string>();
  if (!prevManifest?.managedJsonSets) {
    return { staleSetsByFile, foldedSetComposites };
  }

  for (const prevRec of prevManifest.managedJsonSets) {
    const fileKey = pathIdentityKey(prevRec.filePath);
    const composite = `${fileKey}::${prevRec.jsonPath}`;
    const nextItems = activeSetTargets.get(composite);
    if (!nextItems) {
      continue;
    }
    const removed = prevRec.items.filter((item) => !nextItems.has(item));
    if (removed.length > 0) {
      let byPath = staleSetsByFile.get(fileKey);
      if (!byPath) {
        byPath = new Map<string, string[]>();
        staleSetsByFile.set(fileKey, byPath);
      }
      byPath.set(prevRec.jsonPath, removed);
      foldedSetComposites.add(composite);
    }
  }

  return { staleSetsByFile, foldedSetComposites };
}

export function splitManifestDiffForFoldedSets(
  diff: ManifestDiff,
  foldedSetComposites: ReadonlySet<string>,
): { remainingDiff: ManifestDiff; foldedJsonSets: StaleJsonSetDiff[] } {
  const foldedJsonSets: StaleJsonSetDiff[] = [];
  const remainingJsonSets: StaleJsonSetDiff[] = [];

  for (const item of diff.staleJsonSets) {
    const composite = `${pathIdentityKey(item.filePath)}::${item.jsonPath}`;
    if (foldedSetComposites.has(composite)) {
      foldedJsonSets.push(item);
    } else {
      remainingJsonSets.push(item);
    }
  }

  return {
    remainingDiff: { ...diff, staleJsonSets: remainingJsonSets },
    foldedJsonSets,
  };
}

function buildSettingsSetMetas(settings: BundleSettings | undefined): ManagedJsonSetMeta[] {
  const metas: ManagedJsonSetMeta[] = [];
  if (!settings?.permissions) {
    return metas;
  }
  for (const cat of PERMISSION_CATEGORIES) {
    const items = settings.permissions[cat];
    if (items && items.length > 0) {
      metas.push({
        jsonPath: `permissions.${cat}`,
        items: [...items],
      });
    }
  }
  return metas;
}

/** 收集本次同步仍活跃的 Settings 集合与 Hooks 键目标，供折叠差集剔除使用。 */
export function collectActiveSettingsTargets(
  resolved: ResolvedProjectConfig,
  activeJsonTargets: Map<string, ReadonlySet<string>>,
): Map<string, ReadonlySet<string>> {
  const activeSetTargets = new Map<string, ReadonlySet<string>>();
  const targets = resolveSettingsTargetFiles(resolved);
  const setMetas = buildSettingsSetMetas(resolved.settings);
  const hookKeys = Object.keys(resolved.settings?.hooks ?? {});

  for (const desc of targets) {
    const fileKey = pathIdentityKey(desc.filePath);
    if (setMetas.length > 0 || hookKeys.length > 0) {
      for (const cat of PERMISSION_CATEGORIES) {
        const items = resolved.settings?.permissions?.[cat] ?? [];
        activeSetTargets.set(`${fileKey}::permissions.${cat}`, new Set(items));
      }
      activeJsonTargets.set(`${fileKey}::hooks`, new Set(hookKeys));
    }
  }
  return activeSetTargets;
}

/** 将 resolved.settings 与 resolved.ignore 合并或追加到项目投影文件列表。 */
export async function appendSettingsAndIgnoreProjections(input: {
  readonly resolved: ResolvedProjectConfig;
  readonly allProjected: ProjectedFile[];
  readonly seenFiles: Set<string>;
  readonly staleSetsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  readonly staleKeysByFile: ReadonlyMap<string, readonly string[]>;
  readonly assertInsideProject: (filePath: string, label: string) => void;
}): Promise<void> {
  const { resolved, allProjected, seenFiles } = input;
  const setMetas = buildSettingsSetMetas(resolved.settings);
  const hooks = resolved.settings?.hooks;
  const hookKeys = Object.keys(hooks ?? {});

  if (setMetas.length > 0 || hookKeys.length > 0) {
    for (const targetDesc of resolveSettingsTargetFiles(resolved)) {
      input.assertInsideProject(targetDesc.filePath, targetDesc.relativePath);
      const fileKey = pathIdentityKey(targetDesc.filePath);
      const existingIdx = allProjected.findIndex((f) => pathIdentityKey(f.filePath) === fileKey);
      const existingProjected = existingIdx >= 0 ? allProjected[existingIdx] : undefined;
      const baseContent =
        existingProjected !== undefined
          ? existingProjected.content
          : await readTextIfExists(targetDesc.filePath);

      const nextContent = mergeJsonSettingsFile({
        existingContent: baseContent,
        permissions: resolved.settings?.permissions,
        hooks,
        staleSets: input.staleSetsByFile.get(fileKey),
        staleHookKeys: input.staleKeysByFile.get(`${fileKey}::hooks`),
        filePathForError: targetDesc.relativePath,
      });

      const hooksMeta: ManagedJsonKeyMeta | undefined =
        hookKeys.length > 0 ? { rootKey: 'hooks', keys: hookKeys } : undefined;

      if (existingProjected && existingIdx >= 0) {
        allProjected[existingIdx] = {
          ...existingProjected,
          content: nextContent,
          ...(setMetas.length > 0 ? { managedJsonSets: setMetas } : {}),
          ...(hooksMeta
            ? existingProjected.managedJson
              ? { managedJsonList: [...(existingProjected.managedJsonList ?? []), hooksMeta] }
              : { managedJson: hooksMeta }
            : {}),
        };
      } else if (!seenFiles.has(fileKey)) {
        seenFiles.add(fileKey);
        allProjected.push({
          filePath: targetDesc.filePath,
          relativePath: targetDesc.relativePath,
          strategy: 'overwrite',
          content: nextContent,
          target: targetDesc.target,
          kind: 'settings',
          ...(hooksMeta ? { managedJson: hooksMeta } : {}),
          ...(setMetas.length > 0 ? { managedJsonSets: setMetas } : {}),
        });
      }
    }
  }

  const ignoreItems = resolved.ignore ?? [];
  if (ignoreItems.length > 0) {
    const ignoreBody = ignoreItems.join('\n');
    for (const ignoreDesc of resolveIgnoreTargetFiles(resolved)) {
      input.assertInsideProject(ignoreDesc.filePath, ignoreDesc.relativePath);
      const fileKey = pathIdentityKey(ignoreDesc.filePath);
      if (seenFiles.has(fileKey)) {
        continue;
      }
      seenFiles.add(fileKey);
      allProjected.push({
        filePath: ignoreDesc.filePath,
        relativePath: ignoreDesc.relativePath,
        strategy: 'managed-block',
        content: ignoreBody,
        target: ignoreDesc.target,
        kind: 'ignore',
        startMarker: IGNORE_BLOCK_START,
        endMarker: IGNORE_BLOCK_END,
      });
    }
  }
}

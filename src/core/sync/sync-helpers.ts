import path from 'node:path';
import { normalizeLf, pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { SkillLinkMode, TargetId } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  extractManagedBlock,
  MARKER_END,
  MARKER_START,
  sha256,
  upsertManagedBlock,
} from '../markers.js';
import type { ResolvedProjectConfig, ResolvedSkillRef } from '../sot/resolver.js';
import type { ManagedManifest, ManifestDiff, StaleJsonKeyDiff } from './manifest.js';
import type { SnapshotRecorder } from './snapshot.js';
import type { TargetDescriptor, TargetRegistry } from './target-registry.js';
import {
  type BudgetMetric,
  COMBINED_TOKENS_HIGH_WARN_THRESHOLD,
  COMBINED_TOKENS_WARN_THRESHOLD,
  type ContextBudgetSummary,
  estimateTokens,
  type ProjectedFile,
  RULE_BYTES_ERROR_THRESHOLD,
  RULE_BYTES_WARN_THRESHOLD,
  type SyncNotice,
} from './types.js';

export interface PreparedWrite {
  readonly file: ProjectedFile;
  readonly filePath: string;
  readonly relativePath?: string;
  readonly nextContent: string;
  readonly changed: boolean;
  readonly managedHash?: string;
}

/** 读取状态指纹文件；缺失或损坏时返回空对象。 */
export async function loadFingerprints(fingerprintPath: string): Promise<Record<string, string>> {
  const raw = await readTextIfExists(fingerprintPath);
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // 指纹文件损坏时视为无历史记录
  }
  return {};
}

/** 计算单个投影文件的预期写入内容、是否变更以及托管块 SHA-256 指纹。 */
export async function prepareProjectedWrite(
  file: ProjectedFile,
  fingerprints: Record<string, string>,
  force: boolean,
): Promise<PreparedWrite> {
  const existing = await readTextIfExists(file.filePath);

  if (file.strategy === 'managed-block') {
    const fpKey = file.relativePath ?? file.filePath;
    const expectedHash = fingerprints[fpKey];
    const startMarker = file.startMarker ?? MARKER_START;
    const endMarker = file.endMarker ?? MARKER_END;
    const existingBlock =
      existing !== undefined ? extractManagedBlock(existing, startMarker, endMarker) : undefined;
    const nextContent = upsertManagedBlock(existing ?? '', file.content, {
      force,
      startMarker,
      endMarker,
      ...(existingBlock?.found && expectedHash !== undefined ? { expectedHash } : {}),
    });
    const changed = existing === undefined || normalizeLf(nextContent) !== normalizeLf(existing);
    const trimmedBody = file.content.replace(/^\r?\n+/, '').replace(/\r?\n+$/, '');
    return {
      file,
      filePath: file.filePath,
      ...(file.relativePath ? { relativePath: file.relativePath } : {}),
      nextContent,
      changed,
      managedHash: sha256(trimmedBody),
    };
  }

  const changed = existing === undefined || normalizeLf(file.content) !== normalizeLf(existing);
  return {
    file,
    filePath: file.filePath,
    ...(file.relativePath ? { relativePath: file.relativePath } : {}),
    nextContent: file.content,
    changed,
  };
}

/**
 * 校验每个生成规则文件的物理字节上限（>22KB WARN / >24KB ERROR，--force 放行并强告警）
 * 以及「系统级 + 当前项目 Always-On」合并估算 Token（>8K WARN / >15K 高危 WARN）。
 */
export function evaluateRuleBudgets(
  prepared: readonly PreparedWrite[],
  opts: {
    readonly projectName?: string;
    readonly systemAlwaysOnBody: string;
    readonly projectAlwaysOnBody?: string;
    readonly force: boolean;
    readonly notices: SyncNotice[];
  },
): ContextBudgetSummary {
  const files: BudgetMetric[] = [];
  const scopeTag = opts.projectName ? `[${opts.projectName}] ` : '[System] ';

  for (const item of prepared) {
    if (item.file.kind !== 'rule') {
      continue;
    }
    const bytes = Buffer.byteLength(item.nextContent, 'utf8');
    const estimatedTokens = estimateTokens(item.nextContent);
    const displayPath = item.relativePath ?? item.filePath;
    const labeledPath = `${scopeTag}${displayPath}`;

    if (bytes > RULE_BYTES_ERROR_THRESHOLD) {
      if (!opts.force) {
        throw new AgentHubError(
          'RULE_FILE_SIZE_EXCEEDED',
          `规则文件体积超过 ${RULE_BYTES_ERROR_THRESHOLD} bytes 硬上限（当前 ${bytes} bytes）: ${labeledPath} (${item.filePath})`,
          EXIT_CODES.ERROR,
          {
            hint: '请精简常驻规则正文或将按需规则拆分为 activation: scoped；若确认接受截断风险，可附加 --force 强制同步',
            details: {
              ...(opts.projectName ? { projectName: opts.projectName } : {}),
              filePath: item.filePath,
              bytes,
              limit: RULE_BYTES_ERROR_THRESHOLD,
            },
          },
        );
      }
      opts.notices.push({
        level: 'warn',
        code: 'RULE_FILE_SIZE_EXCEEDED_FORCED',
        filePath: item.filePath,
        message: `强告警（--force 已放行）：规则文件 ${labeledPath} 体积 ${bytes} bytes 超出 24,000 bytes 上限，客户端将在 24KB 处硬截断`,
      });
      files.push({
        filePath: item.filePath,
        ...(item.relativePath ? { relativePath: item.relativePath } : {}),
        bytes,
        estimatedTokens,
        level: 'error',
      });
    } else if (bytes > RULE_BYTES_WARN_THRESHOLD) {
      opts.notices.push({
        level: 'warn',
        code: 'RULE_FILE_SIZE_WARN',
        filePath: item.filePath,
        message: `规则文件 ${labeledPath} 体积 ${bytes} bytes 已接近 24,000 bytes 上限（警戒线 22,000 bytes）`,
      });
      files.push({
        filePath: item.filePath,
        ...(item.relativePath ? { relativePath: item.relativePath } : {}),
        bytes,
        estimatedTokens,
        level: 'warn',
      });
    } else {
      files.push({
        filePath: item.filePath,
        ...(item.relativePath ? { relativePath: item.relativePath } : {}),
        bytes,
        estimatedTokens,
        level: 'ok',
      });
    }
  }

  const systemAlwaysOnTokens = estimateTokens(opts.systemAlwaysOnBody);
  const projectAlwaysOnTokens =
    opts.projectAlwaysOnBody !== undefined ? estimateTokens(opts.projectAlwaysOnBody) : 0;
  const combinedAlwaysOnTokens = systemAlwaysOnTokens + projectAlwaysOnTokens;

  let tokenLevel: 'ok' | 'warn' | 'high-warn' = 'ok';
  if (combinedAlwaysOnTokens > COMBINED_TOKENS_HIGH_WARN_THRESHOLD) {
    tokenLevel = 'high-warn';
    opts.notices.push({
      level: 'warn',
      code: 'CONTEXT_TOKEN_BUDGET_HIGH_WARN',
      message: `${scopeTag}高危预算告警：系统级(${systemAlwaysOnTokens}) + 项目级(${projectAlwaysOnTokens}) Always-On 合并估算 ~${combinedAlwaysOnTokens} tokens，超出 15,000 tokens 警戒线（接近 20K 预算上限）`,
    });
  } else if (combinedAlwaysOnTokens > COMBINED_TOKENS_WARN_THRESHOLD) {
    tokenLevel = 'warn';
    opts.notices.push({
      level: 'warn',
      code: 'CONTEXT_TOKEN_BUDGET_WARN',
      message: `${scopeTag}预算提醒：系统级(${systemAlwaysOnTokens}) + 项目级(${projectAlwaysOnTokens}) Always-On 合并估算 ~${combinedAlwaysOnTokens} tokens，超出 8,000 tokens 建议值`,
    });
  }

  return {
    files,
    systemAlwaysOnTokens,
    projectAlwaysOnTokens,
    combinedAlwaysOnTokens,
    tokenLevel,
  };
}

/** 拆分需要在新 JSON 写入中就地剔除的旧托管键，与需单独由 stale-cleaner 清理的旧托管键。 */
export function partitionFoldedStaleJsonKeys(
  prevManifest: ManagedManifest | undefined,
  activeJsonFiles: ReadonlyMap<string, ReadonlySet<string>>,
): {
  staleKeysByFile: Map<string, string[]>;
  foldedKeyComposites: Set<string>;
} {
  const staleKeysByFile = new Map<string, string[]>();
  const foldedKeyComposites = new Set<string>();
  if (!prevManifest) {
    return { staleKeysByFile, foldedKeyComposites };
  }

  for (const prevRec of prevManifest.managedJsonKeys) {
    const composite = `${pathIdentityKey(prevRec.filePath)}::${prevRec.rootKey}`;
    const nextKeys = activeJsonFiles.get(composite);
    if (!nextKeys) {
      continue;
    }
    const removed = prevRec.keys.filter((k) => !nextKeys.has(k));
    if (removed.length > 0) {
      staleKeysByFile.set(composite, removed);
      foldedKeyComposites.add(composite);
    }
  }

  return { staleKeysByFile, foldedKeyComposites };
}

export function splitManifestDiffForFoldedJson(
  diff: ManifestDiff,
  foldedKeyComposites: ReadonlySet<string>,
): { remainingDiff: ManifestDiff; foldedJsonKeys: StaleJsonKeyDiff[] } {
  const foldedJsonKeys: StaleJsonKeyDiff[] = [];
  const remainingJsonKeys: StaleJsonKeyDiff[] = [];

  for (const item of diff.staleJsonKeys) {
    const composite = `${pathIdentityKey(item.filePath)}::${item.rootKey}`;
    if (foldedKeyComposites.has(composite)) {
      foldedJsonKeys.push(item);
    } else {
      remainingJsonKeys.push(item);
    }
  }

  return {
    remainingDiff: { ...diff, staleJsonKeys: remainingJsonKeys },
    foldedJsonKeys,
  };
}

/** 在同步写入与回收前采集事务快照所需的所有改前字节状态。 */
export async function captureSyncBeforeState(
  recorder: SnapshotRecorder | undefined,
  params: {
    readonly remainingDiff: ManifestDiff;
    readonly changedWrites: readonly PreparedWrite[];
    readonly plannedSkillLinks: readonly string[];
    readonly manifestPath: string;
    readonly fingerprintPath: string;
    readonly excludePath?: string;
  },
): Promise<void> {
  if (!recorder) {
    return;
  }
  for (const f of params.remainingDiff.staleFiles) {
    await recorder.captureBefore(f);
  }
  for (const b of params.remainingDiff.staleBlocks) {
    await recorder.captureBefore(b.filePath);
  }
  for (const j of params.remainingDiff.staleJsonKeys) {
    await recorder.captureBefore(j.filePath);
  }
  for (const dir of params.remainingDiff.stalePluginDirs) {
    await recorder.captureDirectoryChildren(dir);
  }
  for (const link of params.remainingDiff.staleSkillLinks) {
    await recorder.captureBefore(link);
  }
  for (const item of params.changedWrites) {
    await recorder.captureBefore(item.filePath);
  }
  for (const link of params.plannedSkillLinks) {
    await recorder.captureBefore(link);
  }
  if (params.excludePath) {
    await recorder.captureBefore(params.excludePath);
  }
  await recorder.captureBefore(params.fingerprintPath);
  await recorder.captureManifestBefore(params.manifestPath);
}

export function assertIsolatedWritesInsideProject(
  candidatePath: string,
  projectPath: string,
  isolated: boolean,
  label: string,
): void {
  if (!isolated) {
    return;
  }
  const rootKey = pathIdentityKey(projectPath).replace(/\/+$/, '');
  const candKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  if (candKey !== rootKey && !candKey.startsWith(`${rootKey}/`)) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离阻断：受控隔离项目禁止向项目目录外写入 ${label} (${candidatePath} 不在 ${projectPath} 内)`,
      EXIT_CODES.ERROR,
    );
  }
}

export interface ProjectSkillDirectoryPlan {
  readonly dir: string;
  readonly mode: SkillLinkMode;
}

export function resolveTargetSkillLinkMode(
  desc: TargetDescriptor,
  resolved: ResolvedProjectConfig,
): SkillLinkMode {
  return (
    resolved.targetOverrides?.[desc.id]?.skill_link_mode ??
    resolved.explicitProjectSkillLinkMode ??
    desc.project.skillLinkMode ??
    resolved.skillLinkMode
  );
}

export function collectProjectSkillPlans(
  projectPath: string,
  targets: readonly TargetId[],
  registry: TargetRegistry,
  isolated: boolean,
  resolved: ResolvedProjectConfig,
): ProjectSkillDirectoryPlan[] {
  const plans: ProjectSkillDirectoryPlan[] = [];
  const planByDir = new Map<string, ProjectSkillDirectoryPlan>();
  for (const desc of registry.resolveMany(targets)) {
    if (!desc.project.skillsDir) {
      continue;
    }
    const absDir = path.join(projectPath, desc.project.skillsDir);
    assertIsolatedWritesInsideProject(
      absDir,
      projectPath,
      isolated,
      `Skills 目录 (${desc.project.skillsDir})`,
    );
    const key = pathIdentityKey(absDir);
    const mode = resolveTargetSkillLinkMode(desc, resolved);
    const existing = planByDir.get(key);
    if (!existing) {
      const plan: ProjectSkillDirectoryPlan = { dir: absDir, mode };
      planByDir.set(key, plan);
      plans.push(plan);
    } else if (existing.mode !== 'copy' && mode === 'copy') {
      const upgraded: ProjectSkillDirectoryPlan = { dir: absDir, mode: 'copy' };
      planByDir.set(key, upgraded);
      const idx = plans.findIndex((p) => pathIdentityKey(p.dir) === key);
      if (idx >= 0) {
        plans[idx] = upgraded;
      }
    }
  }
  return plans;
}

export function collectExcludeEntries(
  files: readonly ProjectedFile[],
  skills: readonly ResolvedSkillRef[],
  targets: readonly TargetId[],
  registry: TargetRegistry,
): string[] {
  const entries: string[] = [];
  for (const file of files) {
    if (file.relativePath) {
      entries.push(file.relativePath);
    }
  }
  for (const desc of registry.resolveMany(targets)) {
    if (!desc.project.skillsDir) {
      continue;
    }
    const cleanDir = desc.project.skillsDir.replaceAll('\\', '/').replace(/\/+$/, '');
    for (const skill of skills) {
      entries.push(`${cleanDir}/${skill.name}`);
    }
  }
  return entries;
}

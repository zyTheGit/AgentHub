import os from 'node:os';
import path from 'node:path';
import { ensureDir, pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import type { SkillLinkMode } from '../../schema/index.js';
import { getBuiltinRootDir } from '../sot/home.js';
import { getRepoLocalPaths, hasRepoLocalConfig, resolveRepoLocalProject } from '../sot/local-resolver.js';
import type { ResolvedProjectConfig } from '../sot/resolver.js';
import {
  cleanManagedFile,
  cleanTomlManagedFile,
  type FileCleanAccumulator,
  fileExists,
  removeDirIfEmpty,
  safeRemoveDir,
  safeUnlink,
} from './clean-helpers.js';
import { type CleanReport, cleanProjectProjections } from './cleaner.js';
import { collectPlannedDiffs } from './diff-renderer.js';
import {
  buildManifestFromProjection,
  diffManifest,
  loadManifest,
  saveManifest,
} from './manifest.js';
import { CODEX_MCP_START, planProjectMcpProjections, removeManagedJsonKeys } from './mcp-matrix.js';
import { planProjectProjections } from './projectors.js';
import {
  appendSettingsAndIgnoreProjections,
  collectActiveSettingsTargets,
  partitionFoldedStaleJsonSets,
  removeManagedJsonSetItems,
  splitManifestDiffForFoldedSets,
} from './settings-merger.js';
import { linkSkills, removeManagedSkillTarget, type SkillLinkResult } from './skill-linker.js';
import { captureSyncBeforeState } from './sync-helpers.js';
import {
  applyManifestDiffCleanup,
  type CleanupSnapshot,
  pruneEmptyParentsUpTo,
  rollbackCleanupSnapshots,
} from './stale-cleaner.js';
import {
  evaluateRuleBudgets,
  loadFingerprints,
  type PreparedWrite,
  partitionFoldedStaleJsonKeys,
  prepareProjectedWrite,
  splitManifestDiffForFoldedJson,
} from './system-sync.js';
import {
  createTargetRegistry,
  resolveProjectMcpRelPath,
  type TargetDescriptor,
} from './target-registry.js';
import type { ProjectedFile, SyncNotice, SyncOptions, SyncReport } from './types.js';

function resolveLocalSkillLinkMode(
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

function isInsideDir(candidate: string, parent: string): boolean {
  const p = pathIdentityKey(parent).replace(/\/+$/, '');
  const c = pathIdentityKey(candidate).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

function addUniquePath(list: string[], value: string): void {
  const key = pathIdentityKey(value);
  if (!list.some((item) => pathIdentityKey(item) === key)) {
    list.push(value);
  }
}

/**
 * 项目内自包含模式同步（零 `<AGENT_HUB_HOME>` 依赖）：
 * 解析 `<project>/.agenthub/` 并投影至工作区，同时将 Manifest 与指纹写入 `.agenthub/state/`。
 */
export async function syncLocalProject(
  projectDir: string,
  opts: SyncOptions = {},
): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const userHome = opts.userHomeDir ?? os.homedir();
  const localPaths = getRepoLocalPaths(projectDir);

  const run = async (): Promise<SyncReport> => {
    const resolved = await resolveRepoLocalProject(localPaths.projectDir);
    const registry = createTargetRegistry({ userHomeDir: userHome });
    const notices: SyncNotice[] = [];

    const prevManifest = await loadManifest(localPaths.manifestPath);
    const rulePlan = planProjectProjections(resolved, registry);
    notices.push(...rulePlan.notices);

    const enabledMcpNames = new Set(
      Object.entries(resolved.mcpServers)
        .filter(([, cfg]) => cfg.enabled !== false)
        .map(([name]) => name),
    );
    const activeJsonTargets = new Map<string, ReadonlySet<string>>();
    if (enabledMcpNames.size > 0) {
      for (const desc of registry.resolveMany(resolved.targets)) {
        const mcp = desc.project.mcp;
        if (!mcp || mcp.strategy !== 'json-merge-managed') {
          continue;
        }
        const relPath = resolveProjectMcpRelPath(mcp, false);
        const absPath = path.resolve(resolved.projectPath, relPath);
        activeJsonTargets.set(`${pathIdentityKey(absPath)}::${mcp.rootKey}`, enabledMcpNames);
      }
    }

    const activeSetTargets = collectActiveSettingsTargets(resolved, activeJsonTargets);
    const { staleKeysByFile, foldedKeyComposites } = partitionFoldedStaleJsonKeys(
      prevManifest,
      activeJsonTargets,
    );
    const { staleSetsByFile, foldedSetComposites } = partitionFoldedStaleJsonSets(
      prevManifest,
      activeSetTargets,
    );

    const mcpPlan = await planProjectMcpProjections(
      resolved.mcpServers,
      resolved.projectPath,
      resolved.targets,
      registry,
      {
        hub: 'repo-local',
        projectName: resolved.projectName,
        gitExclude: false,
        staleKeysByFile,
      },
    );
    notices.push(...mcpPlan.notices);

    const allProjected: ProjectedFile[] = [];
    const seenFiles = new Set<string>();
    for (const file of [...rulePlan.files, ...mcpPlan.files]) {
      const key = pathIdentityKey(file.filePath);
      if (!seenFiles.has(key)) {
        seenFiles.add(key);
        allProjected.push(file);
      }
    }

    await appendSettingsAndIgnoreProjections({
      resolved,
      allProjected,
      seenFiles,
      staleSetsByFile,
      staleKeysByFile,
      assertInsideProject: () => {},
    });

    const fingerprints = await loadFingerprints(localPaths.fingerprintsPath);
    const prepared: PreparedWrite[] = [];
    const blockHashes = new Map<string, string>();
    for (const file of allProjected) {
      const item = await prepareProjectedWrite(file, fingerprints, force);
      prepared.push(item);
      if (item.managedHash !== undefined) {
        blockHashes.set(pathIdentityKey(file.filePath), item.managedHash);
      }
    }

    const budget = evaluateRuleBudgets(prepared, {
      projectName: resolved.projectName,
      systemAlwaysOnBody: '',
      projectAlwaysOnBody: rulePlan.alwaysOnBody,
      force,
      notices,
    });

    const skillPlans: Array<{ readonly dir: string; readonly mode: SkillLinkMode }> = [];
    const skillPlanMap = new Map<string, { readonly dir: string; readonly mode: SkillLinkMode }>();
    for (const desc of registry.resolveMany(resolved.targets)) {
      if (!desc.project.skillsDir) {
        continue;
      }
      const absDir = path.join(resolved.projectPath, desc.project.skillsDir);
      const key = pathIdentityKey(absDir);
      const mode = resolveLocalSkillLinkMode(desc, resolved);
      const existing = skillPlanMap.get(key);
      if (!existing) {
        const plan = { dir: absDir, mode };
        skillPlanMap.set(key, plan);
        skillPlans.push(plan);
      } else if (existing.mode !== 'copy' && mode === 'copy') {
        const updated = { dir: absDir, mode: 'copy' as const };
        const idx = skillPlans.indexOf(existing);
        if (idx >= 0) {
          skillPlans[idx] = updated;
        }
        skillPlanMap.set(key, updated);
      }
    }

    const plannedSkillLinks = skillPlans.flatMap((plan) =>
      resolved.skills.map((skill) => path.join(plan.dir, skill.name)),
    );

    const nextManifest = buildManifestFromProjection({
      scope: 'project',
      projectName: resolved.projectName,
      projectPath: resolved.projectPath,
      projectedFiles: allProjected,
      blockHashes,
      skillLinks: plannedSkillLinks,
    });
    const rawDiff = diffManifest(prevManifest, nextManifest);
    const { remainingDiff: afterKeysDiff, foldedJsonKeys } = splitManifestDiffForFoldedJson(
      rawDiff,
      foldedKeyComposites,
    );
    const { remainingDiff, foldedJsonSets } = splitManifestDiffForFoldedSets(
      afterKeysDiff,
      foldedSetComposites,
    );

    const writtenFiles = prepared.filter((w) => w.changed).map((w) => w.filePath);
    const skippedFiles = prepared.filter((w) => !w.changed).map((w) => w.filePath);
    const hubRoots = [localPaths.configDir, getBuiltinRootDir()];

    if (dryRun || opts.diff) {
      const removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
        rootDir: resolved.projectPath,
        projectPath: resolved.projectPath,
        hubRoots,
        dryRun: true,
        foldedJsonKeys,
        foldedJsonSets,
      });
      const skillResults: SkillLinkResult[] = [];
      for (const plan of skillPlans) {
        const res = await linkSkills(resolved.skills, [plan.dir], plan.mode, { dryRun: true });
        skillResults.push(...res);
      }
      const diffs = opts.diff ? await collectPlannedDiffs(prepared) : undefined;
      return {
        scope: 'project',
        projectName: resolved.projectName,
        projectPath: resolved.projectPath,
        dryRun: true,
        writtenFiles,
        skippedFiles,
        skillResults,
        excludeUpdated: false,
        durationMs: Date.now() - startedAt,
        deduplicatedSkills: [],
        deduplicatedMcpServers: [],
        removedStaleItems,
        notices,
        agyPluginGuides: mcpPlan.agyPluginGuides,
        budget,
        ...(diffs !== undefined ? { diffs } : {}),
      };
    }

    const snapshots: CleanupSnapshot[] = [];
    const changedWrites = prepared.filter((w) => w.changed);
    const skillResults: SkillLinkResult[] = [];
    let removedStaleItems = [];

    if (opts.recorder) {
      await captureSyncBeforeState(opts.recorder, {
        remainingDiff,
        changedWrites,
        plannedSkillLinks,
        manifestPath: localPaths.manifestPath,
        fingerprintPath: localPaths.fingerprintsPath,
      });
    }

    try {
      removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
        rootDir: resolved.projectPath,
        projectPath: resolved.projectPath,
        hubRoots,
        dryRun: false,
        snapshots,
        foldedJsonKeys,
        foldedJsonSets,
      });

      for (const item of changedWrites) {
        const prev = await readTextIfExists(item.filePath);
        snapshots.push({
          kind: 'file',
          filePath: item.filePath,
          existed: prev !== undefined,
          previousContent: prev,
        });
      }

      for (const item of changedWrites) {
        await writeTextAtomic(item.filePath, item.nextContent);
      }
      for (const plan of skillPlans) {
        const res = await linkSkills(resolved.skills, [plan.dir], plan.mode, { dryRun: false });
        skillResults.push(...res);
      }

      const nextFingerprints: Record<string, string> = {};
      for (const item of prepared) {
        if (item.managedHash !== undefined) {
          nextFingerprints[item.relativePath ?? item.filePath] = item.managedHash;
        }
      }
      await writeTextAtomic(
        localPaths.fingerprintsPath,
        `${JSON.stringify(nextFingerprints, null, 2)}\n`,
      );
      await saveManifest(localPaths.manifestPath, nextManifest);
    } catch (err) {
      await rollbackCleanupSnapshots(snapshots).catch(() => {});
      throw err;
    }

    return {
      scope: 'project',
      projectName: resolved.projectName,
      projectPath: resolved.projectPath,
      dryRun: false,
      writtenFiles,
      skippedFiles,
      skillResults,
      excludeUpdated: false,
      durationMs: Date.now() - startedAt,
      deduplicatedSkills: [],
      deduplicatedMcpServers: [],
      removedStaleItems,
      notices,
      agyPluginGuides: mcpPlan.agyPluginGuides,
      budget,
    };
  };

  if (dryRun) {
    return run();
  }
  await ensureDir(localPaths.stateDir);
  return withDirLock(path.join(localPaths.stateDir, '.sync.lock'), run);
}

/**
 * 依据 `<project>/.agenthub/state/manifest.json` 精确剥离本地托管投影（零 Global Home 依赖），
 * 完整保留 `<!-- BEGIN/END AGENTHUB -->` 托管块之外的全部手写内容。
 */
export async function cleanLocalProjections(
  projectDir: string,
  options: { readonly dryRun?: boolean } = {},
): Promise<CleanReport> {
  const dryRun = options.dryRun ?? false;
  const localPaths = getRepoLocalPaths(projectDir);
  const manifest = await loadManifest(localPaths.manifestPath);

  if (!manifest) {
    if (await hasRepoLocalConfig(localPaths.projectDir)) {
      const resolved = await resolveRepoLocalProject(localPaths.projectDir);
      return cleanProjectProjections(localPaths.projectDir, resolved.targets, undefined, {
        dryRun,
      });
    }
    return {
      cleanedFiles: [],
      removedFiles: [],
      removedDirs: [],
      excludeCleaned: false,
    };
  }

  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const fileReport: FileCleanAccumulator = { cleanedFiles, removedFiles };
  const dirsToPruneIfEmpty = new Set<string>();

  for (const block of manifest.managedBlocks) {
    const targetPath = block.relativePath
      ? path.resolve(localPaths.projectDir, block.relativePath)
      : block.filePath;
    if (block.startMarker === CODEX_MCP_START) {
      await cleanTomlManagedFile(targetPath, fileReport, dryRun);
    } else {
      await cleanManagedFile(targetPath, fileReport, dryRun);
    }
    dirsToPruneIfEmpty.add(path.dirname(targetPath));
  }

  for (const pluginDir of manifest.pluginDirs) {
    if (
      path.basename(pluginDir).startsWith('agenthub-') &&
      isInsideDir(pluginDir, localPaths.projectDir) &&
      (await fileExists(pluginDir))
    ) {
      if (dryRun || (await safeRemoveDir(pluginDir))) {
        addUniquePath(removedDirs, pluginDir);
      }
      dirsToPruneIfEmpty.add(path.dirname(pluginDir));
      dirsToPruneIfEmpty.add(path.dirname(path.dirname(pluginDir)));
    }
  }

  for (const filePath of manifest.managedFiles) {
    if (isInsideDir(filePath, localPaths.projectDir) && (await fileExists(filePath))) {
      if (dryRun || (await safeUnlink(filePath))) {
        addUniquePath(removedFiles, filePath);
      }
      dirsToPruneIfEmpty.add(path.dirname(filePath));
    }
  }

  for (const skillLink of manifest.skillLinks) {
    if (isInsideDir(skillLink, localPaths.projectDir) && (await fileExists(skillLink))) {
      if (dryRun) {
        addUniquePath(removedDirs, skillLink);
      } else if (await removeManagedSkillTarget(skillLink, { hubRoots: [localPaths.configDir, getBuiltinRootDir()] })) {
        addUniquePath(removedDirs, skillLink);
      }
      dirsToPruneIfEmpty.add(path.dirname(skillLink));
    }
  }

  for (const jsonRecord of manifest.managedJsonKeys) {
    const targetPath = jsonRecord.relativePath
      ? path.resolve(localPaths.projectDir, jsonRecord.relativePath)
      : jsonRecord.filePath;
    const res = await removeManagedJsonKeys(targetPath, jsonRecord.rootKey, jsonRecord.keys, {
      preserveFileWhenEmpty: jsonRecord.preserveFileWhenEmpty ?? true,
      dryRun,
    });
    if (res.action === 'updated') {
      addUniquePath(cleanedFiles, targetPath);
    } else if (res.action === 'removed') {
      addUniquePath(removedFiles, targetPath);
      dirsToPruneIfEmpty.add(path.dirname(targetPath));
    }
  }

  for (const setRecord of manifest.managedJsonSets ?? []) {
    const targetPath = setRecord.relativePath
      ? path.resolve(localPaths.projectDir, setRecord.relativePath)
      : setRecord.filePath;
    const res = await removeManagedJsonSetItems(
      targetPath,
      setRecord.jsonPath,
      setRecord.items,
      {
        preserveFileWhenEmpty: setRecord.preserveFileWhenEmpty ?? false,
        projectPath: localPaths.projectDir,
        dryRun,
      },
    );
    if (res.action === 'updated') {
      addUniquePath(cleanedFiles, targetPath);
    } else if (res.action === 'removed') {
      addUniquePath(removedFiles, targetPath);
      dirsToPruneIfEmpty.add(path.dirname(targetPath));
    }
  }

  if (!dryRun) {
    for (const dir of dirsToPruneIfEmpty) {
      await pruneEmptyParentsUpTo(dir, localPaths.projectDir);
    }
  }

  let manifestRemoved = false;
  let fingerprintRemoved = false;
  if (!dryRun) {
    manifestRemoved = await safeUnlink(localPaths.manifestPath);
    fingerprintRemoved = await safeUnlink(localPaths.fingerprintsPath);
    await removeDirIfEmpty(localPaths.stateDir);
  }

  return {
    cleanedFiles,
    removedFiles,
    removedDirs,
    excludeCleaned: false,
    manifestRemoved,
    fingerprintRemoved,
  };
}

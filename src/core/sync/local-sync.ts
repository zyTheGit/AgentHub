import os from 'node:os';
import path from 'node:path';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import type { SkillLinkMode } from '../../schema/index.js';
import { getBuiltinRootDir } from '../sot/home.js';
import { getRepoLocalPaths, resolveRepoLocalProject } from '../sot/local-resolver.js';
import type { ResolvedProjectConfig } from '../sot/resolver.js';
import { filterSkillsForTargets } from '../sot/rule-segment.js';
import { collectPlannedDiffs } from './diff-renderer.js';
import {
  buildManifestFromProjection,
  diffManifest,
  loadManifest,
  saveManifest,
} from './manifest.js';
import { planProjectMcpProjections } from './mcp-matrix.js';
import { planProjectProjections } from './projectors.js';
import {
  appendSettingsAndIgnoreProjections,
  collectActiveSettingsTargets,
  partitionFoldedStaleJsonSets,
  splitManifestDiffForFoldedSets,
} from './settings-merger.js';
import { linkSkills, type SkillLinkResult } from './skill-linker.js';
import {
  applyManifestDiffCleanup,
  type CleanupSnapshot,
  rollbackCleanupSnapshots,
} from './stale-cleaner.js';
import { captureSyncBeforeState } from './sync-helpers.js';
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

    const skillPlans: Array<{
      readonly dir: string;
      readonly mode: SkillLinkMode;
      readonly targets: string[];
    }> = [];
    const skillPlanIndexByDir = new Map<string, number>();
    for (const desc of registry.resolveMany(resolved.targets)) {
      if (!desc.project.skillsDir) {
        continue;
      }
      const absDir = path.join(resolved.projectPath, desc.project.skillsDir);
      const key = pathIdentityKey(absDir);
      const mode = resolveLocalSkillLinkMode(desc, resolved);
      const idx = skillPlanIndexByDir.get(key);
      if (idx === undefined) {
        skillPlanIndexByDir.set(key, skillPlans.length);
        skillPlans.push({ dir: absDir, mode, targets: [desc.id] });
        continue;
      }
      const existing = skillPlans[idx];
      if (!existing) {
        continue;
      }
      skillPlans[idx] = {
        dir: existing.dir,
        mode: existing.mode === 'copy' ? 'copy' : mode,
        targets: existing.targets.includes(desc.id)
          ? existing.targets
          : [...existing.targets, desc.id],
      };
    }

    const plannedSkillLinks = skillPlans.flatMap((plan) =>
      filterSkillsForTargets(resolved.skills, plan.targets).map((skill) =>
        path.join(plan.dir, skill.name),
      ),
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
        const res = await linkSkills(
          filterSkillsForTargets(resolved.skills, plan.targets),
          [plan.dir],
          plan.mode,
          { dryRun: true },
        );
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
        const res = await linkSkills(
          filterSkillsForTargets(resolved.skills, plan.targets),
          [plan.dir],
          plan.mode,
          { dryRun: false },
        );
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

export { cleanLocalProjections } from './local-cleaner.js';

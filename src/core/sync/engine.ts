import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import { getHubPaths } from '../sot/home.js';
import { discoverHubs, loadCustomTargets, loadMachineConfig } from '../sot/loader.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import { collectPlannedDiffs } from './diff-renderer.js';
import { upsertGitExclude } from './exclude.js';
import {
  buildManifestFromProjection,
  diffManifest,
  getManifestPath,
  loadManifest,
  saveManifest,
} from './manifest.js';
import { planProjectMcpProjections } from './mcp-matrix.js';
import { buildSystemRulesMarkdownBody, planProjectProjections } from './projectors.js';
import {
  appendSettingsAndIgnoreProjections,
  collectActiveSettingsTargets,
  partitionFoldedStaleJsonSets,
  splitManifestDiffForFoldedSets,
} from './settings-merger.js';
import { linkSkills, type SkillLinkResult } from './skill-linker.js';
import { SnapshotRecorder } from './snapshot.js';
import {
  applyManifestDiffCleanup,
  type CleanupSnapshot,
  rollbackCleanupSnapshots,
} from './stale-cleaner.js';
import { collectExcludeEntries } from './sync-helpers.js';
import {
  assertIsolatedWritesInsideProject,
  captureSyncBeforeState,
  collectExcludeEntries,
  collectProjectSkillPlans,
  type ProjectSkillDirectoryPlan,
  resolveTargetSkillLinkMode,
} from './sync-helpers.js';
import {
  detectSystemDrift,
  evaluateRuleBudgets,
  executeSyncSystem,
  loadFingerprints,
  type PreparedWrite,
  partitionFoldedStaleJsonKeys,
  prepareProjectedWrite,
  splitManifestDiffForFoldedJson,
  syncGlobal,
  syncSystem,
} from './system-sync.js';
import { createTargetRegistry, resolveProjectMcpRelPath } from './target-registry.js';
import type { ProjectedFile, SyncNotice, SyncOptions, SyncReport } from './types.js';

export { type ProjectSkillDirectoryPlan, resolveTargetSkillLinkMode, syncGlobal, syncSystem };
export type { SyncOptions, SyncReport };

export interface SyncAllResult {
  readonly systemReport: SyncReport;
  readonly projectReports: SyncReport[];
}

async function executeSyncProject(
  homeDir: string,
  projectName: string,
  opts: SyncOptions,
  checkSystemDrift: boolean,
): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = (opts.dryRun ?? false) || (opts.diff ?? false);
  const force = opts.force ?? false;
  const globalOnly = opts.globalOnly ?? false;
  const userHome = opts.userHomeDir ?? os.homedir();
  const paths = getHubPaths(homeDir);

  const customTargetsRegistry = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargetsRegistry.targets,
    userHomeDir: userHome,
  });

  const resolved = await resolveProject(homeDir, projectName);
  const system = await resolveSystem(homeDir);
  const systemAlwaysOnBody =
    system.ruleSegments.length > 0 ? buildSystemRulesMarkdownBody(system) : '';

  const notices: SyncNotice[] = [];
  const manifestPath = getManifestPath(homeDir, 'project', projectName);
  const prevManifest = await loadManifest(manifestPath);

  const rulePlan = globalOnly
    ? { files: [] as ProjectedFile[], notices: [] as SyncNotice[], alwaysOnBody: '' }
    : planProjectProjections(resolved, registry);
  notices.push(...rulePlan.notices);

  // 计算本次项目 MCP 将继续写入的共享 JSON 文件与目标键，以便折叠就地清理旧键
  const enabledMcpNames = new Set(
    Object.entries(resolved.mcpServers)
      .filter(([, cfg]) => cfg.enabled !== false)
      .map(([name]) => name),
  );
  const activeJsonTargets = new Map<string, ReadonlySet<string>>();
  if (!globalOnly && enabledMcpNames.size > 0) {
    for (const desc of registry.resolveMany(resolved.targets)) {
      const mcp = desc.project.mcp;
      if (!mcp || mcp.strategy !== 'json-merge-managed') {
        continue;
      }
      const relPath = resolveProjectMcpRelPath(mcp, resolved.gitExclude);
      const absPath = path.resolve(resolved.projectPath, relPath);
      activeJsonTargets.set(`${pathIdentityKey(absPath)}::${mcp.rootKey}`, enabledMcpNames);
    }
  }

  const activeSetTargets = !globalOnly
    ? collectActiveSettingsTargets(resolved, activeJsonTargets)
    : new Map<string, ReadonlySet<string>>();
  const { staleKeysByFile, foldedKeyComposites } = partitionFoldedStaleJsonKeys(prevManifest, activeJsonTargets);
  const { staleSetsByFile, foldedSetComposites } = partitionFoldedStaleJsonSets(prevManifest, activeSetTargets);

  const machine = await loadMachineConfig(paths.machineConfigPath).catch(() => undefined);
  const hubMap = await discoverHubs(paths, machine?.external_hubs);
  const isIsolatedHub = Boolean(hubMap.get(resolved.hub)?.manifest.isolated);
  const mcpPlan = globalOnly
    ? { files: [] as ProjectedFile[], notices: [] as SyncNotice[], agyPluginGuides: [] }
    : await planProjectMcpProjections(
        resolved.mcpServers,
        resolved.projectPath,
        resolved.targets,
        registry,
        {
          hub: resolved.hub,
          isolated: isIsolatedHub,
          projectName: resolved.projectName,
          gitExclude: resolved.gitExclude,
          staleKeysByFile,
        },
      );
  notices.push(...mcpPlan.notices);

  const allProjected: ProjectedFile[] = [];
  const seenFiles = new Set<string>();
  for (const file of [...rulePlan.files, ...mcpPlan.files]) {
    assertIsolatedWritesInsideProject(
      file.filePath,
      resolved.projectPath,
      isIsolatedHub,
      file.relativePath ?? file.filePath,
    );
    const key = pathIdentityKey(file.filePath);
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      allProjected.push(file);
    }
  }
  if (!globalOnly) {
    await appendSettingsAndIgnoreProjections({
      resolved,
      allProjected,
      seenFiles,
      staleSetsByFile,
      staleKeysByFile,
      assertInsideProject: (fp, lbl) => assertIsolatedWritesInsideProject(fp, resolved.projectPath, isIsolatedHub, lbl),
    });
  }

  const fingerprintPath = path.join(paths.stateDir, 'fingerprints', `${projectName}.json`);
  const fingerprints = await loadFingerprints(fingerprintPath);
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
    systemAlwaysOnBody,
    projectAlwaysOnBody: rulePlan.alwaysOnBody,
    force,
    notices,
  });

  const skillPlans = globalOnly
    ? []
    : collectProjectSkillPlans(
        resolved.projectPath,
        resolved.targets,
        registry,
        isIsolatedHub,
        resolved,
      );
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
  const { remainingDiff: afterKeyDiff, foldedJsonKeys } = splitManifestDiffForFoldedJson(rawDiff, foldedKeyComposites);
  const { remainingDiff, foldedJsonSets } = splitManifestDiffForFoldedSets(afterKeyDiff, foldedSetComposites);

  const excludeEntries =
    !globalOnly && resolved.gitExclude
      ? collectExcludeEntries(allProjected, resolved.skills, resolved.targets, registry)
      : [];

  const writtenFiles = prepared.filter((w) => w.changed).map((w) => w.filePath);
  const skippedFiles = prepared.filter((w) => !w.changed).map((w) => w.filePath);
  const hubRoots = [paths.systemDir, ...Array.from(hubMap.values()).map((h) => h.dir)];
  const systemDriftDetected = checkSystemDrift
    ? await detectSystemDrift(homeDir, { userHomeDir: userHome })
    : undefined;

  if (dryRun) {
    const removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
      rootDir: resolved.projectPath,
      projectPath: resolved.projectPath,
      hubRoots,
      dryRun: true,
      foldedJsonKeys,
      foldedJsonSets,
    });
    const excludePreview =
      !globalOnly && resolved.gitExclude
        ? await upsertGitExclude(resolved.projectPath, excludeEntries, { dryRun: true })
        : { updated: false, filePath: '' };
    const skillResults: SkillLinkResult[] = [];
    if (!globalOnly) {
      for (const plan of skillPlans) {
        const res = await linkSkills(resolved.skills, [plan.dir], plan.mode, { dryRun: true });
        skillResults.push(...res);
      }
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
      excludeUpdated: excludePreview.updated,
      durationMs: Date.now() - startedAt,
      deduplicatedSkills: resolved.deduplicatedSkills.map((s) => s.name),
      deduplicatedMcpServers: [...resolved.deduplicatedMcpServers],
      removedStaleItems,
      notices,
      agyPluginGuides: mcpPlan.agyPluginGuides,
      budget,
      ...(systemDriftDetected !== undefined ? { systemDriftDetected } : {}),
      ...(diffs !== undefined ? { diffs } : {}),
    };
  }

  const snapshots: CleanupSnapshot[] = [];
  const changedWrites = prepared.filter((w) => w.changed);
  const excludePath = path.join(resolved.projectPath, '.git', 'info', 'exclude');
  const recorder =
    opts.recorder ??
    new SnapshotRecorder(homeDir, 'sync-project', {
      scope: 'project',
      projectName: resolved.projectName,
    });
  await captureSyncBeforeState(recorder, {
    remainingDiff,
    changedWrites,
    plannedSkillLinks,
    manifestPath,
    fingerprintPath,
    ...(!globalOnly && resolved.gitExclude ? { excludePath } : {}),
  });
  let excludeUpdated = false;
  const skillResults: SkillLinkResult[] = [];
  let removedStaleItems = [];

  try {
    // 严格顺序 1：先删差集旧产物 / 旧 Junction / 旧托管键
    removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
      rootDir: resolved.projectPath,
      projectPath: resolved.projectPath,
      hubRoots,
      dryRun: false,
      snapshots,
      foldedJsonKeys,
      foldedJsonSets,
    });

    // 严格顺序 2：再写入新投影与 Skills 链接
    for (const item of changedWrites) {
      const prev = await readTextIfExists(item.filePath);
      snapshots.push({
        kind: 'file',
        filePath: item.filePath,
        existed: prev !== undefined,
        previousContent: prev,
      });
    }
    if (!globalOnly && resolved.gitExclude) {
      const prevExclude = await readTextIfExists(excludePath);
      snapshots.push({
        kind: 'file',
        filePath: excludePath,
        existed: prevExclude !== undefined,
        previousContent: prevExclude,
      });
    }

    for (const item of changedWrites) {
      await writeTextAtomic(item.filePath, item.nextContent);
    }
    if (!globalOnly) {
      for (const plan of skillPlans) {
        const res = await linkSkills(resolved.skills, [plan.dir], plan.mode, {
          dryRun: false,
        });
        skillResults.push(...res);
      }
    }

    // 严格顺序 3：最后更新并收缩 .git/info/exclude
    if (!globalOnly && resolved.gitExclude) {
      const res = await upsertGitExclude(resolved.projectPath, excludeEntries, { dryRun: false });
      excludeUpdated = res.updated;
    }

    // 持久化最新指纹与 Manifest
    const nextFingerprints: Record<string, string> = {};
    for (const item of prepared) {
      if (item.managedHash !== undefined) {
        nextFingerprints[item.relativePath ?? item.filePath] = item.managedHash;
      }
    }
    await writeTextAtomic(fingerprintPath, `${JSON.stringify(nextFingerprints, null, 2)}\n`);
    await saveManifest(manifestPath, nextManifest);
    if (!opts.recorder) {
      await recorder.commitIfChanged();
    }
  } catch (err) {
    await rollbackCleanupSnapshots(snapshots);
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
    excludeUpdated,
    durationMs: Date.now() - startedAt,
    deduplicatedSkills: resolved.deduplicatedSkills.map((s) => s.name),
    deduplicatedMcpServers: [...resolved.deduplicatedMcpServers],
    removedStaleItems,
    notices,
    agyPluginGuides: mcpPlan.agyPluginGuides,
    budget,
    ...(systemDriftDetected !== undefined ? { systemDriftDetected } : {}),
  };
}

/** 事务化同步单个纳管项目（带目录锁、精确 GC、预算校验、指纹冲突校验与异常回滚）。 */
export async function syncProject(
  homeDir: string,
  projectName: string,
  opts: SyncOptions = {},
): Promise<SyncReport> {
  if (opts.dryRun || opts.diff) {
    return executeSyncProject(homeDir, projectName, opts, true);
  }
  const paths = getHubPaths(homeDir);
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, () => executeSyncProject(homeDir, projectName, opts, true));
}

/** 事务化批量同步 .local/machine.yaml 中全部纳管项目（不触碰系统级主目录）。 */
export async function syncAllProjects(
  homeDir: string,
  opts: SyncOptions = {},
): Promise<SyncReport[]> {
  const paths = getHubPaths(homeDir);
  const isDry = Boolean(opts.dryRun || opts.diff);
  const run = async (): Promise<SyncReport[]> => {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const recorder = isDry
      ? undefined
      : (opts.recorder ?? new SnapshotRecorder(homeDir, 'sync-project', { scope: 'project' }));
    const innerOpts = recorder ? { ...opts, recorder } : opts;
    const reports: SyncReport[] = [];
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      reports.push(await executeSyncProject(homeDir, projectName, innerOpts, false));
    }
    if (recorder && !opts.recorder) {
      await recorder.commitIfChanged();
    }
    return reports;
  };
  if (isDry) {
    return run();
  }
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, run);
}

/** 事务化先同步系统级（System Scope），再依次同步全部纳管项目（供 `ahub sync` / `--all` 使用）。 */
export async function syncSystemAndAllProjects(
  homeDir: string,
  opts: SyncOptions = {},
): Promise<SyncAllResult> {
  const paths = getHubPaths(homeDir);
  const isDry = Boolean(opts.dryRun || opts.diff);
  const run = async (): Promise<SyncAllResult> => {
    const recorder = isDry
      ? undefined
      : (opts.recorder ?? new SnapshotRecorder(homeDir, 'sync', { scope: 'mixed' }));
    const innerOpts = recorder ? { ...opts, recorder } : opts;
    const systemReport = await executeSyncSystem(homeDir, innerOpts);
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const projectReports: SyncReport[] = [];
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      projectReports.push(await executeSyncProject(homeDir, projectName, innerOpts, false));
    }
    if (recorder && !opts.recorder) {
      await recorder.commitIfChanged();
    }
    return { systemReport, projectReports };
  };
  if (isDry) {
    return run();
  }
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, run);
}

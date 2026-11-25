import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import type { SkillLinkMode, TargetId } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { getHubPaths } from '../sot/home.js';
import { discoverHubs, loadCustomTargets, loadMachineConfig } from '../sot/loader.js';
import {
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  resolveProject,
  resolveSystem,
} from '../sot/resolver.js';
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
import {
  applyManifestDiffCleanup,
  type CleanupSnapshot,
  rollbackCleanupSnapshots,
} from './stale-cleaner.js';
import { collectExcludeEntries } from './sync-helpers.js';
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
import {
  createTargetRegistry,
  resolveProjectMcpRelPath,
  type TargetDescriptor,
  type TargetRegistry,
} from './target-registry.js';
import type { ProjectedFile, SyncNotice, SyncOptions, SyncReport } from './types.js';

export { syncGlobal, syncSystem };
export type { SyncOptions, SyncReport };

export interface SyncAllResult {
  readonly systemReport: SyncReport;
  readonly projectReports: SyncReport[];
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const rootKey = pathIdentityKey(rootDir).replace(/\/+$/, '');
  const candKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

function assertIsolatedWritesInsideProject(
  candidatePath: string,
  projectPath: string,
  isolated: boolean,
  label: string,
): void {
  if (isolated && !isInsideDir(candidatePath, projectPath)) {
    throw new AgentHubError('ISOLATION_VIOLATION', `域隔离阻断：受控隔离项目禁止向项目目录外写入 ${label} (${candidatePath} 不在 ${projectPath} 内)`, EXIT_CODES.ERROR);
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

function collectProjectSkillPlans(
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

async function executeSyncProject(
  homeDir: string,
  projectName: string,
  opts: SyncOptions,
  checkSystemDrift: boolean,
): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = opts.dryRun ?? false;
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
    };
  }

  const snapshots: CleanupSnapshot[] = [];
  const changedWrites = prepared.filter((w) => w.changed);
  const excludePath = path.join(resolved.projectPath, '.git', 'info', 'exclude');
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
  if (opts.dryRun) {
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
  const run = async (): Promise<SyncReport[]> => {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const reports: SyncReport[] = [];
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      reports.push(await executeSyncProject(homeDir, projectName, opts, false));
    }
    return reports;
  };
  if (opts.dryRun) {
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
  const run = async (): Promise<SyncAllResult> => {
    const systemReport = await executeSyncSystem(homeDir, opts);
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const projectReports: SyncReport[] = [];
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      projectReports.push(await executeSyncProject(homeDir, projectName, opts, false));
    }
    return { systemReport, projectReports };
  };
  if (opts.dryRun) {
    return run();
  }
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, run);
}

import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type HubId,
  HubIdSchema,
  type ProjectBinding,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  type DiscoveredHub,
  discoverHubs,
  getHubPaths,
  getNamedHubDir,
  type HubPaths,
  loadCustomTargets,
  loadMachineConfig,
  loadMcpRegistry,
  loadOverlayConfig,
  normalizeHubPath,
  removeBootstrapHomeIfMatches,
  resolveProject,
} from '../sot/index.js';
import {
  readLegacyMachineCompat,
  resolveLegacyProjectHub,
  serializeMachineWithLegacyHubs,
} from '../sot/legacy-machine-compat.js';
import {
  type CleanReport,
  cleanGlobalProjections,
  cleanProjectProjections,
  type GlobalCleanReport,
} from './cleaner.js';

export type HubRemoveTarget = HubId | 'all';

export interface ProjectCleanContext {
  readonly targets: TargetId[];
  readonly mcpServerNames: string[];
}

export interface RemoveHubOptions {
  readonly clean?: boolean;
  readonly dryRun?: boolean;
  readonly userHomeDir?: string;
}

export interface HubRemovedProjectReport {
  readonly name: string;
  readonly hub: HubId;
  readonly path: string;
  readonly pathExists: boolean;
  readonly cleanReport?: CleanReport;
  readonly fingerprintRemoved: boolean;
}

export interface RemoveHubResult {
  readonly target: HubRemoveTarget;
  readonly dryRun: boolean;
  readonly clean: boolean;
  readonly removedProjects: HubRemovedProjectReport[];
  readonly globalCleanReport?: GlobalCleanReport;
  readonly bootstrapRemoved: boolean;
  readonly preservedHubDirs: string[];
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function removeFingerprintFile(fpPath: string, dryRun: boolean): Promise<boolean> {
  if (!(await fileExists(fpPath))) {
    return false;
  }
  if (dryRun) {
    return true;
  }
  try {
    await unlink(fpPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function collectHubMcpCandidatePaths(
  paths: HubPaths,
  hubIds: readonly HubId[],
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
  includeSystem = false,
): Promise<string[]> {
  const candidates: string[] = [];
  if (includeSystem) {
    candidates.push(path.join(paths.systemDir, 'mcp.yaml'));
  }
  for (const hubId of hubIds) {
    const hubDir = hubMap.get(hubId)?.dir ?? getNamedHubDir(paths, hubId);
    const mcpDir = path.join(hubDir, 'mcp');
    try {
      const entries = await readdir(mcpDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))) {
          candidates.push(path.join(mcpDir, entry.name));
        }
      }
    } catch {
      // mcp 目录不存在时跳过
    }
  }
  return candidates;
}

async function collectHubMcpServerNames(
  paths: HubPaths,
  hubIds: readonly HubId[],
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
  includeSystem = false,
): Promise<Set<string>> {
  const names = new Set<string>();
  const mcpPaths = await collectHubMcpCandidatePaths(paths, hubIds, hubMap, includeSystem);
  for (const mcpPath of mcpPaths) {
    try {
      const registry = await loadMcpRegistry(mcpPath);
      for (const serverName of Object.keys(registry.servers)) {
        names.add(serverName);
      }
    } catch {
      // 忽略损坏的 MCP 配置
    }
  }
  return names;
}

/**
 * 在解绑前采集项目清理所需的完整上下文（合并 binding + overlay 目标与关联 MCP 名称）。
 * 若 Profile 已缺失导致 resolveProject 失败，则容错降级从 overlay 与 Hub MCP 池采集。
 */
export async function collectProjectCleanContext(
  homeDir: string,
  projectName: string,
  fallbackBinding?: ProjectBinding,
): Promise<ProjectCleanContext> {
  let resolvedProjectName = projectName;
  let resolvedBinding = fallbackBinding;
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath).catch(() => undefined);

  if (!resolvedBinding && machine) {
    if (machine.projects[projectName]) {
      resolvedBinding = machine.projects[projectName];
    } else {
      const targetKey = pathIdentityKey(normalizeHubPath(projectName));
      const matched = Object.entries(machine.projects).filter(
        ([, binding]) => binding.path && pathIdentityKey(binding.path) === targetKey,
      );
      if (matched.length === 1 && matched[0]) {
        resolvedProjectName = matched[0][0];
        resolvedBinding = matched[0][1];
      }
    }
  }

  try {
    const resolved = await resolveProject(homeDir, resolvedProjectName);
    const targets = Array.from(
      new Set<TargetId>([...(resolvedBinding?.targets ?? []), ...resolved.targets]),
    );
    return {
      targets,
      mcpServerNames: Object.keys(resolved.mcpServers),
    };
  } catch {
    const hubMap = await discoverHubs(paths);
    const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
    const targetSet = new Set<TargetId>(resolvedBinding?.targets ?? [...DEFAULT_TARGETS]);
    const hub: HubId = await resolveLegacyProjectHub(
      resolvedProjectName,
      resolvedBinding?.profile ?? 'default',
      legacyCompat,
      hubMap,
    );
    const hubDir = hubMap.get(hub)?.dir ?? getNamedHubDir(paths, hub);

    try {
      const overlayYamlPath = path.join(hubDir, 'overlays', resolvedProjectName, 'overlay.yaml');
      if ((await readTextIfExists(overlayYamlPath)) !== undefined) {
        const overlay = await loadOverlayConfig(overlayYamlPath);
        for (const t of overlay.targets ?? []) {
          targetSet.add(t);
        }
      }
    } catch {
      // overlay 读取失败时保持已有 targets
    }

    const mcpNames = await collectHubMcpServerNames(paths, [hub], hubMap, false);

    return {
      targets: Array.from(targetSet),
      mcpServerNames: Array.from(mcpNames),
    };
  }
}

/**
 * 按命名配置库 ID（`<hub-id>` 或 `all`）批量解绑关联项目，并可选安全清理项目与全局投影、
 * 残留指纹及指向当前 homeDir 的 bootstrap.json（绝不删除 SoT 源码目录）。
 */
export async function removeHub(
  homeDir: string,
  target: HubRemoveTarget,
  opts: RemoveHubOptions = {},
): Promise<RemoveHubResult> {
  if (target !== 'all' && !HubIdSchema.safeParse(target).success) {
    throw new AgentHubError(
      'INVALID_HUB_TARGET',
      `无效的 Hub 目标 "${String(target)}"`,
      EXIT_CODES.USAGE,
    );
  }

  const clean = opts.clean ?? false;
  const dryRun = opts.dryRun ?? false;
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
  const hubMap = await discoverHubs(paths);
  const customTargets = await loadCustomTargets(homeDir);

  const projectHubById = new Map<string, HubId>();
  for (const [name, binding] of Object.entries(machine.projects)) {
    projectHubById.set(
      name,
      await resolveLegacyProjectHub(name, binding.profile, legacyCompat, hubMap),
    );
  }

  const allKnownHubIds = new Set<HubId>([...hubMap.keys(), ...projectHubById.values()]);

  if (target !== 'all' && !allKnownHubIds.has(target)) {
    throw new AgentHubError('INVALID_HUB_TARGET', `未找到命名配置库 "${target}"`, EXIT_CODES.USAGE);
  }

  const hubsToRemove: HubId[] = target === 'all' ? Array.from(allKnownHubIds).sort() : [target];
  const hubsToKeep: HubId[] = Array.from(allKnownHubIds)
    .filter((h) => !hubsToRemove.includes(h))
    .sort();

  const matchingProjects = Object.entries(machine.projects)
    .filter(([name]) => {
      const projectHub = projectHubById.get(name);
      return projectHub !== undefined && hubsToRemove.includes(projectHub);
    })
    .sort(([a], [b]) => a.localeCompare(b));

  const remainingProjects = { ...machine.projects };
  const removedProjects: HubRemovedProjectReport[] = [];
  const extraGlobalTargets = new Set<TargetId>();

  for (const [name, binding] of matchingProjects) {
    const hasDir = Boolean(binding.path) && (await dirExists(binding.path));
    let cleanReport: CleanReport | undefined;
    let fingerprintRemoved = false;

    if (clean && hasDir) {
      const ctx = await collectProjectCleanContext(homeDir, name, binding);
      for (const t of ctx.targets) {
        extraGlobalTargets.add(t);
      }
      cleanReport = await cleanProjectProjections(
        binding.path,
        ctx.targets,
        customTargets.targets,
        {
          mcpServerNames: ctx.mcpServerNames,
          homeDir,
          projectName: name,
          dryRun,
        },
      );
      fingerprintRemoved = cleanReport.fingerprintRemoved ?? false;
    } else {
      for (const t of binding.targets) {
        extraGlobalTargets.add(t);
      }
      const fpPath = path.join(paths.stateDir, 'fingerprints', `${name}.json`);
      fingerprintRemoved = await removeFingerprintFile(fpPath, dryRun);
    }

    if (!dryRun) {
      delete remainingProjects[name];
    }

    removedProjects.push({
      name,
      hub: projectHubById.get(name) ?? 'default',
      path: binding.path,
      pathExists: hasDir,
      ...(cleanReport ? { cleanReport } : {}),
      fingerprintRemoved,
    });
  }

  if (!dryRun && matchingProjects.length > 0) {
    await writeTextAtomic(
      paths.machineConfigPath,
      serializeMachineWithLegacyHubs(
        {
          ...machine,
          projects: remainingProjects,
        },
        legacyCompat.projectHubs,
      ),
    );
  }

  let globalCleanReport: GlobalCleanReport | undefined;
  let bootstrapRemoved = false;

  if (clean) {
    const hubSkillRoots = hubsToRemove.map((h) =>
      path.join(hubMap.get(h)?.dir ?? getNamedHubDir(paths, h), 'skills'),
    );
    const removeMcpNames = await collectHubMcpServerNames(
      paths,
      hubsToRemove,
      hubMap,
      target === 'all',
    );
    const keepMcpNames = await collectHubMcpServerNames(
      paths,
      hubsToKeep,
      hubMap,
      target !== 'all',
    );
    const exclusiveGlobalMcp = Array.from(removeMcpNames).filter((name) => !keepMcpNames.has(name));

    const effectiveGlobalTargets = Array.from(
      new Set<TargetId>([...machine.global_targets, ...extraGlobalTargets]),
    );

    const globalFingerprintPath =
      target === 'all' ? path.join(paths.stateDir, 'fingerprints', '__global__.json') : undefined;

    globalCleanReport = await cleanGlobalProjections({
      hubSkillRoots,
      targets: effectiveGlobalTargets,
      mcpServerNames: exclusiveGlobalMcp,
      customTargets: customTargets.targets,
      userHomeDir: opts.userHomeDir,
      globalFingerprintPath,
      dryRun,
    });

    if (target === 'all') {
      bootstrapRemoved = await removeBootstrapHomeIfMatches(homeDir, { dryRun });
    }
  }

  const preservedHubDirs = hubsToRemove.map((h) => hubMap.get(h)?.dir ?? getNamedHubDir(paths, h));

  return {
    target,
    dryRun,
    clean,
    removedProjects,
    ...(globalCleanReport ? { globalCleanReport } : {}),
    bootstrapRemoved,
    preservedHubDirs,
  };
}

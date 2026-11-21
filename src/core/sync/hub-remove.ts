import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type HubKind,
  type ProjectBinding,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  getHubPaths,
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
  type CleanReport,
  cleanGlobalProjections,
  cleanProjectProjections,
  type GlobalCleanReport,
} from './cleaner.js';

export type HubRemoveTarget = HubKind | 'all';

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
  readonly hub: HubKind;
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
  hubs: readonly HubKind[],
): Promise<string[]> {
  const candidates: string[] = [];
  for (const hub of hubs) {
    if (hub === 'personal') {
      candidates.push(path.join(paths.personalDir, 'global', 'mcp.yaml'));
    }
    const hubDir = hub === 'personal' ? paths.personalDir : paths.companyDir;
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
  hubs: readonly HubKind[],
): Promise<Set<string>> {
  const names = new Set<string>();
  const mcpPaths = await collectHubMcpCandidatePaths(paths, hubs);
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
  if (!resolvedBinding) {
    try {
      const paths = getHubPaths(homeDir);
      const machine = await loadMachineConfig(paths.machineConfigPath);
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
    } catch {
      // 忽略无法读取 machine.local.yaml 的情况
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
    const paths = getHubPaths(homeDir);
    const targetSet = new Set<TargetId>(resolvedBinding?.targets ?? [...DEFAULT_TARGETS]);
    const hub: HubKind = resolvedBinding?.hub ?? 'personal';
    const hubDir = hub === 'personal' ? paths.personalDir : paths.companyDir;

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

    const hubsToScan: HubKind[] = hub === 'company' ? ['personal', 'company'] : ['personal'];
    const mcpNames = await collectHubMcpServerNames(paths, hubsToScan);

    return {
      targets: Array.from(targetSet),
      mcpServerNames: Array.from(mcpNames),
    };
  }
}

/**
 * 按 Hub（personal | company | all）批量解绑关联项目，并可选安全清理项目与全局投影、
 * 残留指纹及指向当前 homeDir 的 bootstrap.json（绝不删除 SoT 源码目录）。
 */
export async function removeHub(
  homeDir: string,
  target: HubRemoveTarget,
  opts: RemoveHubOptions = {},
): Promise<RemoveHubResult> {
  if (target !== 'personal' && target !== 'company' && target !== 'all') {
    throw new AgentHubError(
      'INVALID_HUB_TARGET',
      `无效的 Hub 目标 "${String(target)}"，仅支持 personal | company | all`,
      EXIT_CODES.USAGE,
    );
  }

  const clean = opts.clean ?? false;
  const dryRun = opts.dryRun ?? false;
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const customTargets = await loadCustomTargets(homeDir);

  const hubsToRemove: HubKind[] = target === 'all' ? ['personal', 'company'] : [target];
  const hubsToKeep: HubKind[] = (['personal', 'company'] as const).filter(
    (h) => !hubsToRemove.includes(h),
  );

  const matchingProjects = Object.entries(machine.projects)
    .filter(([, binding]) => hubsToRemove.includes(binding.hub))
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
      hub: binding.hub,
      path: binding.path,
      pathExists: hasDir,
      ...(cleanReport ? { cleanReport } : {}),
      fingerprintRemoved,
    });
  }

  if (!dryRun && matchingProjects.length > 0) {
    await writeTextAtomic(
      paths.machineConfigPath,
      stringifyYaml({
        ...machine,
        projects: remainingProjects,
      }),
    );
  }

  let globalCleanReport: GlobalCleanReport | undefined;
  let bootstrapRemoved = false;

  if (clean) {
    const hubSkillRoots = hubsToRemove.map((h) =>
      path.join(h === 'personal' ? paths.personalDir : paths.companyDir, 'skills'),
    );
    const removeMcpNames = await collectHubMcpServerNames(paths, hubsToRemove);
    const keepMcpNames = await collectHubMcpServerNames(paths, hubsToKeep);
    const exclusiveGlobalMcp = Array.from(removeMcpNames).filter((name) => !keepMcpNames.has(name));

    const configuredGlobalTargets = Array.isArray(machine.targets)
      ? machine.targets
      : machine.targets.global;
    const effectiveGlobalTargets = Array.from(
      new Set<TargetId>([...configuredGlobalTargets, ...extraGlobalTargets]),
    );

    const globalFingerprintPath =
      target === 'personal' || target === 'all'
        ? path.join(paths.stateDir, 'fingerprints', '__global__.json')
        : undefined;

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

  const preservedHubDirs = hubsToRemove.map((h) =>
    h === 'personal' ? paths.personalDir : paths.companyDir,
  );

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

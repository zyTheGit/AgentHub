import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type {
  HubId,
  MachineConfig,
  McpServerConfig,
  ProjectBinding,
  TargetId,
} from '../../schema/index.js';
import { buildAgyProjectPluginId, createTargetRegistry } from '../sync/target-registry.js';
import { getHubPaths, getNamedHubDir } from './home.js';
import {
  readLegacyMachineCompat,
  resolveLegacyProjectHub,
  serializeMachineWithLegacyHubs,
} from './legacy-machine-compat.js';
import { discoverHubs, loadCustomTargets, loadMachineConfig, loadOverlayConfig } from './loader.js';
import { resolveProject, resolveSystem } from './resolver.js';

/** 已启用 MCP 中缺失的环境变量占位符条目 */
export interface MissingMcpEnvVar {
  readonly name: string;
  readonly serverName: string;
  readonly scope: 'system' | 'project';
  readonly projectName?: string;
}

export interface DetachHubOptions {
  readonly dryRun?: boolean;
}

/** 解绑涉及的单个项目元数据 */
export interface DetachedHubProject {
  readonly name: string;
  readonly path: string;
  readonly pathExists: boolean;
  readonly profile: string;
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
  readonly agyPluginId: string;
}

/** 提醒用户手动清理 AGY 本机 Workspace Plugin variables 授权状态的条目 */
export interface AgyPluginCleanupReminder {
  readonly projectName: string;
  readonly pluginId: string;
  readonly pluginRelDir: string;
}

/** 按 Hub 批量解绑底层清理结果清单 */
export interface DetachHubResult {
  readonly homeDir: string;
  readonly hubId: HubId;
  readonly isolated: boolean;
  readonly dryRun: boolean;
  readonly detachedProjects: DetachedHubProject[];
  readonly remainingProjects: string[];
  readonly machineConfigUpdated: boolean;
  readonly removedFingerprints: string[];
  readonly removedManifests: string[];
  readonly agyPluginReminders: AgyPluginCleanupReminder[];
  readonly preservedHubDir: string;
}

const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

async function pathStatKind(targetPath: string): Promise<'dir' | 'file' | 'none'> {
  try {
    const st = await stat(targetPath);
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'none';
  } catch {
    return 'none';
  }
}

async function safeUnlink(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function extractEnvVarsFromServer(cfg: McpServerConfig): string[] {
  const found = new Set<string>();
  const scan = (val: string | undefined): void => {
    if (!val) {
      return;
    }
    ENV_PLACEHOLDER_RE.lastIndex = 0;
    for (let m = ENV_PLACEHOLDER_RE.exec(val); m !== null; m = ENV_PLACEHOLDER_RE.exec(val)) {
      if (m[1]) {
        found.add(m[1]);
      }
    }
  };
  scan(cfg.command);
  scan(cfg.cwd);
  scan(cfg.url);
  for (const arg of cfg.args ?? []) {
    scan(arg);
  }
  for (const v of Object.values(cfg.env ?? {})) {
    scan(v);
  }
  for (const v of Object.values(cfg.headers ?? {})) {
    scan(v);
  }
  return Array.from(found).sort((a, b) => a.localeCompare(b));
}

/**
 * 扫描系统级与已注册项目中所有已启用 MCP Server 的 `${ENV_VAR}` 占位符，返回当前环境缺失列表。
 */
export async function collectMissingMcpEnvVars(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MissingMcpEnvVar[]> {
  const paths = getHubPaths(homeDir);
  const results: MissingMcpEnvVar[] = [];
  const seen = new Set<string>();

  const recordServers = (
    servers: Record<string, McpServerConfig>,
    scope: 'system' | 'project',
    projectName?: string,
  ): void => {
    for (const [serverName, cfg] of Object.entries(servers)) {
      if (cfg.enabled === false) {
        continue;
      }
      for (const varName of extractEnvVarsFromServer(cfg)) {
        const val = env[varName];
        if (val !== undefined && val !== '') {
          continue;
        }
        const key = `${scope}|${projectName ?? ''}|${serverName}|${varName}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            name: varName,
            serverName,
            scope,
            ...(projectName ? { projectName } : {}),
          });
        }
      }
    }
  };

  try {
    const sys = await resolveSystem(paths.homeDir);
    recordServers(sys.mcpServers, 'system');
  } catch {
    // 系统级配置尚未就绪时跳过
  }

  try {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      try {
        const resolved = await resolveProject(paths.homeDir, projectName);
        recordServers(resolved.mcpServers, 'project', projectName);
      } catch {
        // 个别项目缺失 profile 或外部库未挂载时不阻断 env 汇总
      }
    }
  } catch {
    // machine.yaml 尚未生成时跳过
  }

  return results.sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.scope.localeCompare(b.scope) ||
      (a.projectName ?? '').localeCompare(b.projectName ?? '') ||
      a.serverName.localeCompare(b.serverName),
  );
}

async function listOverlayDirNames(hubDir: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(hubDir, 'overlays'), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function cleanStateJsonByNames(
  dirPath: string,
  names: ReadonlySet<string>,
  dryRun: boolean,
): Promise<string[]> {
  const removed: string[] = [];
  if ((await pathStatKind(dirPath)) !== 'dir') {
    return removed;
  }
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    const baseName = entry.name.slice(0, -'.json'.length);
    if (!names.has(baseName)) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (dryRun || (await safeUnlink(full))) {
      removed.push(full.replace(/\\/g, '/'));
    }
  }
  return removed;
}

async function resolveProjectTargetsWithOverlay(
  hubDir: string,
  projectName: string,
  bindingTargets: readonly TargetId[],
): Promise<TargetId[]> {
  const targetSet = new Set<TargetId>(bindingTargets);
  const overlayYamlPath = path.join(hubDir, 'overlays', projectName, 'overlay.yaml');
  try {
    if ((await readTextIfExists(overlayYamlPath)) !== undefined) {
      const overlay = await loadOverlayConfig(overlayYamlPath);
      for (const t of overlay.targets ?? []) {
        targetSet.add(t);
      }
    }
  } catch {
    // overlay 缺失或损坏时沿用 machine.yaml 中的 targets
  }
  return Array.from(targetSet);
}

/**
 * 按命名配置库 ID 批量解绑底层函数：
 * 清理 `.local/machine.yaml` 中的关联项目及 `.local/state/{fingerprints,manifests}/` 状态文件。
 */
export async function detachNamedHub(
  homeDir: string,
  hubId: HubId,
  opts: DetachHubOptions = {},
): Promise<DetachHubResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
  const hubMap = await discoverHubs(paths);
  const customTargets = await loadCustomTargets(paths.homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets });

  const discovered = hubMap.get(hubId);
  const hubDir = discovered?.dir ?? getNamedHubDir(paths, hubId);
  const isolated = discovered?.manifest.isolated ?? false;

  const detachedProjects: DetachedHubProject[] = [];
  const remainingProjects: Record<string, ProjectBinding> = {};
  const hubProjectNames = new Set<string>(await listOverlayDirNames(hubDir));

  for (const [name, binding] of Object.entries(machine.projects).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const projectHub = await resolveLegacyProjectHub(name, binding.profile, legacyCompat, hubMap);
    if (projectHub === hubId) {
      hubProjectNames.add(name);
      const mergedTargets = await resolveProjectTargetsWithOverlay(hubDir, name, binding.targets);
      detachedProjects.push({
        name,
        path: binding.path,
        pathExists: Boolean(binding.path) && (await pathStatKind(binding.path)) === 'dir',
        profile: binding.profile,
        targets: mergedTargets,
        gitExclude: binding.git_exclude,
        agyPluginId: buildAgyProjectPluginId(hubId, name),
      });
    } else {
      remainingProjects[name] = binding;
    }
  }

  const machineConfigUpdated = detachedProjects.length > 0;
  if (!dryRun && machineConfigUpdated) {
    const nextMachine: MachineConfig = {
      ...machine,
      projects: remainingProjects,
    };
    await writeTextAtomic(
      paths.machineConfigPath,
      serializeMachineWithLegacyHubs(nextMachine, legacyCompat.projectHubs),
    );
  }

  const removedFingerprints = await cleanStateJsonByNames(
    path.join(paths.stateDir, 'fingerprints'),
    hubProjectNames,
    dryRun,
  );
  const removedManifests = await cleanStateJsonByNames(
    path.join(paths.stateDir, 'manifests'),
    hubProjectNames,
    dryRun,
  );

  const agyPluginReminders: AgyPluginCleanupReminder[] = [];
  for (const proj of detachedProjects) {
    const hasAgyPlugin = registry
      .resolveMany(proj.targets)
      .some((t) => t.project.mcp?.strategy === 'workspace-plugin');
    if (hasAgyPlugin) {
      agyPluginReminders.push({
        projectName: proj.name,
        pluginId: proj.agyPluginId,
        pluginRelDir: `.agents/plugins/${proj.agyPluginId}`,
      });
    }
  }

  return {
    homeDir: paths.homeDir,
    hubId,
    isolated,
    dryRun,
    detachedProjects,
    remainingProjects: Object.keys(remainingProjects).sort((a, b) => a.localeCompare(b)),
    machineConfigUpdated,
    removedFingerprints,
    removedManifests,
    agyPluginReminders,
    preservedHubDir: hubDir,
  };
}

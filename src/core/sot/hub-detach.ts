import { readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type {
  MachineConfig,
  McpServerConfig,
  ProjectBinding,
  TargetId,
} from '../../schema/index.js';
import { buildAgyProjectPluginId, createTargetRegistry } from '../sync/target-registry.js';
import { getHubPaths, normalizeHubPath } from './home.js';
import { loadCustomTargets, loadMachineConfig, loadOverlayConfig } from './loader.js';
import { resolveProject, resolveSystem } from './resolver.js';

/** 已启用 MCP 中缺失的环境变量占位符条目 */
export interface MissingMcpEnvVar {
  readonly name: string;
  readonly serverName: string;
  readonly scope: 'system' | 'project';
  readonly projectName?: string;
}

export interface DetachCompanyHubOptions {
  readonly dryRun?: boolean;
}

/** 离职卸载涉及的单个公司项目元数据（供 CLI / sync-engine 清理投影衔接） */
export interface DetachedCompanyProject {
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

/** 离职一键卸载公司域底层清理结果清单 */
export interface DetachCompanyHubResult {
  readonly homeDir: string;
  readonly dryRun: boolean;
  readonly detachedProjects: DetachedCompanyProject[];
  readonly remainingPersonalProjects: string[];
  readonly machineConfigUpdated: boolean;
  readonly removedFingerprints: string[];
  readonly removedManifests: string[];
  readonly removedHarvestedFiles: string[];
  readonly prunedHarvestedFiles: Array<{ filePath: string; removedEvents: number }>;
  readonly removedPendingCards: Array<{ id: string; filePath: string; title?: string }>;
  readonly agyPluginReminders: AgyPluginCleanupReminder[];
  readonly preservedCompanyHubDir: string;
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

function isSubOrEqualPath(candidate: string, parent: string): boolean {
  const c = pathIdentityKey(candidate).replace(/\/+$/, '');
  const p = pathIdentityKey(parent).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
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
        // 个别项目缺失 profile 或 company 未挂载时不阻断 env 汇总
      }
    }
  } catch {
    // machine.local.yaml 尚未生成时跳过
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
  for (const name of Array.from(names).sort((a, b) => a.localeCompare(b))) {
    const filePath = path.join(dirPath, `${name}.json`);
    if ((await pathStatKind(filePath)) === 'file' && (dryRun || (await safeUnlink(filePath)))) {
      removed.push(normalizeHubPath(filePath));
    }
  }
  return removed;
}

async function cleanCompanyHarvested(
  stateDir: string,
  companyProjectNames: ReadonlySet<string>,
  matchesCompanyPath: (candidate?: string) => boolean,
  dryRun: boolean,
): Promise<{
  removedHarvestedFiles: string[];
  prunedHarvestedFiles: Array<{ filePath: string; removedEvents: number }>;
}> {
  const removedHarvestedFiles: string[] = [];
  const prunedHarvestedFiles: Array<{ filePath: string; removedEvents: number }> = [];
  const harvestedDir = path.join(stateDir, 'harvested');

  if ((await pathStatKind(harvestedDir)) === 'dir') {
    const entries = (await readdir(harvestedDir)).filter((f) => f.endsWith('.json')).sort();
    for (const fileName of entries) {
      const filePath = path.join(harvestedDir, fileName);
      const raw = await readTextIfExists(filePath);
      if (!raw) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) {
        continue;
      }
      const kept: unknown[] = [];
      let removedCount = 0;
      for (const item of parsed) {
        const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
        const proj = typeof rec.project === 'string' ? rec.project : '';
        const cwd = typeof rec.cwd === 'string' ? rec.cwd : undefined;
        const file = typeof rec.file === 'string' ? rec.file : undefined;
        if (companyProjectNames.has(proj) || matchesCompanyPath(cwd) || matchesCompanyPath(file)) {
          removedCount += 1;
        } else {
          kept.push(item);
        }
      }
      if (removedCount === 0) {
        continue;
      }
      if (kept.length === 0) {
        if (dryRun || (await safeUnlink(filePath))) {
          removedHarvestedFiles.push(normalizeHubPath(filePath));
        }
      } else {
        if (!dryRun) {
          await writeTextAtomic(filePath, `${JSON.stringify(kept, null, 2)}\n`);
        }
        prunedHarvestedFiles.push({
          filePath: normalizeHubPath(filePath),
          removedEvents: removedCount,
        });
      }
    }
  }

  const cursorPath = path.join(stateDir, 'harvest-cursors.json');
  const rawCursors = await readTextIfExists(cursorPath);
  if (rawCursors && !dryRun) {
    try {
      const parsed = JSON.parse(rawCursors) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const next: Record<string, unknown> = {};
        let changed = false;
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (matchesCompanyPath(k)) {
            changed = true;
          } else {
            next[k] = v;
          }
        }
        if (changed) {
          await writeTextAtomic(cursorPath, `${JSON.stringify(next, null, 2)}\n`);
        }
      }
    } catch {
      // 忽略损坏的游标文件
    }
  }

  return { removedHarvestedFiles, prunedHarvestedFiles };
}

async function cleanCompanyPendingCards(
  pendingDir: string,
  matchesCompanyPath: (candidate?: string) => boolean,
  dryRun: boolean,
): Promise<Array<{ id: string; filePath: string; title?: string }>> {
  const removed: Array<{ id: string; filePath: string; title?: string }> = [];
  if ((await pathStatKind(pendingDir)) !== 'dir') {
    return removed;
  }
  const entries = (await readdir(pendingDir))
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.json'))
    .sort();
  for (const fileName of entries) {
    const filePath = path.join(pendingDir, fileName);
    const raw = await readTextIfExists(filePath);
    if (!raw) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = fileName.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const sourceCwd = typeof rec.source_cwd === 'string' ? rec.source_cwd : undefined;
    const suggestedProfile = typeof rec.suggested_profile === 'string' ? rec.suggested_profile : '';
    const isCompanyCard =
      rec.suggested_hub === 'company' ||
      matchesCompanyPath(sourceCwd) ||
      suggestedProfile.startsWith('company:') ||
      suggestedProfile.startsWith('company-');
    if (!isCompanyCard) {
      continue;
    }
    const id =
      typeof rec.id === 'string' && rec.id.trim() !== ''
        ? rec.id.trim()
        : fileName.replace(/\.(yaml|yml|json)$/i, '');
    const title =
      typeof rec.title === 'string' && rec.title.trim() !== '' ? rec.title.trim() : undefined;
    if (dryRun || (await safeUnlink(filePath))) {
      removed.push({ id, filePath: normalizeHubPath(filePath), ...(title ? { title } : {}) });
    }
  }
  return removed;
}

async function resolveProjectTargetsWithOverlay(
  companyDir: string,
  projectName: string,
  bindingTargets: readonly TargetId[],
): Promise<TargetId[]> {
  const targetSet = new Set<TargetId>(bindingTargets);
  const overlayYamlPath = path.join(companyDir, 'overlays', projectName, 'overlay.yaml');
  try {
    if ((await readTextIfExists(overlayYamlPath)) !== undefined) {
      const overlay = await loadOverlayConfig(overlayYamlPath);
      for (const t of overlay.targets ?? []) {
        targetSet.add(t);
      }
    }
  } catch {
    // overlay 缺失或损坏时沿用 machine.local.yaml 中的 targets
  }
  return Array.from(targetSet);
}

/**
 * 离职一键卸载公司域底层函数：
 * 清理 `machine.local.yaml` 中的 company 项目与 hub 引用，以及
 * `.local/state/{fingerprints,manifests,harvested}/` 和 `.local/pending/` 中的 company 域数据。
 * 返回完整影响清单供 CLI 与 `sync-engine` 衔接执行项目投影与系统级审计清理。
 */
export async function detachCompanyHub(
  homeDir: string,
  opts: DetachCompanyHubOptions = {},
): Promise<DetachCompanyHubResult> {
  const dryRun = Boolean(opts.dryRun);
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const customTargets = await loadCustomTargets(paths.homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets });

  const detachedProjects: DetachedCompanyProject[] = [];
  const remainingProjects: Record<string, ProjectBinding> = {};
  const companyProjectNames = new Set<string>(await listOverlayDirNames(paths.companyDir));
  const companyPathRoots: string[] = [paths.companyDir];

  for (const [name, binding] of Object.entries(machine.projects).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (binding.hub === 'company') {
      companyProjectNames.add(name);
      if (binding.path) {
        companyPathRoots.push(binding.path);
      }
      const mergedTargets = await resolveProjectTargetsWithOverlay(
        paths.companyDir,
        name,
        binding.targets,
      );
      detachedProjects.push({
        name,
        path: binding.path,
        pathExists: Boolean(binding.path) && (await pathStatKind(binding.path)) === 'dir',
        profile: binding.profile,
        targets: mergedTargets,
        gitExclude: binding.git_exclude,
        agyPluginId: buildAgyProjectPluginId('company', name),
      });
    } else {
      remainingProjects[name] = binding;
    }
  }

  const matchesCompanyPath = (candidate?: string): boolean =>
    Boolean(candidate && companyPathRoots.some((root) => isSubOrEqualPath(candidate, root)));

  const machineConfigUpdated = detachedProjects.length > 0 || machine.hubs.company !== undefined;
  if (!dryRun && machineConfigUpdated) {
    const nextMachine: MachineConfig = {
      ...machine,
      hubs: { personal: machine.hubs.personal },
      projects: remainingProjects,
    };
    await writeTextAtomic(paths.machineConfigPath, stringifyYaml(nextMachine));
  }

  const removedFingerprints = await cleanStateJsonByNames(
    path.join(paths.stateDir, 'fingerprints'),
    companyProjectNames,
    dryRun,
  );
  const removedManifests = await cleanStateJsonByNames(
    path.join(paths.stateDir, 'manifests'),
    companyProjectNames,
    dryRun,
  );
  const { removedHarvestedFiles, prunedHarvestedFiles } = await cleanCompanyHarvested(
    paths.stateDir,
    companyProjectNames,
    matchesCompanyPath,
    dryRun,
  );
  const removedPendingCards = await cleanCompanyPendingCards(
    paths.pendingDir,
    matchesCompanyPath,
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
    dryRun,
    detachedProjects,
    remainingPersonalProjects: Object.keys(remainingProjects).sort((a, b) => a.localeCompare(b)),
    machineConfigUpdated,
    removedFingerprints,
    removedManifests,
    removedHarvestedFiles,
    prunedHarvestedFiles,
    removedPendingCards,
    agyPluginReminders,
    preservedCompanyHubDir: paths.companyDir,
  };
}

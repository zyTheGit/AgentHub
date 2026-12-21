import { readdir, stat } from 'node:fs/promises';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type MachineConfig,
  type McpServerConfig,
  type ProjectBinding,
  type ProjectOverrideConfig,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import {
  getHubPaths,
  type HubPaths,
  normalizeHubPath,
  resolveHubHome,
  saveBootstrapHome,
} from './home.js';
import { loadMachineConfig, loadMcpRegistry, loadProjectOverride } from './loader.js';
import { resolveProject, resolveSystem } from './resolver.js';

/** 已启用 MCP 中缺失的环境变量占位符条目 */
export interface MissingMcpEnvVar {
  readonly name: string;
  readonly serverName: string;
  readonly scope: 'system' | 'project';
  readonly projectName?: string;
}

export interface RestoreHubOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface HubRestoreResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly projectCount: number;
  /** 本次从 `projects/*.yaml` 新建或补齐缺失字段的本机绑定名称 */
  readonly rebuiltBindings: string[];
  readonly missingProjectPaths: Array<{ name: string; path: string }>;
  readonly missingEnvVars: MissingMcpEnvVar[];
  readonly bootstrapPath: string;
}

const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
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
 * 扫描系统级（`<home>/config.yaml` + `mcp.yaml`）与已注册项目/profile 引用的 MCP Server
 * 中的 `${ENV_VAR}` 占位符，返回当前环境缺失列表。
 */
export async function collectMissingMcpEnvVars(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MissingMcpEnvVar[]> {
  const paths = getHubPaths(homeDir);
  const results: MissingMcpEnvVar[] = [];
  const seen = new Set<string>();
  const coveredServerNames = new Set<string>();

  const recordServers = (
    servers: Record<string, McpServerConfig>,
    scope: 'system' | 'project',
    projectName?: string,
  ): void => {
    for (const [serverName, cfg] of Object.entries(servers)) {
      coveredServerNames.add(serverName);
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
    // 全局配置尚未就绪时跳过
  }

  try {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      try {
        const resolved = await resolveProject(paths.homeDir, projectName);
        recordServers(resolved.mcpServers, 'project', projectName);
      } catch {
        // 个别项目缺失 profile 时跳过，不阻断 env 汇总
      }
    }
  } catch {
    // machine.yaml 尚未生成时跳过
  }

  // 根 `mcp.yaml` 中尚未被 system/project 引用覆盖的服务器也纳入系统级检查
  try {
    const registry = await loadMcpRegistry(paths.mcpPath);
    const remaining: Record<string, McpServerConfig> = {};
    for (const [serverName, cfg] of Object.entries(registry.servers)) {
      if (!coveredServerNames.has(serverName)) {
        remaining[serverName] = cfg;
      }
    }
    recordServers(remaining, 'system');
  } catch {
    // 根 mcp.yaml 缺失或损坏时跳过
  }

  return results.sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.scope.localeCompare(b.scope) ||
      (a.projectName ?? '').localeCompare(b.projectName ?? '') ||
      a.serverName.localeCompare(b.serverName),
  );
}

/** 读取既有 machine.yaml 原始 projects 各条目显式声明的字段集合（用于区分缺失字段与显式默认值）。 */
async function readRawMachineProjectKeys(
  machineConfigPath: string,
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  const raw = await readTextIfExists(machineConfigPath);
  if (raw === undefined || raw.trim() === '') {
    return result;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return result;
  }
  const projects = (parsed as { projects?: unknown }).projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) {
    return result;
  }
  for (const [name, entry] of Object.entries(projects as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      result.set(name, new Set());
      continue;
    }
    result.set(name, new Set(Object.keys(entry)));
  }
  return result;
}

function fallbackTargets(
  override: ProjectOverrideConfig,
  globalTargets: readonly TargetId[],
): TargetId[] {
  if (override.targets) {
    return [...override.targets];
  }
  return globalTargets.length > 0 ? [...globalTargets] : [...DEFAULT_TARGETS];
}

function buildNewBinding(
  override: ProjectOverrideConfig,
  globalTargets: readonly TargetId[],
): ProjectBinding {
  return {
    path: '',
    profile: override.profile ?? 'default',
    targets: fallbackTargets(override, globalTargets),
    git_exclude: override.git_exclude ?? false,
  };
}

function completeExistingBinding(
  binding: ProjectBinding,
  override: ProjectOverrideConfig,
  globalTargets: readonly TargetId[],
  rawKeys: ReadonlySet<string>,
): { readonly binding: ProjectBinding; readonly changed: boolean } {
  let next: ProjectBinding = binding;
  let changed = false;

  if (!rawKeys.has('profile')) {
    next = { ...next, profile: override.profile ?? 'default' };
    changed = true;
  }
  if (!rawKeys.has('targets')) {
    next = { ...next, targets: fallbackTargets(override, globalTargets) };
    changed = true;
  }
  if (!rawKeys.has('git_exclude')) {
    next = { ...next, git_exclude: override.git_exclude ?? false };
    changed = true;
  }
  return { binding: next, changed };
}

/**
 * 新机克隆扁平中心库后重建 `.local/machine.yaml`：
 * - 缺失 machine 时生成默认本机映射，已有则保留其 global_targets / skill_link_mode / 已有绑定与 path；
 * - 扫描 `projects/<name>.yaml`，为缺失项目创建绑定并为既有绑定补齐缺失字段（不覆盖本机已有 path/targets）；
 * - 检查缺失的项目物理路径与缺失的 MCP `${ENV_VAR}` 占位符，并写入 bootstrap.json。
 */
export async function restoreHub(options: RestoreHubOptions = {}): Promise<HubRestoreResult> {
  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const paths = getHubPaths(homeDir);

  const hasConfigFile = (await readTextIfExists(paths.configPath)) !== undefined;
  const hasProfilesDir = await dirExists(paths.profilesDir);
  const hasProjectsDir = await dirExists(paths.projectsDir);
  if (!hasConfigFile && !hasProfilesDir && !hasProjectsDir) {
    throw new AgentHubError(
      'HUB_NOT_FOUND',
      `还原失败：${paths.homeDir} 下未找到扁平 Global Home 配置（config.yaml、profiles/ 或 projects/）`,
      2,
      {
        hint: '请确认该目录为扁平 Global Home（含 config.yaml 或 projects/），或先运行 "ahub init --global" 初始化骨架',
      },
    );
  }

  const existingText = await readTextIfExists(paths.machineConfigPath);
  const existingMachine =
    existingText !== undefined && existingText.trim() !== ''
      ? await loadMachineConfig(paths.machineConfigPath)
      : undefined;
  const rawProjectKeys = existingMachine
    ? await readRawMachineProjectKeys(paths.machineConfigPath)
    : new Map<string, Set<string>>();

  const globalTargets = existingMachine
    ? [...existingMachine.global_targets]
    : [...DEFAULT_TARGETS];
  const mergedProjects: Record<string, ProjectBinding> = {
    ...(existingMachine?.projects ?? {}),
  };
  const rebuiltBindings: string[] = [];

  let projectEntries: Array<{ name: string; isFile: () => boolean }> = [];
  try {
    projectEntries = (await readdir(paths.projectsDir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({ name: entry.name, isFile: () => entry.isFile() }));
  } catch {
    projectEntries = [];
  }

  for (const entry of projectEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.yaml')) {
      continue;
    }
    const projectName = entry.name.slice(0, -'.yaml'.length);
    if (projectName === '') {
      continue;
    }
    const override = await loadProjectOverride(paths.homeDir, projectName);
    const existingBinding = mergedProjects[projectName];
    if (!existingBinding) {
      mergedProjects[projectName] = buildNewBinding(override, globalTargets);
      rebuiltBindings.push(projectName);
      continue;
    }
    const completed = completeExistingBinding(
      existingBinding,
      override,
      globalTargets,
      rawProjectKeys.get(projectName) ?? new Set<string>(),
    );
    if (completed.changed) {
      mergedProjects[projectName] = completed.binding;
      rebuiltBindings.push(projectName);
    }
  }

  await ensureDir(paths.localDir);
  await ensureDir(paths.stateDir);

  const rebuilt: MachineConfig = {
    version: 1,
    global_targets: globalTargets,
    skill_link_mode: existingMachine?.skill_link_mode ?? 'junction',
    projects: mergedProjects,
  };
  await writeTextAtomic(paths.machineConfigPath, stringifyYaml(rebuilt));

  const missingProjectPaths: Array<{ name: string; path: string }> = [];
  for (const [name, binding] of Object.entries(mergedProjects)) {
    if (!binding.path || !(await dirExists(binding.path))) {
      missingProjectPaths.push({ name, path: binding.path });
    }
  }
  missingProjectPaths.sort((a, b) => a.name.localeCompare(b.name));

  const bootstrapPath = await saveBootstrapHome(paths.homeDir);
  const missingEnvVars = await collectMissingMcpEnvVars(paths.homeDir, options.env ?? process.env);

  return {
    homeDir: paths.homeDir,
    paths,
    projectCount: Object.keys(mergedProjects).length,
    rebuiltBindings,
    missingProjectPaths,
    missingEnvVars,
    bootstrapPath,
  };
}

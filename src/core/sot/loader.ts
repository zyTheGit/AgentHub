import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import {
  type CustomTargetsRegistry,
  CustomTargetsRegistrySchema,
  type GlobalConfig,
  GlobalConfigSchema,
  type HubId,
  HubIdSchema,
  type HubManifest,
  HubManifestSchema,
  type MachineConfig,
  MachineConfigSchema,
  type McpRegistry,
  McpRegistrySchema,
  type OverlayConfig,
  OverlaySchema,
  type ProfileConfig,
  ProfileSchema,
  type ProjectOverrideConfig,
  ProjectOverrideSchema,
  type SystemConfig,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { discoverHubIds, getNamedHubDir, type HubPaths } from './home.js';

/** 解析后的 Profile 节点（含所在 Hub 与目录路径）。 */
export interface LoadedProfileNode {
  readonly key: string;
  readonly hub: HubId;
  readonly id: string;
  readonly dir: string;
  readonly config: ProfileConfig;
}

/** 已发现的命名配置库元信息与目录。 */
export interface DiscoveredHub {
  readonly id: HubId;
  readonly dir: string;
  readonly manifest: HubManifest;
}

/** system/config.yaml 旧版加载结果（允许文件缺失以支持极简规则扫描）。 */
export interface LoadedSystemConfig {
  readonly exists: boolean;
  readonly filePath: string;
  readonly config?: SystemConfig;
}

/** 扁平中心库根目录 config.yaml 加载结果（允许文件缺失）。 */
export interface LoadedGlobalConfig {
  readonly exists: boolean;
  readonly filePath: string;
  readonly config?: GlobalConfig;
}

/** 通用 YAML 文件加载与 Zod 校验。 */
export async function loadYamlWithSchema<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  const raw = await readTextIfExists(filePath);
  if (raw === undefined) {
    throw new AgentHubError('CONFIG_NOT_FOUND', `未找到${label}配置文件: ${filePath}`, 2);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AgentHubError(
      'CONFIG_PARSE_ERROR',
      `${label} YAML 解析失败 (${filePath}): ${reason}`,
      2,
    );
  }

  const result = schema.safeParse(parsed ?? {});
  if (!result.success) {
    const issue = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `${label}校验失败 (${filePath}): ${issue}`,
      2,
    );
  }
  return result.data;
}

/**
 * Fail-Closed 物理路径归属校验：
 * 确认 candidatePath（词法路径 + 真实符号链接目标）严格位于 hubDir 之内，否则抛出 ISOLATION_VIOLATION。
 */
export async function assertPathInsideHubDir(
  candidatePath: string,
  hubDir: string,
  label: string,
): Promise<void> {
  const rootKey = pathIdentityKey(hubDir).replace(/\/+$/, '');
  const candKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  if (candKey !== rootKey && !candKey.startsWith(`${rootKey}/`)) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：${label}路径溢出允许的 Hub 目录 (${candidatePath} 不在 ${hubDir} 内)`,
      1,
    );
  }

  try {
    const [realRoot, realCand] = await Promise.all([realpath(hubDir), realpath(candidatePath)]);
    const realRootKey = pathIdentityKey(realRoot).replace(/\/+$/, '');
    const realCandKey = pathIdentityKey(realCand).replace(/\/+$/, '');
    if (realCandKey !== realRootKey && !realCandKey.startsWith(`${realRootKey}/`)) {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `域隔离违规：${label}真实路径通过链接溢出 Hub 目录 (${realCand} 不在 ${realRoot} 内)`,
        1,
      );
    }
  } catch (err) {
    if (err instanceof AgentHubError) {
      throw err;
    }
  }
}

/** 加载本机配置 .local/machine.yaml。 */
export async function loadMachineConfig(machineConfigPath: string): Promise<MachineConfig> {
  return loadYamlWithSchema(machineConfigPath, MachineConfigSchema, 'machine.yaml');
}

/** 加载 Hub 元信息 hub.yaml。 */
export async function loadHubManifest(hubDir: string): Promise<HubManifest> {
  return loadYamlWithSchema(path.join(hubDir, 'hub.yaml'), HubManifestSchema, 'hub.yaml');
}

/** 加载 Hub 元信息 hub.yaml，若文件缺失则按目录 ID 生成非隔离默认清单。 */
export async function loadHubManifestOrDefault(
  hubDir: string,
  fallbackId: HubId,
): Promise<HubManifest> {
  const manifestPath = path.join(hubDir, 'hub.yaml');
  if ((await readTextIfExists(manifestPath)) === undefined) {
    return {
      version: 1,
      id: fallbackId,
      description: '',
      isolated: false,
    };
  }
  return loadHubManifest(hubDir);
}

/** @deprecated 发现旧版 `<home>/hubs/<id>` 命名配置库（仅过渡期兼容，#12 移除）。 */
export async function discoverHubs(paths: HubPaths): Promise<Map<HubId, DiscoveredHub>> {
  const ids = await discoverHubIds(paths);
  const map = new Map<HubId, DiscoveredHub>();
  for (const id of ids) {
    const dir = getNamedHubDir(paths, id);
    const manifest = await loadHubManifestOrDefault(dir, id);
    map.set(id, { id, dir, manifest });
  }
  return map;
}

/**
 * 元数据驱动 Fail-Closed 隔离校验：
 * 任何 `isolated: true` 配置库的资产严禁流入 `system` 或跨库引用至其他 Hub。
 */
export function assertHubReferenceAllowed(
  ownerScope: 'system' | HubId,
  targetHub: 'system' | 'builtin' | HubId,
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
  kind: string,
  ref: string,
): void {
  if (targetHub === 'system' || targetHub === 'builtin') {
    return;
  }
  const target = hubMap.get(targetHub);
  if (ownerScope === 'system') {
    if (target?.manifest.isolated) {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `系统级隔离违规：system 层严禁引用受控隔离子库 "${targetHub}" 的${kind} "${ref}"`,
        1,
      );
    }
    return;
  }
  if (targetHub !== ownerScope && target?.manifest.isolated) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：Hub "${ownerScope}" 禁止跨库引用受控隔离子库 "${targetHub}" 的${kind} "${ref}"`,
      1,
    );
  }
}

/** 加载项目 Overlay 元信息 overlay.yaml。 */
export async function loadOverlayConfig(overlayYamlPath: string): Promise<OverlayConfig> {
  return loadYamlWithSchema(overlayYamlPath, OverlaySchema, 'overlay.yaml');
}

/** 加载项目 Overlay 规则正文 overlay.md（不存在则返回 undefined）。 */
export async function loadOverlayMarkdown(overlayMdPath: string): Promise<string | undefined> {
  return readTextIfExists(overlayMdPath);
}

/** 加载声明式自定义 Target 定义（custom-targets.yaml，文件不存在返回空表）。 */
export async function loadCustomTargets(homeDir: string): Promise<CustomTargetsRegistry> {
  const filePath = path.join(homeDir, 'custom-targets.yaml');
  const raw = await readTextIfExists(filePath);
  if (raw === undefined || raw.trim() === '') {
    return { version: 1, targets: {} };
  }
  return loadYamlWithSchema(filePath, CustomTargetsRegistrySchema, 'custom-targets.yaml');
}

/** 加载旧版 Layer 0 系统级配置（system/config.yaml，缺失返回 exists=false）。 */
export async function loadSystemConfig(systemDir: string): Promise<LoadedSystemConfig> {
  const filePath = path.join(systemDir, 'config.yaml');
  const raw = await readTextIfExists(filePath);
  if (raw === undefined) {
    return { exists: false, filePath };
  }
  const config = await loadYamlWithSchema(filePath, GlobalConfigSchema, 'system/config.yaml');
  return { exists: true, filePath, config };
}

/** 加载扁平中心库根目录 `<home>/config.yaml`（缺失返回 exists=false）。 */
export async function loadGlobalConfig(homeDir: string): Promise<LoadedGlobalConfig> {
  const filePath = path.join(homeDir, 'config.yaml');
  const raw = await readTextIfExists(filePath);
  if (raw === undefined) {
    return { exists: false, filePath };
  }
  const config = await loadYamlWithSchema(filePath, GlobalConfigSchema, 'config.yaml');
  return { exists: true, filePath, config };
}

/** 加载扁平中心库单文件技术栈模板 `<home>/profiles/<id>.yaml`。 */
export async function loadFlatProfile(homeDir: string, profileId: string): Promise<ProfileConfig> {
  const filePath = path.join(homeDir, 'profiles', `${profileId}.yaml`);
  return loadYamlWithSchema(filePath, ProfileSchema, `profiles/${profileId}.yaml`);
}

/** 加载扁平中心库单项目覆盖 `<home>/projects/<name>.yaml`。 */
export async function loadProjectOverride(
  homeDir: string,
  projectName: string,
): Promise<ProjectOverrideConfig> {
  const filePath = path.join(homeDir, 'projects', `${projectName}.yaml`);
  return loadYamlWithSchema(filePath, ProjectOverrideSchema, `projects/${projectName}.yaml`);
}

/** 加载 MCP 注册表 YAML（不存在或为空返回空表）。 */
export async function loadMcpRegistry(mcpYamlPath: string): Promise<McpRegistry> {
  const raw = await readTextIfExists(mcpYamlPath);
  if (raw === undefined || raw.trim() === '') {
    return { servers: {} };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AgentHubError(
      'CONFIG_PARSE_ERROR',
      `MCP YAML 解析失败 (${mcpYamlPath}): ${reason}`,
      2,
    );
  }

  const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  const normalized =
    obj.servers !== undefined
      ? obj
      : obj.mcpServers !== undefined
        ? { servers: obj.mcpServers }
        : { servers: {} };

  const result = McpRegistrySchema.safeParse(normalized);
  if (!result.success) {
    const issue = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `MCP 配置校验失败 (${mcpYamlPath}): ${issue}`,
      2,
    );
  }
  return result.data;
}

/** 加载单个 profile.yaml。 */
export async function loadProfileConfig(profileYamlPath: string): Promise<ProfileConfig> {
  return loadYamlWithSchema(profileYamlPath, ProfileSchema, 'profile.yaml');
}

/** 解析 `<hub-id>:<name>`、`builtin:<name>` 或无前缀引用。 */
export function parseScopedRef(
  ref: string,
  defaultHub: HubId | 'system',
): { hub: HubId | 'system' | 'builtin'; name: string } {
  const colonIdx = ref.indexOf(':');
  if (colonIdx === -1) {
    return { hub: defaultHub, name: ref.trim() };
  }
  const prefix = ref.slice(0, colonIdx).trim();
  const name = ref.slice(colonIdx + 1).trim();
  if (prefix !== 'system' && prefix !== 'builtin' && !HubIdSchema.safeParse(prefix).success) {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `无效的域前缀 "${prefix}": ${ref}`, 2);
  }
  return { hub: prefix, name };
}

/**
 * 递归解析一个或多个入口 Profile 及其 extends 继承链（拓扑顺序：基础节点在前，当前节点在后）。
 * - 多入口解析共享同一个 visited 集合，菱形依赖仅注入一次
 * - 元数据驱动隔离：禁止引用 `isolated: true` 的其他 Hub Profile，且禁止引用 system 层
 * - 自动检测循环继承并抛出 CYCLE_DETECTED
 */
export async function resolveProfileChain(
  paths: HubPaths,
  ownerHub: HubId,
  profileRefs: string | readonly string[],
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
): Promise<LoadedProfileNode[]> {
  const ordered: LoadedProfileNode[] = [];
  const visited = new Set<string>();
  const refs = typeof profileRefs === 'string' ? [profileRefs] : profileRefs;

  async function visit(ref: string, currentHub: HubId, stack: string[]): Promise<void> {
    const parsed = parseScopedRef(ref, currentHub);
    if (parsed.hub === 'system' || parsed.hub === 'builtin') {
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `Profile/Overlay 不得通过 extends 引用 ${parsed.hub} 层: ${ref}`,
        2,
      );
    }

    assertHubReferenceAllowed(ownerHub, parsed.hub, hubMap, 'Profile', ref);
    const key = `${parsed.hub}:${parsed.name}`;

    if (stack.includes(key)) {
      throw new AgentHubError(
        'CYCLE_DETECTED',
        `检测到 Profile 循环继承: ${[...stack, key].join(' -> ')}`,
        2,
      );
    }
    if (visited.has(key)) {
      return;
    }

    const hubDir = hubMap.get(parsed.hub)?.dir ?? getNamedHubDir(paths, parsed.hub);
    const profileDir = path.join(hubDir, 'profiles', parsed.name);
    await assertPathInsideHubDir(profileDir, hubDir, `Profile "${key}"`);
    const config = await loadProfileConfig(path.join(profileDir, 'profile.yaml'));

    const nextStack = [...stack, key];
    for (const parentRef of config.extends ?? []) {
      await visit(parentRef, parsed.hub, nextStack);
    }

    visited.add(key);
    ordered.push({
      key,
      hub: parsed.hub,
      id: parsed.name,
      dir: profileDir,
      config,
    });
  }

  for (const ref of refs) {
    await visit(ref, ownerHub, []);
  }
  return ordered;
}

/** 列出指定目录下所有按文件名排序的 .md 文件名。 */
export async function listMarkdownFiles(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

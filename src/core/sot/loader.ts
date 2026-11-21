import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { readTextIfExists } from '../../infra/fsutil.js';
import {
  type CustomTargetsRegistry,
  CustomTargetsRegistrySchema,
  type HubKind,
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
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import type { HubPaths } from './home.js';

/** 解析后的 Profile 节点（含所在 Hub 与目录路径）。 */
export interface LoadedProfileNode {
  readonly key: string;
  readonly hub: HubKind;
  readonly id: string;
  readonly dir: string;
  readonly config: ProfileConfig;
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

/** 加载本机配置 machine.local.yaml。 */
export async function loadMachineConfig(machineConfigPath: string): Promise<MachineConfig> {
  return loadYamlWithSchema(machineConfigPath, MachineConfigSchema, 'machine.local.yaml');
}

/** 加载 Hub 元信息 hub.yaml。 */
export async function loadHubManifest(hubDir: string): Promise<HubManifest> {
  return loadYamlWithSchema(path.join(hubDir, 'hub.yaml'), HubManifestSchema, 'hub.yaml');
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
    return { targets: {} };
  }
  return loadYamlWithSchema(filePath, CustomTargetsRegistrySchema, 'custom-targets.yaml');
}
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

function parseProfileRef(ref: string, defaultHub: HubKind): { hub: HubKind; id: string } {
  const colonIdx = ref.indexOf(':');
  if (colonIdx === -1) {
    return { hub: defaultHub, id: ref.trim() };
  }
  const prefix = ref.slice(0, colonIdx).trim();
  const id = ref.slice(colonIdx + 1).trim();
  if (prefix !== 'personal' && prefix !== 'company') {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `无效的 Profile 引用前缀 "${prefix}"（仅支持 personal 或 company）: ${ref}`,
      2,
    );
  }
  return { hub: prefix, id };
}

function getHubDir(paths: HubPaths, hub: HubKind): string {
  return hub === 'personal' ? paths.personalDir : paths.companyDir;
}

/**
 * 递归解析 Profile 及其 extends 继承链（拓扑顺序：基础节点在前，当前节点在后）。
 * - 强制执行域隔离：ownerHub === 'personal' 时禁止引用 company 域资源
 * - 自动检测循环继承并抛出 CYCLE_DETECTED
 */
export async function resolveProfileChain(
  paths: HubPaths,
  ownerHub: HubKind,
  profileRef: string,
): Promise<LoadedProfileNode[]> {
  const ordered: LoadedProfileNode[] = [];
  const visited = new Set<string>();

  async function visit(ref: string, currentHub: HubKind, stack: string[]): Promise<void> {
    const parsed = parseProfileRef(ref, currentHub);
    if (ownerHub === 'personal' && parsed.hub === 'company') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `域隔离违规：personal 项目禁止引用 company 域 Profile "${ref}"`,
        1,
      );
    }

    const effectiveHub: HubKind =
      parsed.id === 'global' && ref === 'global' ? 'personal' : parsed.hub;
    const key = `${effectiveHub}:${parsed.id}`;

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

    const hubDir = getHubDir(paths, effectiveHub);
    const profileDir =
      parsed.id === 'global'
        ? path.join(hubDir, 'global')
        : path.join(hubDir, 'profiles', parsed.id);
    const profileYamlPath = path.join(profileDir, 'profile.yaml');

    let config: ProfileConfig;
    if (parsed.id === 'global') {
      const exists = await readTextIfExists(profileYamlPath);
      config = exists
        ? await loadProfileConfig(profileYamlPath)
        : { id: 'global', description: 'Global Layer 0 baseline' };
    } else {
      config = await loadProfileConfig(profileYamlPath);
    }

    const nextStack = [...stack, key];
    for (const parentRef of config.extends ?? []) {
      await visit(parentRef, effectiveHub, nextStack);
    }

    visited.add(key);
    ordered.push({
      key,
      hub: effectiveHub,
      id: parsed.id,
      dir: profileDir,
      config,
    });
  }

  await visit(profileRef, ownerHub, []);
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

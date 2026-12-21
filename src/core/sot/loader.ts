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
  type MachineConfig,
  MachineConfigSchema,
  type McpRegistry,
  McpRegistrySchema,
  type ProfileConfig,
  ProfileSchema,
  type ProjectOverrideConfig,
  ProjectOverrideSchema,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';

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
 * 确认 candidatePath（词法路径 + 真实符号链接目标）严格位于 rootDir 之内，否则抛出 ISOLATION_VIOLATION。
 */
export async function assertPathInsideHubDir(
  candidatePath: string,
  rootDir: string,
  label: string,
): Promise<void> {
  const rootKey = pathIdentityKey(rootDir).replace(/\/+$/, '');
  const candKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  if (candKey !== rootKey && !candKey.startsWith(`${rootKey}/`)) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `路径越界：${label}路径溢出允许的资产根目录 (${candidatePath} 不在 ${rootDir} 内)`,
      1,
    );
  }

  try {
    const [realRoot, realCand] = await Promise.all([realpath(rootDir), realpath(candidatePath)]);
    const realRootKey = pathIdentityKey(realRoot).replace(/\/+$/, '');
    const realCandKey = pathIdentityKey(realCand).replace(/\/+$/, '');
    if (realCandKey !== realRootKey && !realCandKey.startsWith(`${realRootKey}/`)) {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `路径越界：${label}真实路径通过链接溢出允许目录 (${realCand} 不在 ${realRoot} 内)`,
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

/** 加载声明式自定义 Target 定义（custom-targets.yaml，文件不存在返回空表）。 */
export async function loadCustomTargets(homeDir: string): Promise<CustomTargetsRegistry> {
  const filePath = path.join(homeDir, 'custom-targets.yaml');
  const raw = await readTextIfExists(filePath);
  if (raw === undefined || raw.trim() === '') {
    return { version: 1, targets: {} };
  }
  return loadYamlWithSchema(filePath, CustomTargetsRegistrySchema, 'custom-targets.yaml');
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

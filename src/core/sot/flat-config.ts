import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import {
  type ProfileConfig,
  ProfileSchema,
  type ProjectOverrideConfig,
  ProjectOverrideSchema,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import type { HubPaths } from './home.js';
import { assertPathInsideHubDir, loadYamlWithSchema } from './loader.js';

/** 扁平中心库单文件 Profile 节点（含文件路径与解析后配置）。 */
export interface FlatProfileNode {
  readonly key: string;
  readonly id: string;
  readonly filePath: string;
  readonly config: ProfileConfig;
}

/** 扁平中心库单项目补丁加载结果（文件缺失返回 undefined）。 */
export interface LoadedProjectOverride {
  readonly filePath: string;
  readonly config: ProjectOverrideConfig;
}

const FLAT_PROFILE_SCOPED_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*:/;

/** 校验扁平 Profile 引用：仅允许 `profiles/<id>.yaml` 文件主名，拒绝域前缀、路径分隔符与越界路径。 */
function normalizeFlatProfileRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    trimmed === '' ||
    FLAT_PROFILE_SCOPED_PREFIX_RE.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    path.isAbsolute(trimmed)
  ) {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `无效的 Profile 引用 "${ref}"：扁平中心库不再解析 <hub>:<asset> 前缀，仅支持 profiles/<id>.yaml 名称`,
      2,
      {
        hint: '请在 extends 或 machine.yaml 的 profile 字段中使用单文件 Profile 名称（如 ts-cli）',
      },
    );
  }
  return trimmed;
}

/**
 * 递归解析一个或多个入口 Profile 的扁平单文件继承链（拓扑顺序：基础节点在前，派生节点在后）。
 * - 读取 `<home>/profiles/<id>.yaml`，不再读取 `profiles/<id>/profile.yaml` 或跨 Hub 前缀；
 * - 多入口共享 visited 集合，菱形依赖仅注入一次；
 * - 检测到循环继承时抛出 CYCLE_DETECTED（退出码 2）。
 */
export async function resolveFlatProfileChain(
  paths: HubPaths,
  profileRefs: string | readonly string[],
): Promise<FlatProfileNode[]> {
  const ordered: FlatProfileNode[] = [];
  const visited = new Set<string>();
  const refs = typeof profileRefs === 'string' ? [profileRefs] : profileRefs;

  async function visit(ref: string, stack: string[]): Promise<void> {
    const id = normalizeFlatProfileRef(ref);
    if (stack.includes(id)) {
      throw new AgentHubError(
        'CYCLE_DETECTED',
        `检测到 Profile 循环继承: ${[...stack, id].join(' -> ')}`,
        2,
        { hint: '请移除 extends 链中的循环引用，使继承关系保持单向无环' },
      );
    }
    if (visited.has(id)) {
      return;
    }

    const filePath = path.join(paths.profilesDir, `${id}.yaml`);
    await assertPathInsideHubDir(filePath, paths.profilesDir, `Profile "${id}"`);
    if ((await readTextIfExists(filePath)) === undefined) {
      throw new AgentHubError('PROFILE_NOT_FOUND', `未找到 Profile 配置文件: ${filePath}`, 2, {
        hint: `请在 ${paths.profilesDir} 下创建 ${id}.yaml，或使用 ahub init --global 生成默认骨架`,
      });
    }
    const config = await loadYamlWithSchema(filePath, ProfileSchema, `profiles/${id}.yaml`);

    const nextStack = [...stack, id];
    for (const parentRef of config.extends ?? []) {
      await visit(parentRef, nextStack);
    }

    visited.add(id);
    ordered.push({ key: id, id, filePath, config });
  }

  for (const ref of refs) {
    await visit(ref, []);
  }
  return ordered;
}

/** 加载扁平中心库单项目补丁 `<home>/projects/<name>.yaml`（缺失返回 undefined）。 */
export async function loadProjectOverrideIfExists(
  paths: HubPaths,
  projectName: string,
): Promise<LoadedProjectOverride | undefined> {
  const trimmed = projectName.trim();
  if (trimmed === '' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `无效的项目名 "${projectName}"：不得包含路径分隔符或越界路径`,
      2,
    );
  }
  const filePath = path.join(paths.projectsDir, `${trimmed}.yaml`);
  await assertPathInsideHubDir(filePath, paths.projectsDir, `Project "${trimmed}"`);
  if ((await readTextIfExists(filePath)) === undefined) {
    return undefined;
  }
  const config = await loadYamlWithSchema(
    filePath,
    ProjectOverrideSchema,
    `projects/${trimmed}.yaml`,
  );
  return { filePath, config };
}

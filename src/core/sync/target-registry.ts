import os from 'node:os';
import path from 'node:path';
import type {
  CustomTargetDefinition,
  CustomTargetMcp,
  CustomTargetScope,
  TargetId,
} from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  BUILTIN_TARGET_IDS,
  buildBuiltinDescriptor,
  isBuiltinTargetId,
} from './target-builtins.js';
import {
  type BuiltinTargetId,
  type CreateTargetRegistryOptions,
  expandUserPath,
  type ProjectAgentsDescriptor,
  type ProjectAlwaysOnMode,
  type ProjectMcpDescriptor,
  type SystemMcpDescriptor,
  type TargetDescriptor,
  type TargetProjectDescriptor,
  type TargetSystemDescriptor,
} from './target-types.js';

export { BUILTIN_TARGET_IDS, isBuiltinTargetId } from './target-builtins.js';
export {
  type BuiltinTargetId,
  buildAgyProjectPluginId,
  type CreateTargetRegistryOptions,
  computeProjectHash6,
  expandUserPath,
  type ParsedRuleFrontmatter,
  type ProjectAgentsDescriptor,
  type ProjectAlwaysOnMode,
  type ProjectMcpDescriptor,
  type ProjectRulesDescriptor,
  parseRuleFrontmatter,
  type RuleActivation,
  type RuleTriggerMetadata,
  resolveProjectMcpRelPath,
  type SystemMcpDescriptor,
  type SystemRulesDescriptor,
  slugifyProjectName,
  type TargetDescriptor,
  type TargetProjectDescriptor,
  type TargetSystemDescriptor,
} from './target-types.js';

function isUserHomePrefixed(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\');
}

function resolveSystemPath(rawPath: string, homeRoot: string, userHomeDir: string): string {
  if (isUserHomePrefixed(rawPath) || path.isAbsolute(rawPath)) {
    return expandUserPath(rawPath, userHomeDir);
  }
  return path.resolve(homeRoot, rawPath);
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function buildEmptyCustomDescriptor(
  id: TargetId,
  homeRoot: string,
  description?: string,
): TargetDescriptor {
  return {
    id,
    builtin: false,
    description: description ?? id,
    system: { homeRoot },
    project: {
      readsAgentsMd: false,
      rules: { alwaysOnMode: 'single-file' },
    },
  };
}

function toSystemMcp(
  mcp: CustomTargetMcp,
  homeRoot: string,
  userHomeDir: string,
): SystemMcpDescriptor {
  const format = mcp.format ?? 'json_mcp_servers';
  return {
    strategy: format === 'toml_mcp_servers' ? 'managed-block' : 'json-merge-managed',
    filePath: resolveSystemPath(mcp.path, homeRoot, userHomeDir),
    format,
    rootKey: mcp.root_key ?? (format === 'toml_mcp_servers' ? 'mcp_servers' : 'mcpServers'),
  };
}

function toProjectMcp(
  mcp: CustomTargetMcp,
): Exclude<ProjectMcpDescriptor, { strategy: 'workspace-plugin' }> {
  const format = mcp.format ?? 'json_mcp_servers';
  return {
    strategy: format === 'toml_mcp_servers' ? 'managed-block' : 'json-merge-managed',
    sharedPath: normalizeRelPath(mcp.path),
    ...(mcp.local_path ? { localPath: normalizeRelPath(mcp.local_path) } : {}),
    format,
    rootKey: mcp.root_key ?? (format === 'toml_mcp_servers' ? 'mcp_servers' : 'mcpServers'),
  };
}

function applySystemScopeOverride(
  base: TargetSystemDescriptor,
  scope: CustomTargetScope,
  homeRoot: string,
  userHomeDir: string,
): TargetSystemDescriptor {
  let rules = base.rules;
  if (scope.rules?.single_file) {
    rules = {
      strategy: 'managed-block',
      filePath: resolveSystemPath(scope.rules.single_file, homeRoot, userHomeDir),
    };
  }
  const skillsDir = scope.skills_dir
    ? resolveSystemPath(scope.skills_dir, homeRoot, userHomeDir)
    : base.skillsDir;
  const agentsDir = scope.agents_dir
    ? resolveSystemPath(scope.agents_dir, homeRoot, userHomeDir)
    : base.agentsDir;
  const mcp = scope.mcp ? toSystemMcp(scope.mcp, homeRoot, userHomeDir) : base.mcp;

  return {
    homeRoot,
    ...(rules ? { rules } : {}),
    ...(skillsDir ? { skillsDir } : {}),
    ...(agentsDir ? { agentsDir } : {}),
    ...(mcp ? { mcp } : {}),
  };
}

function applyProjectScopeOverride(
  base: TargetProjectDescriptor,
  scope: CustomTargetScope,
): TargetProjectDescriptor {
  let readsAgentsMd = base.readsAgentsMd;
  let rules = base.rules;

  if (scope.rules) {
    const singleFile = scope.rules.single_file
      ? normalizeRelPath(scope.rules.single_file)
      : base.rules.singleFile;
    const scopedDir = scope.rules.dir ? normalizeRelPath(scope.rules.dir) : base.rules.scopedDir;
    const scopedExt = scope.rules.ext ?? base.rules.scopedExt ?? '.md';
    const isAgentsMd = singleFile === 'AGENTS.md';
    if (isAgentsMd) {
      readsAgentsMd = true;
    }
    const alwaysOnMode: ProjectAlwaysOnMode = isAgentsMd
      ? 'agents-md-only'
      : singleFile
        ? 'single-file'
        : scopedDir
          ? 'modular'
          : base.rules.alwaysOnMode;
    rules = {
      ...base.rules,
      alwaysOnMode,
      ...(singleFile && !isAgentsMd ? { singleFile } : {}),
      ...(scopedDir ? { scopedDir, scopedExt } : {}),
    };
  }

  const skillsDir = scope.skills_dir ? normalizeRelPath(scope.skills_dir) : base.skillsDir;
  const agents: ProjectAgentsDescriptor | undefined = scope.agents_dir
    ? { dir: normalizeRelPath(scope.agents_dir), mode: 'direct' }
    : base.agents;
  const mcp = scope.mcp ? toProjectMcp(scope.mcp) : base.mcp;

  return {
    readsAgentsMd,
    rules,
    ...(skillsDir ? { skillsDir } : {}),
    ...(agents ? { agents } : {}),
    ...(mcp ? { mcp } : {}),
  };
}

function applyCustomDefinition(
  base: TargetDescriptor,
  def: CustomTargetDefinition,
  userHomeDir: string,
): TargetDescriptor {
  const homeRoot = def.home_root
    ? expandUserPath(def.home_root, userHomeDir)
    : base.system.homeRoot;

  let system = { ...base.system, homeRoot };
  let project = base.project;

  // v1 兼容扁平字段映射：mcp 若为 ~ 或绝对路径则归 system，否则归 project
  const v1IsSystemMcp =
    def.mcp !== undefined && (isUserHomePrefixed(def.mcp.path) || path.isAbsolute(def.mcp.path));
  if (def.mcp && v1IsSystemMcp) {
    system = applySystemScopeOverride(system, { mcp: def.mcp }, homeRoot, userHomeDir);
  }

  const v1ProjectScope: CustomTargetScope = {
    ...(def.rules ? { rules: def.rules } : {}),
    ...(def.skills_dir ? { skills_dir: def.skills_dir } : {}),
    ...(def.agents_dir ? { agents_dir: def.agents_dir } : {}),
    ...(def.mcp && !v1IsSystemMcp ? { mcp: def.mcp } : {}),
  };
  if (
    v1ProjectScope.rules ||
    v1ProjectScope.skills_dir ||
    v1ProjectScope.agents_dir ||
    v1ProjectScope.mcp
  ) {
    project = applyProjectScopeOverride(project, v1ProjectScope);
  }

  // v2 显式 system / project 块覆盖（优先级高于 v1 扁平字段）
  if (def.system) {
    system = applySystemScopeOverride(system, def.system, homeRoot, userHomeDir);
  }
  if (def.project) {
    project = applyProjectScopeOverride(project, def.project);
  }

  return {
    ...base,
    description: def.description ?? base.description,
    system,
    project,
  };
}

/**
 * 统一 AI 客户端声明式能力注册中心：
 * 收口内置 6 端（agy/qoder/claude/codex/pi/trae）与 custom-targets.yaml（支持 extends + home_root + v1/v2）。
 */
export class TargetRegistry {
  readonly userHomeDir: string;
  private readonly descriptors = new Map<TargetId, TargetDescriptor>();

  constructor(opts: CreateTargetRegistryOptions = {}) {
    this.userHomeDir = path.resolve(opts.userHomeDir ?? os.homedir());
    const customTargets = opts.customTargets ?? {};

    for (const id of BUILTIN_TARGET_IDS) {
      this.descriptors.set(id, buildBuiltinDescriptor(id, this.userHomeDir));
    }

    for (const id of Object.keys(customTargets).sort((a, b) => a.localeCompare(b))) {
      this.descriptors.set(id, this.resolveCustomTarget(id, customTargets));
    }
  }

  private resolveCustomTarget(
    id: TargetId,
    customTargets: Record<string, CustomTargetDefinition>,
  ): TargetDescriptor {
    const def = customTargets[id];
    if (!def) {
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `custom-targets.yaml 引用的目标 "${id}" 不存在`,
        EXIT_CODES.USAGE,
      );
    }

    const chainDefs: CustomTargetDefinition[] = [def];
    let rootBuiltin: BuiltinTargetId | undefined;
    let cursorId = id;
    let cursorDef: CustomTargetDefinition = def;
    const visited = new Set<string>([id]);

    while (cursorDef.extends) {
      const parentId = cursorDef.extends.trim();
      if (parentId === cursorId && isBuiltinTargetId(parentId)) {
        rootBuiltin = parentId;
        break;
      }
      if (visited.has(parentId)) {
        throw new AgentHubError(
          'CYCLE_DETECTED',
          `检测到 custom-targets.yaml 循环继承: ${[...visited, parentId].join(' -> ')}`,
          EXIT_CODES.USAGE,
        );
      }
      if (customTargets[parentId]) {
        visited.add(parentId);
        cursorId = parentId;
        cursorDef = customTargets[parentId];
        chainDefs.unshift(cursorDef);
      } else if (isBuiltinTargetId(parentId)) {
        rootBuiltin = parentId;
        break;
      } else {
        throw new AgentHubError(
          'CONFIG_VALIDATION_ERROR',
          `custom-targets.yaml 中目标 "${id}" 继承的基类 "${parentId}" 不存在`,
          EXIT_CODES.USAGE,
        );
      }
    }

    if (!rootBuiltin && isBuiltinTargetId(id) && !def.extends) {
      rootBuiltin = id;
    }

    let effectiveHomeRoot: string | undefined;
    for (const item of chainDefs) {
      if (item.home_root) {
        effectiveHomeRoot = expandUserPath(item.home_root, this.userHomeDir);
      }
    }

    let acc: TargetDescriptor = rootBuiltin
      ? buildBuiltinDescriptor(rootBuiltin, this.userHomeDir, effectiveHomeRoot)
      : buildEmptyCustomDescriptor(
          id,
          effectiveHomeRoot ?? path.join(this.userHomeDir, `.${id}`),
          def.description,
        );

    for (const item of chainDefs) {
      acc = applyCustomDefinition(acc, item, this.userHomeDir);
    }

    return {
      ...acc,
      id,
      builtin: isBuiltinTargetId(id) && !def.extends,
      ...(def.extends ? { extendsFrom: def.extends.trim() } : {}),
    };
  }

  has(id: TargetId): boolean {
    return this.descriptors.has(id);
  }

  get(id: TargetId): TargetDescriptor | undefined {
    return this.descriptors.get(id);
  }

  require(id: TargetId): TargetDescriptor {
    const found = this.descriptors.get(id);
    if (!found) {
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `未知目标客户端 "${id}"（既非内置客户端也未在 custom-targets.yaml 中声明）`,
        EXIT_CODES.USAGE,
      );
    }
    return found;
  }

  resolveMany(ids: readonly TargetId[]): TargetDescriptor[] {
    const seen = new Set<string>();
    const results: TargetDescriptor[] = [];
    for (const id of ids) {
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const desc = this.descriptors.get(id);
      if (desc) {
        results.push(desc);
      }
    }
    return results;
  }

  listAll(): TargetDescriptor[] {
    return Array.from(this.descriptors.values());
  }

  listIds(): TargetId[] {
    return Array.from(this.descriptors.keys());
  }
}

/** 创建统一的客户端注册中心实例 */
export function createTargetRegistry(opts: CreateTargetRegistryOptions = {}): TargetRegistry {
  return new TargetRegistry(opts);
}

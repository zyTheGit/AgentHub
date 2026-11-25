import os from 'node:os';
import path from 'node:path';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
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
  type TargetDescriptor,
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

/**
 * 统一 AI 客户端声明式能力注册中心：
 * 收口内置 14 大客户端与 custom-targets.yaml v1.0 纯变体派生（extends + home_root + 可选 description）。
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

    if (!rootBuiltin) {
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `custom-targets.yaml v1.0 中目标 "${id}" 必须继承内置 Target ID（extends）`,
        EXIT_CODES.USAGE,
      );
    }

    let effectiveHomeRoot: string | undefined;
    for (const item of chainDefs) {
      if (item.home_root) {
        effectiveHomeRoot = expandUserPath(item.home_root, this.userHomeDir);
      }
    }

    const base = buildBuiltinDescriptor(rootBuiltin, this.userHomeDir, effectiveHomeRoot);
    return {
      ...base,
      id,
      builtin: isBuiltinTargetId(id) && !def.extends,
      extendsFrom: def.extends.trim(),
      description: def.description ?? base.description,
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

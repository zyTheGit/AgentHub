import path from 'node:path';
import type {
  BundleSettings,
  MachineConfig,
  McpServerConfig,
  SkillLinkMode,
  TargetId,
  TargetOptions,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import {
  type AssetPoolDeclaration,
  type AssetPoolRoots,
  resolveAssetPool,
  type UnmatchedAssetRef,
} from './asset-pool.js';
import { mergeBundleSettings, mergeIgnoreLists } from './config-merge.js';
import { resolveFlatProfileChain } from './flat-config.js';
import { getHubPaths, type HubPaths } from './home.js';
import { loadGlobalConfig, loadMachineConfig } from './loader.js';
import {
  type ResolvedAgentRef,
  type ResolvedSkillRef,
  type RuleSegment,
  toRuleSegment,
} from './rule-segment.js';

export {
  type ResolvedAgentRef,
  type ResolvedSkillRef,
  type RuleSegment,
  toRuleSegment,
} from './rule-segment.js';

/** 全局底座（Layer 0 / User Scope）解析结果（仅投影用户主目录，绝不进入项目 AGENTS.md）。 */
export interface ResolvedSystemConfig {
  readonly hub: 'global';
  readonly globalDir: string;
  readonly hasSystemConfig: boolean;
  readonly targets: TargetId[];
  readonly skillLinkMode: SkillLinkMode;
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  readonly mcpServers: Record<string, McpServerConfig>;
  /** 声明但未匹配任何资产池条目的引用（供 #13 空匹配诊断消费） */
  readonly unmatchedAssets: readonly UnmatchedAssetRef[];
  readonly settings?: BundleSettings;
  readonly ignore?: string[];
}

/** 项目继承链中剥离的系统级审计摘要（System Scope ∩ Project Scope = ∅）。 */
export interface InheritedSystemAudit {
  readonly declaredInExtends: boolean;
  readonly strippedProfileKeys: readonly string[];
  readonly systemRuleNames: readonly string[];
  readonly systemSkillNames: readonly string[];
  readonly systemMcpNames: readonly string[];
}

/** 项目级（Project Scope）确定性合并后的增量配置（已与 System Scope 去重隔离）。 */
export interface ResolvedProjectConfig {
  readonly projectName: string;
  readonly projectPath: string;
  readonly profile: string;
  readonly profileExtends?: readonly string[];
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
  readonly skillLinkMode: SkillLinkMode;
  readonly explicitProjectSkillLinkMode?: SkillLinkMode;
  readonly targetOverrides?: Record<string, TargetOptions>;
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  /** 因与系统级同名同源而被剔除的 Skill 列表（供 --dry-run 与 doctor 审计） */
  readonly deduplicatedSkills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  /** 因与全局底座同名同源而被剔除的 Agent 名称列表 */
  readonly deduplicatedAgents?: string[];
  readonly mcpServers: Record<string, McpServerConfig>;
  /** 因与系统级重复而被剔除的 MCP Server 名称列表 */
  readonly deduplicatedMcpServers: string[];
  /** 系统级剥离与基线来源审计信息 */
  readonly inheritedSystem: InheritedSystemAudit;
  /** 声明但未匹配任何资产池条目的引用（供 #13 空匹配诊断消费） */
  readonly unmatchedAssets?: readonly UnmatchedAssetRef[];
  readonly settings?: BundleSettings;
  readonly ignore?: string[];
}

export function stableMcpSignature(cfg: McpServerConfig): string {
  const sortedEnv = cfg.env
    ? Object.fromEntries(Object.entries(cfg.env).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
  const sortedHeaders = cfg.headers
    ? Object.fromEntries(Object.entries(cfg.headers).sort(([a], [b]) => a.localeCompare(b)))
    : undefined;
  return JSON.stringify({
    command: cfg.command,
    args: cfg.args,
    cwd: cfg.cwd,
    url: cfg.url,
    transport: cfg.transport,
    env: sortedEnv,
    headers: sortedHeaders,
    enabled: cfg.enabled,
  });
}

function assertGlobalExtendsRef(ref: string): void {
  const trimmed = ref.trim();
  const hasScopedPrefix = /^[A-Za-z0-9][A-Za-z0-9._-]*:/.test(trimmed);
  const hasTraversal = trimmed.split(/[\\/]/).includes('..');
  if (trimmed === '' || hasScopedPrefix || hasTraversal || path.isAbsolute(trimmed)) {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `无效的 extends 引用 "${ref}"：全局 config.yaml 不再解析 <hub>:<asset> 跨库前缀`,
      2,
      { hint: '请使用 profiles/<id> 名称，且不得包含域前缀或越界路径' },
    );
  }
}

export async function resolveSystemInternal(
  paths: HubPaths,
  machine: MachineConfig,
): Promise<ResolvedSystemConfig> {
  const homeDir = paths.homeDir;
  const loadedConfig = await loadGlobalConfig(homeDir);
  const config = loadedConfig.exists ? loadedConfig.config : undefined;

  const roots: AssetPoolRoots = {
    rootDir: homeDir,
    rulesDir: paths.rulesDir,
    skillsDir: paths.skillsDir,
    agentsDir: paths.agentsDir,
    mcpPath: paths.mcpPath,
  };

  let declaration: AssetPoolDeclaration;
  let settings: BundleSettings | undefined;
  let ignore: string[] | undefined;

  if (config) {
    const parentRefs = config.extends ?? [];
    for (const parentRef of parentRefs) {
      assertGlobalExtendsRef(parentRef);
    }
    // 继承链基础在前，config.yaml 最后（最高优先级）；非法/循环/缺失引用由
    // resolveFlatProfileChain 抛出 AgentHubError（退出码 2 + 修复提示）。
    const chain = await resolveFlatProfileChain(paths, parentRefs);
    const layers: readonly AssetPoolDeclaration[] = [
      ...chain.map((node) => ({
        rules: node.config.rules,
        skills: node.config.skills,
        agents: node.config.agents,
        mcp: node.config.mcp,
      })),
      {
        rules: config.rules,
        skills: config.skills,
        agents: config.agents,
        mcp: config.mcp,
      },
    ];
    declaration = {
      rules: layers.flatMap((layer) => layer.rules ?? []),
      skills: layers.flatMap((layer) => layer.skills ?? []),
      agents: layers.flatMap((layer) => layer.agents ?? []),
      // 全部层级都未声明 mcp 时保持 undefined，延续「解析仓库内全部 MCP」的默认行为。
      mcp: layers.some((layer) => layer.mcp !== undefined)
        ? layers.flatMap((layer) => layer.mcp ?? [])
        : undefined,
    };
    settings = mergeBundleSettings([
      ...chain.map((node) => node.config.settings),
      config.settings,
    ]);
    ignore = mergeIgnoreLists([...chain.map((node) => node.config.ignore), config.ignore]);
  } else {
    declaration = { rules: ['**/*.md'] };
  }

  const pool = await resolveAssetPool(roots, declaration, {
    layer: 'global',
    sourceLabel: 'config.yaml',
  });

  return {
    hub: 'global',
    globalDir: homeDir,
    hasSystemConfig: loadedConfig.exists,
    targets: [...machine.global_targets],
    skillLinkMode: machine.skill_link_mode,
    ruleSegments: pool.ruleSegments,
    skills: pool.skills,
    agents: pool.agents,
    mcpServers: pool.mcpServers,
    unmatchedAssets: pool.unmatched,
    ...(settings ? { settings } : {}),
    ...(ignore ? { ignore } : {}),
  };
}

/** 解析全局底座（Layer 0 / User Scope）资产（<home>/config.yaml + 根目录统一资产池）。 */
export async function resolveSystem(homeDir: string): Promise<ResolvedSystemConfig> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  return resolveSystemInternal(paths, machine);
}

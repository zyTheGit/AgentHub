import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type {
  BundleSettings,
  HubId,
  MachineConfig,
  McpServerConfig,
  SkillLinkMode,
  TargetId,
  TargetOptions,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { type AssetPoolRoots, resolveAssetPool, type UnmatchedAssetRef } from './asset-pool.js';
import { getBuiltinRootDir, getHubPaths, getNamedHubDir, type HubPaths } from './home.js';
import {
  assertHubReferenceAllowed,
  assertPathInsideHubDir,
  type DiscoveredHub,
  listMarkdownFiles,
  loadGlobalConfig,
  loadMachineConfig,
  loadMcpRegistry,
  parseScopedRef,
} from './loader.js';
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
  /**
   * 扁平中心库下统一为 `'global'`（用于 AGY Workspace Plugin ID 等稳定命名，不再代表多 Hub 域）；
   * 单仓自包含模式仍标记为 `'repo-local'`。
   */
  readonly hub: HubId;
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

export interface SourcedMcpEntry {
  readonly config: McpServerConfig;
  readonly sourceHub: HubId | 'system';
}

export function hubDirOf(
  paths: HubPaths,
  hub: HubId | 'system' | 'global' | 'builtin',
  hubMap?: ReadonlyMap<HubId, DiscoveredHub>,
): string {
  if (hub === 'system' || hub === 'global') {
    return paths.homeDir;
  }
  if (hub === 'builtin') {
    return getBuiltinRootDir();
  }
  return hubMap?.get(hub)?.dir ?? getNamedHubDir(paths, hub);
}

export async function collectProfileRules(
  profileDir: string,
  layer: RuleSegment['layer'],
  sourceLabel: string,
  declaredRules: string[] | undefined,
  ownerHubDir: string,
): Promise<RuleSegment[]> {
  const rulesDir = path.join(profileDir, 'rules');
  const fileNames = declaredRules?.length ? declaredRules : await listMarkdownFiles(rulesDir);
  const segments: RuleSegment[] = [];

  for (const rawName of fileNames) {
    const fileName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    const fullPath = path.join(rulesDir, fileName);
    await assertPathInsideHubDir(fullPath, ownerHubDir, `规则文件 "${fileName}"`);
    const content = await readTextIfExists(fullPath);
    if (content !== undefined && content.trim() !== '') {
      segments.push(toRuleSegment(layer, sourceLabel, fileName, content, fullPath));
    }
  }
  return segments;
}

export async function resolveMcpRefWithSource(
  paths: HubPaths,
  ownerScope: 'system' | HubId,
  defaultHub: 'system' | HubId,
  ref: string,
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
): Promise<Record<string, SourcedMcpEntry>> {
  const parsed = parseScopedRef(ref, defaultHub);
  assertHubReferenceAllowed(ownerScope, parsed.hub, hubMap, 'MCP', ref);

  const hubDir = hubDirOf(paths, parsed.hub, hubMap);
  const candidate = parsed.name.endsWith('.yaml')
    ? path.join(hubDir, parsed.name)
    : path.join(hubDir, 'mcp', `${parsed.name}.yaml`);
  await assertPathInsideHubDir(candidate, hubDir, `MCP 配置 "${ref}"`);

  const text = await readTextIfExists(candidate);
  if (text !== undefined) {
    const registry = await loadMcpRegistry(candidate);
    const out: Record<string, SourcedMcpEntry> = {};
    for (const [serverName, config] of Object.entries(registry.servers)) {
      out[serverName] = { config, sourceHub: parsed.hub };
    }
    return out;
  }

  if (parsed.hub !== 'system' && !parsed.name.endsWith('.yaml')) {
    const hubPoolPath = path.join(hubDir, 'mcp', `${parsed.hub}.yaml`);
    const pool = await loadMcpRegistry(hubPoolPath);
    const matched = pool.servers[parsed.name];
    if (matched) {
      return { [parsed.name]: { config: matched, sourceHub: parsed.hub } };
    }
  }

  return {};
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

  if (config) {
    for (const parentRef of config.extends ?? []) {
      assertGlobalExtendsRef(parentRef);
    }
  }

  const roots: AssetPoolRoots = {
    rootDir: homeDir,
    rulesDir: paths.rulesDir,
    skillsDir: paths.skillsDir,
    agentsDir: paths.agentsDir,
    mcpPath: paths.mcpPath,
  };
  const pool = await resolveAssetPool(roots, config ?? { rules: ['**/*.md'] }, {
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
    ...(config?.settings ? { settings: config.settings } : {}),
    ...(config?.ignore ? { ignore: config.ignore } : {}),
  };
}

/** 解析全局底座（Layer 0 / User Scope）资产（<home>/config.yaml + 根目录统一资产池）。 */
export async function resolveSystem(homeDir: string): Promise<ResolvedSystemConfig> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  return resolveSystemInternal(paths, machine);
}

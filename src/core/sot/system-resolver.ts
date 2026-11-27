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
import {
  parseRuleFrontmatter,
  type RuleActivation,
  type RuleTriggerMetadata,
} from '../sync/target-registry.js';
import { getBuiltinRootDir, getHubPaths, getNamedHubDir, type HubPaths } from './home.js';
import {
  assertHubReferenceAllowed,
  assertPathInsideHubDir,
  type DiscoveredHub,
  discoverHubs,
  listMarkdownFiles,
  loadMachineConfig,
  loadMcpRegistry,
  loadSystemConfig,
  parseScopedRef,
} from './loader.js';

/** 合并后的单段规则内容（含激活模式与触发元数据）。 */
export interface RuleSegment {
  readonly layer: 'global' | 'repo-local' | 'profile' | 'overlay';
  readonly source: string;
  readonly name: string;
  /** 去除 YAML frontmatter 后的规则正文（LF 归一化、去尾部空白） */
  readonly content: string;
  /** 原始规则文本（LF 归一化、去尾部空白，供模块化条件规则透传 frontmatter） */
  readonly rawContent?: string;
  /** SoT 源规则绝对路径 */
  readonly sourcePath?: string;
  readonly activation: RuleActivation;
  readonly trigger: RuleTriggerMetadata;
}

/** 解析后的 Skill 引用（指向源目录）。 */
export interface ResolvedSkillRef {
  readonly name: string;
  readonly sourceHub: HubId | 'system' | 'builtin';
  readonly sourceDir: string;
}

/** 解析后的 Agent 角色定义引用。 */
export interface ResolvedAgentRef {
  readonly name: string;
  readonly sourceHub: HubId | 'system';
  readonly sourcePath: string;
  readonly content: string;
}

/** 系统级（Layer 0 / User Scope）解析结果（Fail-Closed 严禁混入 isolated: true 子库资产）。 */
export interface ResolvedSystemConfig {
  readonly hub: 'system';
  readonly globalDir: string;
  readonly hasSystemConfig: boolean;
  readonly targets: TargetId[];
  readonly skillLinkMode: SkillLinkMode;
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  readonly mcpServers: Record<string, McpServerConfig>;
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
  readonly mcpServers: Record<string, McpServerConfig>;
  /** 因与系统级重复而被剔除的 MCP Server 名称列表 */
  readonly deduplicatedMcpServers: string[];
  /** 系统级剥离与基线来源审计信息 */
  readonly inheritedSystem: InheritedSystemAudit;
  readonly settings?: BundleSettings;
  readonly ignore?: string[];
}

export interface SourcedMcpEntry {
  readonly config: McpServerConfig;
  readonly sourceHub: HubId | 'system';
}

export function hubDirOf(
  paths: HubPaths,
  hub: HubId | 'system' | 'builtin',
  hubMap?: ReadonlyMap<HubId, DiscoveredHub>,
  externalHubs?: Record<string, string>,
): string {
  if (hub === 'system') {
    return paths.systemDir;
  }
  if (hub === 'builtin') {
    return getBuiltinRootDir();
  }
  return hubMap?.get(hub)?.dir ?? getNamedHubDir(paths, hub, externalHubs);
}

export function toRuleSegment(
  layer: RuleSegment['layer'],
  source: string,
  name: string,
  rawText: string,
  sourcePath: string,
): RuleSegment {
  const normalizedRaw = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd();
  const parsed = parseRuleFrontmatter(normalizedRaw);
  return {
    layer,
    source,
    name,
    content: parsed.body.trimEnd(),
    rawContent: normalizedRaw,
    sourcePath,
    activation: parsed.activation,
    trigger: parsed.trigger,
  };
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
  externalHubs?: Record<string, string>,
): Promise<Record<string, SourcedMcpEntry>> {
  const parsed = parseScopedRef(ref, defaultHub);
  assertHubReferenceAllowed(ownerScope, parsed.hub, hubMap, 'MCP', ref);

  const hubDir = hubDirOf(paths, parsed.hub, hubMap, externalHubs);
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

export async function resolveSystemInternal(
  paths: HubPaths,
  machine: MachineConfig,
  hubMapArg?: ReadonlyMap<HubId, DiscoveredHub>,
): Promise<ResolvedSystemConfig> {
  const hubMap = hubMapArg ?? (await discoverHubs(paths, machine.external_hubs));
  const systemDir = paths.systemDir;
  await assertPathInsideHubDir(systemDir, paths.homeDir, '系统级 system 目录');

  const loadedConfig = await loadSystemConfig(systemDir);
  const ruleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const mcpServers: Record<string, McpServerConfig> = {};

  if (loadedConfig.exists && loadedConfig.config) {
    const config = loadedConfig.config;

    for (const parentRef of config.extends ?? []) {
      const parsed = parseScopedRef(parentRef, 'system');
      assertHubReferenceAllowed('system', parsed.hub, hubMap, 'Profile', parentRef);
    }

    ruleSegments.push(
      ...(await collectProfileRules(systemDir, 'global', 'system', config.rules, systemDir)),
    );

    for (const skillRef of config.skills ?? []) {
      const parsed = parseScopedRef(skillRef, 'system');
      assertHubReferenceAllowed('system', parsed.hub, hubMap, 'Skill', skillRef);
      const skillHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
      const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
      await assertPathInsideHubDir(sourceDir, skillHubDir, `系统级 Skill "${parsed.name}"`);
      skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
    }

    for (const agentRef of config.agents ?? []) {
      const parsed = parseScopedRef(agentRef, 'system');
      assertHubReferenceAllowed('system', parsed.hub, hubMap, 'Agent', agentRef);
      const agentHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
      const fileName = parsed.name.endsWith('.md') ? parsed.name : `${parsed.name}.md`;
      const sourcePath = path.join(agentHubDir, 'agents', fileName);
      await assertPathInsideHubDir(sourcePath, agentHubDir, `系统级 Agent "${parsed.name}"`);
      const content = await readTextIfExists(sourcePath);
      if (content !== undefined) {
        agentMap.set(parsed.name, {
          name: parsed.name,
          sourceHub: parsed.hub,
          sourcePath,
          content: content.replace(/\r\n/g, '\n').trimEnd(),
        });
      }
    }

    for (const mcpRef of config.mcp ?? []) {
      const entries = await resolveMcpRefWithSource(
        paths,
        'system',
        'system',
        mcpRef,
        hubMap,
        machine.external_hubs,
      );
      for (const [serverName, entry] of Object.entries(entries)) {
        assertHubReferenceAllowed('system', entry.sourceHub, hubMap, 'MCP', mcpRef);
        mcpServers[serverName] = entry.config;
      }
    }
  } else {
    ruleSegments.push(
      ...(await collectProfileRules(systemDir, 'global', 'system', undefined, systemDir)),
    );
  }

  const globalMcpPath = path.join(systemDir, 'mcp.yaml');
  if (await readTextIfExists(globalMcpPath)) {
    await assertPathInsideHubDir(globalMcpPath, systemDir, '系统级 MCP 配置');
    const globalMcp = await loadMcpRegistry(globalMcpPath);
    Object.assign(mcpServers, globalMcp.servers);
  }

  // Fail-Closed 终检：确保返回的所有系统级资产不引用 isolated: true 配置库且路径不溢出
  const skills = Array.from(skillMap.values());
  const agents = Array.from(agentMap.values());
  for (const skill of skills) {
    assertHubReferenceAllowed('system', skill.sourceHub, hubMap, 'Skill', skill.name);
    const skillHubDir = hubDirOf(paths, skill.sourceHub, hubMap, machine.external_hubs);
    await assertPathInsideHubDir(skill.sourceDir, skillHubDir, `系统级 Skill "${skill.name}"`);
  }
  for (const agent of agents) {
    assertHubReferenceAllowed('system', agent.sourceHub, hubMap, 'Agent', agent.name);
    const agentHubDir = hubDirOf(paths, agent.sourceHub, hubMap, machine.external_hubs);
    await assertPathInsideHubDir(agent.sourcePath, agentHubDir, `系统级 Agent "${agent.name}"`);
  }

  return {
    hub: 'system',
    globalDir: systemDir,
    hasSystemConfig: loadedConfig.exists,
    targets: [...machine.global_targets],
    skillLinkMode: machine.skill_link_mode,
    ruleSegments,
    skills,
    agents,
    mcpServers,
    ...(loadedConfig.config?.settings ? { settings: loadedConfig.config.settings } : {}),
    ...(loadedConfig.config?.ignore ? { ignore: loadedConfig.config.ignore } : {}),
  };
}

/** 解析系统级（Layer 0 / User Scope）资产（<home>/system/config.yaml + system/mcp.yaml）。 */
export async function resolveSystem(homeDir: string): Promise<ResolvedSystemConfig> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  return resolveSystemInternal(paths, machine);
}

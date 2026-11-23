import path from 'node:path';
import { isDir, readTextIfExists } from '../../infra/fsutil.js';
import type {
  HubKind,
  MachineConfig,
  McpServerConfig,
  SkillLinkMode,
  TargetId,
  TargetOptions,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import {
  parseRuleFrontmatter,
  type RuleActivation,
  type RuleTriggerMetadata,
} from '../sync/target-registry.js';
import { getHubPaths, type HubPaths } from './home.js';
import {
  assertPathInsideHubDir,
  listMarkdownFiles,
  loadGlobalProfile,
  loadMachineConfig,
  loadMcpRegistry,
} from './loader.js';

/** 合并后的单段规则内容（含激活模式与触发元数据）。 */
export interface RuleSegment {
  readonly layer: 'global' | 'profile' | 'overlay';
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
  readonly sourceHub: HubKind;
  readonly sourceDir: string;
}

/** 解析后的 Agent 角色定义引用。 */
export interface ResolvedAgentRef {
  readonly name: string;
  readonly sourceHub: HubKind;
  readonly sourcePath: string;
  readonly content: string;
}

/** 系统级（Layer 0 / User Scope）解析结果（Fail-Closed 仅允许 personal 或 system 域资产）。 */
export interface ResolvedSystemConfig {
  readonly hub: 'personal' | 'system';
  readonly globalDir: string;
  /** 是否存在显式声明的 personal/global/profile.yaml */
  readonly hasGlobalProfile: boolean;
  readonly targets: TargetId[];
  readonly skillLinkMode: SkillLinkMode;
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  readonly mcpServers: Record<string, McpServerConfig>;
}

/** 项目继承链中剥离的系统级审计摘要（System Scope ∩ Project Scope = ∅）。 */
export interface InheritedSystemAudit {
  /** Profile extends 链中是否声明了 personal:global（或简写 global） */
  readonly declaredInExtends: boolean;
  /** 从项目继承链中剥离的系统级 Profile key 列表 */
  readonly strippedProfileKeys: readonly string[];
  /** 当前系统级生效规则文件名列表 */
  readonly systemRuleNames: readonly string[];
  /** 当前系统级生效 Skill 名称列表 */
  readonly systemSkillNames: readonly string[];
  /** 当前系统级生效 MCP Server 名称列表 */
  readonly systemMcpNames: readonly string[];
}

/** 项目级（Project Scope）确定性合并后的增量配置（已与 System Scope 去重隔离）。 */
export interface ResolvedProjectConfig {
  readonly projectName: string;
  readonly projectPath: string;
  readonly hub: HubKind;
  readonly profile: string;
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
}

export interface SourcedMcpEntry {
  readonly config: McpServerConfig;
  readonly sourceHub: HubKind;
}

export function hubDirOf(paths: HubPaths, hub: HubKind): string {
  if (hub === 'personal') {
    return paths.personalDir;
  }
  if (hub === 'system') {
    return paths.systemDir;
  }
  return paths.companyDir;
}

export function assertIsolation(ownerHub: HubKind, ref: string, kind: string): void {
  if (ownerHub === 'personal' && ref.trim().startsWith('company:')) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：personal 项目禁止引用 company 域${kind} "${ref}"`,
      1,
    );
  }
}

function assertSystemPersonalRef(ref: string, kind: string): void {
  if (ref.trim().startsWith('company:')) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `系统级隔离违规：系统级配置严禁引用 company 域${kind} "${ref}"`,
      1,
    );
  }
}

export function parseScopedName(ref: string, defaultHub: HubKind): { hub: HubKind; name: string } {
  const idx = ref.indexOf(':');
  if (idx === -1) {
    return { hub: defaultHub, name: ref.trim() };
  }
  const prefix = ref.slice(0, idx).trim();
  const name = ref.slice(idx + 1).trim();
  if (prefix !== 'personal' && prefix !== 'company' && prefix !== 'system') {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `无效的域前缀 "${prefix}": ${ref}`, 2);
  }
  return { hub: prefix as HubKind, name };
}

export function toRuleSegment(
  layer: 'global' | 'profile' | 'overlay',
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
  layer: 'global' | 'profile',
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
  ownerHub: HubKind,
  defaultHub: HubKind,
  ref: string,
): Promise<Record<string, SourcedMcpEntry>> {
  assertIsolation(ownerHub, ref, 'MCP');
  const { hub, name } = parseScopedName(ref, defaultHub);
  if (ownerHub === 'personal' && hub === 'company') {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：personal 项目禁止引用 company 域 MCP "${ref}"`,
      1,
    );
  }

  const hubDir = hubDirOf(paths, hub);
  const candidate = name.endsWith('.yaml')
    ? path.join(hubDir, name)
    : path.join(hubDir, 'mcp', `${name}.yaml`);
  await assertPathInsideHubDir(candidate, hubDir, `MCP 配置 "${ref}"`);

  const text = await readTextIfExists(candidate);
  if (text !== undefined) {
    const registry = await loadMcpRegistry(candidate);
    const out: Record<string, SourcedMcpEntry> = {};
    for (const [serverName, config] of Object.entries(registry.servers)) {
      out[serverName] = { config, sourceHub: hub };
    }
    return out;
  }

  // personal 域不再 fallback 到 personal/mcp/personal.yaml；
  // company 域允许按 server 名从 company/mcp/company.yaml 精准拾取同名条目（绝不扩散其它 server）
  if (hub === 'company' && !name.endsWith('.yaml')) {
    const companyPoolPath = path.join(hubDir, 'mcp', 'company.yaml');
    const pool = await loadMcpRegistry(companyPoolPath);
    const matched = pool.servers[name];
    if (matched) {
      return { [name]: { config: matched, sourceHub: 'company' } };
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
): Promise<ResolvedSystemConfig> {
  const explicitSystemDir = machine.hubs.system?.trim();
  const configuredSystemDir = explicitSystemDir
    ? path.resolve(explicitSystemDir).replaceAll('\\', '/')
    : paths.systemDir;
  const isSystemRoot = await isDir(configuredSystemDir);

  const globalDir = isSystemRoot ? configuredSystemDir : path.join(paths.personalDir, 'global');
  const ownerRootDir = isSystemRoot ? configuredSystemDir : paths.personalDir;
  const systemHub: 'personal' | 'system' = isSystemRoot ? 'system' : 'personal';
  await assertPathInsideHubDir(globalDir, ownerRootDir, '系统级 global 目录');

  const loadedProfile = await loadGlobalProfile(
    isSystemRoot ? configuredSystemDir : paths.personalDir,
    isSystemRoot,
  );
  const ruleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const mcpServers: Record<string, McpServerConfig> = {};

  if (loadedProfile.exists && loadedProfile.config) {
    const config = loadedProfile.config;

    for (const parentRef of config.extends ?? []) {
      assertSystemPersonalRef(parentRef, 'Profile');
      const parsed = parseScopedName(parentRef, systemHub);
      if (parsed.hub !== 'personal' && parsed.hub !== 'system') {
        throw new AgentHubError(
          'ISOLATION_VIOLATION',
          `系统级隔离违规：系统 Profile 禁止继承非受信任 Profile "${parentRef}"`,
          1,
        );
      }
    }

    ruleSegments.push(
      ...(await collectProfileRules(
        globalDir,
        'global',
        isSystemRoot ? 'system:global' : 'personal:global',
        config.rules,
        ownerRootDir,
      )),
    );

    for (const skillRef of config.skills ?? []) {
      assertSystemPersonalRef(skillRef, 'Skill');
      const parsed = parseScopedName(skillRef, systemHub);
      if (parsed.hub !== 'personal' && parsed.hub !== 'system') {
        throw new AgentHubError(
          'ISOLATION_VIOLATION',
          `系统级隔离违规：系统级 Skill "${skillRef}" 必须归属 personal 或 system 域`,
          1,
        );
      }
      const skillHubDir = parsed.hub === 'system' ? configuredSystemDir : paths.personalDir;
      const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
      await assertPathInsideHubDir(sourceDir, skillHubDir, `系统级 Skill "${parsed.name}"`);
      skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
    }

    for (const agentRef of config.agents ?? []) {
      assertSystemPersonalRef(agentRef, 'Agent');
      const parsed = parseScopedName(agentRef, systemHub);
      if (parsed.hub !== 'personal' && parsed.hub !== 'system') {
        throw new AgentHubError(
          'ISOLATION_VIOLATION',
          `系统级隔离违规：系统级 Agent "${agentRef}" 必须归属 personal 或 system 域`,
          1,
        );
      }
      const agentHubDir = parsed.hub === 'system' ? configuredSystemDir : paths.personalDir;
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
      assertSystemPersonalRef(mcpRef, 'MCP');
      const entries = await resolveMcpRefWithSource(paths, 'personal', systemHub, mcpRef);
      for (const [serverName, entry] of Object.entries(entries)) {
        if (entry.sourceHub !== 'personal' && entry.sourceHub !== 'system') {
          throw new AgentHubError(
            'ISOLATION_VIOLATION',
            `系统级隔离违规：系统级 MCP "${serverName}" 必须归属 personal 或 system 域`,
            1,
          );
        }
        mcpServers[serverName] = entry.config;
      }
    }
  } else {
    // 兼容模式：缺失 profile.yaml 时仅扫描 rules/*.md
    ruleSegments.push(
      ...(await collectProfileRules(
        globalDir,
        'global',
        isSystemRoot ? 'system:global' : 'personal:global',
        undefined,
        ownerRootDir,
      )),
    );
  }

  // 系统级 MCP 唯一收口于 mcp.yaml
  const globalMcpPath = path.join(globalDir, 'mcp.yaml');
  if (await readTextIfExists(globalMcpPath)) {
    await assertPathInsideHubDir(globalMcpPath, ownerRootDir, '系统级 MCP 配置');
    const globalMcp = await loadMcpRegistry(globalMcpPath);
    Object.assign(mcpServers, globalMcp.servers);
  }

  // Fail-Closed 终检：确保返回的所有系统级资产严格归属 personal/system 域且路径不溢出
  const skills = Array.from(skillMap.values());
  const agents = Array.from(agentMap.values());
  for (const skill of skills) {
    if (skill.sourceHub !== 'personal' && skill.sourceHub !== 'system') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `系统级隔离违规：Skill "${skill.name}" 来源域非法 (${skill.sourceHub})`,
        1,
      );
    }
    const skillHubDir = skill.sourceHub === 'system' ? configuredSystemDir : paths.personalDir;
    await assertPathInsideHubDir(skill.sourceDir, skillHubDir, `系统级 Skill "${skill.name}"`);
  }
  for (const agent of agents) {
    if (agent.sourceHub !== 'personal' && agent.sourceHub !== 'system') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `系统级隔离违规：Agent "${agent.name}" 来源域非法 (${agent.sourceHub})`,
        1,
      );
    }
    const agentHubDir = agent.sourceHub === 'system' ? configuredSystemDir : paths.personalDir;
    await assertPathInsideHubDir(agent.sourcePath, agentHubDir, `系统级 Agent "${agent.name}"`);
  }

  const targets = Array.isArray(machine.targets)
    ? [...machine.targets]
    : [...machine.targets.global];

  return {
    hub: systemHub,
    globalDir,
    hasGlobalProfile: loadedProfile.exists,
    targets,
    skillLinkMode: machine.skill_link_mode,
    ruleSegments,
    skills,
    agents,
    mcpServers,
  };
}

/**
 * 解析系统级（Layer 0 / User Scope）资产：
 * - 读取 `personal/global/profile.yaml`（缺失时 rules 兼容扫描 `global/rules/*.md`，skills 为空）
 * - 读取 `personal/global/mcp.yaml`（无 `personal/mcp/personal.yaml` fallback）
 * - 强制 Fail-Closed 校验所有资产归属 `personalDir` 且 `sourceHub === 'personal'`
 */
export async function resolveSystem(homeDir: string): Promise<ResolvedSystemConfig> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  return resolveSystemInternal(paths, machine);
}

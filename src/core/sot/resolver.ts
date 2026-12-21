import { pathIdentityKey } from '../../infra/fsutil.js';
import type { BundleSettings, McpServerConfig } from '../../schema/index.js';
import { DEFAULT_TARGETS } from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { type AssetPoolRoots, resolveAssetPool, type UnmatchedAssetRef } from './asset-pool.js';
import { loadProjectOverrideIfExists, resolveFlatProfileChain } from './flat-config.js';
import { getHubPaths } from './home.js';
import { loadMachineConfig } from './loader.js';
import { hasRepoLocalConfig, resolveRepoLocalProject } from './local-resolver.js';
import { toRuleSegment } from './rule-segment.js';
import {
  type InheritedSystemAudit,
  type ResolvedAgentRef,
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  type RuleSegment,
  resolveSystemInternal,
} from './system-resolver.js';

export {
  collectProfileRules,
  hubDirOf,
  type InheritedSystemAudit,
  type ResolvedAgentRef,
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  type ResolvedSystemConfig,
  type RuleSegment,
  resolveSystem,
} from './system-resolver.js';

function appendUniqueStrings(target: string[], items: readonly string[] | undefined): void {
  if (!items) {
    return;
  }
  for (const item of items) {
    if (!target.includes(item)) {
      target.push(item);
    }
  }
}

function mergeBundleSettings(
  layers: readonly (BundleSettings | undefined)[],
): BundleSettings | undefined {
  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  const hooks: Record<string, unknown> = {};
  let hasSettings = false;

  for (const layer of layers) {
    if (!layer) {
      continue;
    }
    hasSettings = true;
    appendUniqueStrings(allow, layer.permissions?.allow);
    appendUniqueStrings(ask, layer.permissions?.ask);
    appendUniqueStrings(deny, layer.permissions?.deny);
    if (layer.hooks) {
      for (const [k, v] of Object.entries(layer.hooks)) {
        hooks[k] = v;
      }
    }
  }

  if (!hasSettings) {
    return undefined;
  }

  const hasPermissions = allow.length > 0 || ask.length > 0 || deny.length > 0;
  const hasHooks = Object.keys(hooks).length > 0;
  if (!hasPermissions && !hasHooks) {
    return undefined;
  }

  return {
    ...(hasPermissions
      ? {
          permissions: {
            ...(allow.length > 0 ? { allow } : {}),
            ...(ask.length > 0 ? { ask } : {}),
            ...(deny.length > 0 ? { deny } : {}),
          },
        }
      : {}),
    ...(hasHooks ? { hooks } : {}),
  };
}

function mergeIgnoreLists(
  layers: readonly (readonly string[] | undefined)[],
): string[] | undefined {
  const out: string[] = [];
  for (const layer of layers) {
    appendUniqueStrings(out, layer);
  }
  return out.length > 0 ? out : undefined;
}

const MCP_SOURCE_FLAT = 'global' as const;

/**
 * 确定性合成项目级扁平配置（Layer 1 repo-local → Layer 2 profiles/<id>.yaml → Layer 3 projects/<name>.yaml），
 * 并严格与 Layer 0 全局底座（`<home>/config.yaml`）正交去重：
 * - 越靠后的层优先级越高：同名 skills/agents/mcp 覆盖先声明，规则按层追加；
 * - settings permissions 与 ignore 去重合并；
 * - 自动剔除已在全局 config 挂载的同源 Skill / Agent、同名已启用 MCP，以及重复内联的全局规则文件。
 */
export async function resolveProject(
  homeDir: string,
  projectName: string,
): Promise<ResolvedProjectConfig> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const binding = machine.projects[projectName];
  if (!binding) {
    throw new AgentHubError(
      'PROJECT_NOT_FOUND',
      `项目 "${projectName}" 未在 machine.yaml 中注册`,
      2,
    );
  }

  const system = await resolveSystemInternal(paths, machine);
  const projectOverride = await loadProjectOverrideIfExists(paths, projectName);
  const override = projectOverride?.config;
  const repoLocal =
    binding.path && (await hasRepoLocalConfig(binding.path))
      ? await resolveRepoLocalProject(binding.path)
      : undefined;

  const effectiveProfile = override?.profile ?? binding.profile ?? 'default';
  const profileExtends = override?.extends ?? [];
  const profileChain = await resolveFlatProfileChain(paths, [effectiveProfile, ...profileExtends]);

  const roots: AssetPoolRoots = {
    rootDir: paths.homeDir,
    rulesDir: paths.rulesDir,
    skillsDir: paths.skillsDir,
    agentsDir: paths.agentsDir,
    mcpPath: paths.mcpPath,
  };

  const rawRuleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const sourcedMcpMap = new Map<string, { config: McpServerConfig }>();
  const unmatchedAssets: UnmatchedAssetRef[] = [];

  // Layer 1: Repo-local (.agenthub/) 随仓共享基线
  if (repoLocal) {
    rawRuleSegments.push(...repoLocal.ruleSegments);
    for (const skill of repoLocal.skills) {
      skillMap.set(skill.name, skill);
    }
    for (const agent of repoLocal.agents) {
      agentMap.set(agent.name, agent);
    }
    for (const [serverName, cfg] of Object.entries(repoLocal.mcpServers)) {
      sourcedMcpMap.set(serverName, { config: cfg });
    }
  }

  // Layer 2: profiles/<id>.yaml（extends 链，基础在前；规则按声明顺序追加，同名覆盖）
  for (const node of profileChain) {
    const pool = await resolveAssetPool(
      roots,
      {
        rules: node.config.rules,
        skills: node.config.skills,
        agents: node.config.agents,
        mcp: node.config.mcp ?? [],
      },
      { layer: 'profile', sourceLabel: `profiles/${node.id}.yaml` },
    );
    unmatchedAssets.push(...pool.unmatched);
    rawRuleSegments.push(...pool.ruleSegments);
    for (const skill of pool.skills) {
      skillMap.set(skill.name, skill);
    }
    for (const agent of pool.agents) {
      agentMap.set(agent.name, agent);
    }
    for (const [serverName, cfg] of Object.entries(pool.mcpServers)) {
      sourcedMcpMap.set(serverName, { config: cfg });
    }
  }

  // Layer 3: projects/<name>.yaml（通用 6 大块 + inline_rules）
  if (override && projectOverride) {
    const pool = await resolveAssetPool(
      roots,
      {
        rules: override.rules,
        skills: override.skills,
        agents: override.agents,
        mcp: override.mcp ?? [],
      },
      { layer: 'overlay', sourceLabel: `projects/${projectName}.yaml` },
    );
    unmatchedAssets.push(...pool.unmatched);
    rawRuleSegments.push(...pool.ruleSegments);
    for (const skill of pool.skills) {
      skillMap.set(skill.name, skill);
    }
    for (const agent of pool.agents) {
      agentMap.set(agent.name, agent);
    }
    for (const [serverName, cfg] of Object.entries(pool.mcpServers)) {
      sourcedMcpMap.set(serverName, { config: cfg });
    }
    if (override.inline_rules !== undefined && override.inline_rules.trim() !== '') {
      rawRuleSegments.push(
        toRuleSegment(
          'overlay',
          `projects/${projectName}.yaml`,
          'inline_rules',
          override.inline_rules,
          projectOverride.filePath,
        ),
      );
    }
  }

  // 与 Layer 0 全局底座严格正交去重：同源全局规则文件不再重复内联进项目
  const systemRulePathKeys = new Set(
    system.ruleSegments
      .map((seg) => seg.sourcePath)
      .filter((p): p is string => p !== undefined)
      .map((p) => pathIdentityKey(p)),
  );
  const seenRuleSourceKeys = new Set<string>();
  const ruleSegments = rawRuleSegments.filter((seg) => {
    if (!seg.sourcePath) {
      return true;
    }
    const key = pathIdentityKey(seg.sourcePath);
    if (systemRulePathKeys.has(key) || seenRuleSourceKeys.has(key)) {
      return false;
    }
    seenRuleSourceKeys.add(key);
    return true;
  });

  // Skills：同名同源剔除（全局已挂载），不同源允许项目级覆盖
  const systemSkillMap = new Map(system.skills.map((s) => [s.name, s]));
  const skills: ResolvedSkillRef[] = [];
  const deduplicatedSkills: ResolvedSkillRef[] = [];
  for (const skill of skillMap.values()) {
    const sysSkill = systemSkillMap.get(skill.name);
    if (sysSkill && pathIdentityKey(sysSkill.sourceDir) === pathIdentityKey(skill.sourceDir)) {
      deduplicatedSkills.push(skill);
    } else {
      skills.push(skill);
    }
  }

  // Agents：同名同源剔除（全局已挂载），不同源允许项目级覆盖
  const systemAgentMap = new Map(system.agents.map((a) => [a.name, a]));
  const agents: ResolvedAgentRef[] = [];
  const deduplicatedAgents: string[] = [];
  for (const agent of agentMap.values()) {
    const sysAgent = systemAgentMap.get(agent.name);
    if (sysAgent && pathIdentityKey(sysAgent.sourcePath) === pathIdentityKey(agent.sourcePath)) {
      deduplicatedAgents.push(agent.name);
    } else {
      agents.push(agent);
    }
  }

  // MCP：全局已启用的同名 server 从项目级剔除
  const mcpServers: Record<string, McpServerConfig> = {};
  const deduplicatedMcpServers: string[] = [];
  for (const [serverName, entry] of sourcedMcpMap.entries()) {
    const sysServer = system.mcpServers[serverName];
    if (sysServer && sysServer.enabled !== false) {
      deduplicatedMcpServers.push(serverName);
      continue;
    }
    mcpServers[serverName] = entry.config;
  }

  const inheritedSystem: InheritedSystemAudit = {
    declaredInExtends: false,
    strippedProfileKeys: [],
    systemRuleNames: system.ruleSegments.map((s) => s.name),
    systemSkillNames: system.skills.map((s) => s.name),
    systemMcpNames: Object.entries(system.mcpServers)
      .filter(([, cfg]) => cfg.enabled !== false)
      .map(([name]) => name)
      .sort((a, b) => a.localeCompare(b)),
  };

  const targets = override?.targets ??
    binding.targets ??
    machine.global_targets ?? [...DEFAULT_TARGETS];
  const gitExclude = override?.git_exclude ?? binding.git_exclude ?? false;

  const mergedSettings = mergeBundleSettings([
    repoLocal?.settings,
    ...profileChain.map((n) => n.config.settings),
    override?.settings,
  ]);
  const mergedIgnore = mergeIgnoreLists([
    repoLocal?.ignore,
    ...profileChain.map((n) => n.config.ignore),
    override?.ignore,
  ]);

  return {
    projectName,
    projectPath: binding.path,
    hub: MCP_SOURCE_FLAT,
    profile: effectiveProfile,
    ...(profileExtends.length > 0 ? { profileExtends: [...profileExtends] } : {}),
    targets: [...targets],
    gitExclude,
    skillLinkMode: binding.skill_link_mode ?? machine.skill_link_mode,
    explicitProjectSkillLinkMode: binding.skill_link_mode,
    targetOverrides: binding.target_overrides,
    ruleSegments,
    skills,
    deduplicatedSkills,
    agents,
    ...(deduplicatedAgents.length > 0 ? { deduplicatedAgents } : {}),
    mcpServers,
    deduplicatedMcpServers: deduplicatedMcpServers.sort((a, b) => a.localeCompare(b)),
    inheritedSystem,
    ...(unmatchedAssets.length > 0 ? { unmatchedAssets } : {}),
    ...(mergedSettings ? { settings: mergedSettings } : {}),
    ...(mergedIgnore ? { ignore: mergedIgnore } : {}),
  };
}

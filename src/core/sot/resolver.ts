import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { BundleSettings, McpServerConfig } from '../../schema/index.js';
import { DEFAULT_TARGETS } from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths } from './home.js';
import {
  assertHubReferenceAllowed,
  assertPathInsideHubDir,
  discoverHubs,
  loadMachineConfig,
  loadOverlayConfig,
  loadOverlayMarkdown,
  parseScopedRef,
  resolveProfileChain,
} from './loader.js';
import { hasRepoLocalConfig, resolveRepoLocalProject } from './local-resolver.js';
import {
  collectProfileRules,
  hubDirOf,
  type InheritedSystemAudit,
  type ResolvedAgentRef,
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  type RuleSegment,
  resolveMcpRefWithSource,
  resolveSystemInternal,
  type SourcedMcpEntry,
  stableMcpSignature,
  toRuleSegment,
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

/**
 * 确定性合并项目级 SoT（Layer 2 profile+extends → Layer 3 overlay），并严格与系统级正交隔离：
 * - 自动与 `resolveSystem` 做同源差集过滤（剔除同名同源 Skill 与系统级重复 MCP）
 * - 元数据驱动隔离：禁止跨库引用 `isolated: true` 配置库的资产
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

  const hubMap = await discoverHubs(paths, machine.external_hubs);
  const ownerHub = binding.hub;
  const ownerManifest = hubMap.get(ownerHub)?.manifest;
  const hubDir = hubDirOf(paths, ownerHub, hubMap, machine.external_hubs);
  const overlayDir = path.join(hubDir, 'overlays', projectName);
  const overlayYamlPath = path.join(overlayDir, 'overlay.yaml');
  const overlayMdPath = path.join(overlayDir, 'overlay.md');

  const overlayYamlText = await readTextIfExists(overlayYamlPath);
  const overlay = overlayYamlText ? await loadOverlayConfig(overlayYamlPath) : undefined;
  if (overlay?.hub && overlay.hub !== ownerHub) {
    assertHubReferenceAllowed(ownerHub, overlay.hub, hubMap, 'Overlay', projectName);
    if (ownerManifest?.isolated) {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `域隔离违规：受控隔离项目 "${projectName}" 的 overlay.yaml 不得声明跨库 hub: ${overlay.hub}`,
        1,
      );
    }
  }

  const system = await resolveSystemInternal(paths, machine, hubMap);
  const repoLocal =
    binding.path && (await hasRepoLocalConfig(binding.path))
      ? await resolveRepoLocalProject(binding.path)
      : undefined;
  const effectiveProfile = overlay?.profile ?? binding.profile;
  const profileChain = await resolveProfileChain(
    paths,
    ownerHub,
    effectiveProfile,
    hubMap,
    machine.external_hubs,
  );

  const ruleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const sourcedMcpMap = new Map<string, SourcedMcpEntry>();

  // Layer 1: Repo-local (.agenthub/) 基线资产
  if (repoLocal) {
    ruleSegments.push(...repoLocal.ruleSegments);
    for (const skill of repoLocal.skills) {
      skillMap.set(skill.name, skill);
    }
    for (const agent of repoLocal.agents) {
      agentMap.set(agent.name, agent);
    }
    for (const [serverName, cfg] of Object.entries(repoLocal.mcpServers)) {
      sourcedMcpMap.set(serverName, { config: cfg, sourceHub: 'repo-local' });
    }
  }

  for (const node of profileChain) {
    const nodeHubDir = hubDirOf(paths, node.hub, hubMap, machine.external_hubs);
    ruleSegments.push(
      ...(await collectProfileRules(node.dir, 'profile', node.key, node.config.rules, nodeHubDir)),
    );

    for (const skillRef of node.config.skills ?? []) {
      const parsed = parseScopedRef(skillRef, node.hub);
      assertHubReferenceAllowed(ownerHub, parsed.hub, hubMap, 'Skill', skillRef);
      const skillHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
      const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
      await assertPathInsideHubDir(sourceDir, skillHubDir, `Skill "${parsed.name}"`);
      skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
    }

    for (const agentRef of node.config.agents ?? []) {
      const parsed = parseScopedRef(agentRef, node.hub);
      assertHubReferenceAllowed(ownerHub, parsed.hub, hubMap, 'Agent', agentRef);
      const agentHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
      const fileName = parsed.name.endsWith('.md') ? parsed.name : `${parsed.name}.md`;
      const sourcePath = path.join(agentHubDir, 'agents', fileName);
      await assertPathInsideHubDir(sourcePath, agentHubDir, `Agent "${parsed.name}"`);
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

    for (const mcpRef of node.config.mcp ?? []) {
      const entries = await resolveMcpRefWithSource(
        paths,
        ownerHub,
        node.hub,
        mcpRef,
        hubMap,
        machine.external_hubs,
      );
      for (const [serverName, entry] of Object.entries(entries)) {
        sourcedMcpMap.set(serverName, entry);
      }
    }
  }

  // 同构 BundleSpec: Overlay 层的 rules / skills / agents / mcp
  if (overlay?.rules?.length) {
    ruleSegments.push(
      ...(await collectProfileRules(
        overlayDir,
        'overlay',
        `${ownerHub}:overlays/${projectName}`,
        overlay.rules,
        hubDir,
      )),
    );
  }

  for (const skillRef of overlay?.skills ?? []) {
    const parsed = parseScopedRef(skillRef, ownerHub);
    assertHubReferenceAllowed(ownerHub, parsed.hub, hubMap, 'Skill', skillRef);
    const skillHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
    const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
    await assertPathInsideHubDir(sourceDir, skillHubDir, `Overlay Skill "${parsed.name}"`);
    skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
  }

  for (const agentRef of overlay?.agents ?? []) {
    const parsed = parseScopedRef(agentRef, ownerHub);
    assertHubReferenceAllowed(ownerHub, parsed.hub, hubMap, 'Agent', agentRef);
    const agentHubDir = hubDirOf(paths, parsed.hub, hubMap, machine.external_hubs);
    const fileName = parsed.name.endsWith('.md') ? parsed.name : `${parsed.name}.md`;
    const sourcePath = path.join(agentHubDir, 'agents', fileName);
    await assertPathInsideHubDir(sourcePath, agentHubDir, `Overlay Agent "${parsed.name}"`);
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

  for (const mcpRef of overlay?.mcp ?? []) {
    const entries = await resolveMcpRefWithSource(
      paths,
      ownerHub,
      ownerHub,
      mcpRef,
      hubMap,
      machine.external_hubs,
    );
    for (const [serverName, entry] of Object.entries(entries)) {
      sourcedMcpMap.set(serverName, entry);
    }
  }

  const overlayMd = await loadOverlayMarkdown(overlayMdPath);
  if (overlayMd !== undefined && overlayMd.trim() !== '') {
    ruleSegments.push(
      toRuleSegment(
        'overlay',
        `${ownerHub}:overlays/${projectName}`,
        'overlay.md',
        overlayMd,
        overlayMdPath,
      ),
    );
  }

  // 与 System Scope 做同源差集过滤（Skills：同名同源剔除，不同源允许项目级覆盖）
  const systemSkillMap = new Map(system.skills.map((s) => [s.name, s]));
  const skills: ResolvedSkillRef[] = [];
  const deduplicatedSkills: ResolvedSkillRef[] = [];
  for (const skill of skillMap.values()) {
    const sysSkill = systemSkillMap.get(skill.name);
    if (
      sysSkill &&
      sysSkill.sourceHub === skill.sourceHub &&
      pathIdentityKey(sysSkill.sourceDir) === pathIdentityKey(skill.sourceDir)
    ) {
      deduplicatedSkills.push(skill);
    } else {
      skills.push(skill);
    }
  }

  // 与 System Scope 做同源差集过滤（MCP：系统级已启用的等价或同源 server 从项目级剔除）
  const mcpServers: Record<string, McpServerConfig> = {};
  const deduplicatedMcpServers: string[] = [];
  for (const [serverName, entry] of sourcedMcpMap.entries()) {
    const sysServer = system.mcpServers[serverName];
    const sourceIsolated =
      entry.sourceHub !== 'system' && Boolean(hubMap.get(entry.sourceHub)?.manifest.isolated);
    if (
      sysServer &&
      sysServer.enabled !== false &&
      (!sourceIsolated || stableMcpSignature(entry.config) === stableMcpSignature(sysServer))
    ) {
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

  const targets = overlay?.targets ?? binding.targets ?? machine.global_targets ?? [...DEFAULT_TARGETS];
  const gitExclude = overlay?.git_exclude ?? binding.git_exclude ?? Boolean(ownerManifest?.isolated);

  const mergedSettings = mergeBundleSettings(repoLocal?.settings, overlay?.settings);
  const mergedIgnore = mergeStringList(repoLocal?.ignore, overlay?.ignore);

  return {
    projectName,
    projectPath: binding.path,
    hub: ownerHub,
    profile: effectiveProfile,
    targets: [...targets],
    gitExclude,
    skillLinkMode: binding.skill_link_mode ?? machine.skill_link_mode,
    explicitProjectSkillLinkMode: binding.skill_link_mode,
    targetOverrides: binding.target_overrides,
    ruleSegments,
    skills,
    deduplicatedSkills,
    agents: Array.from(agentMap.values()),
    mcpServers,
    deduplicatedMcpServers: deduplicatedMcpServers.sort((a, b) => a.localeCompare(b)),
    inheritedSystem,
    ...(mergedSettings ? { settings: mergedSettings } : {}),
    ...(mergedIgnore ? { ignore: mergedIgnore } : {}),
  };
}

function mergeStringList(
  base?: readonly string[],
  extra?: readonly string[],
): string[] | undefined {
  if (!base?.length && !extra?.length) {
    return undefined;
  }
  return Array.from(new Set([...(base ?? []), ...(extra ?? [])]));
}

function mergeBundleSettings(
  base?: BundleSettings,
  override?: BundleSettings,
): BundleSettings | undefined {
  if (!base && !override) {
    return undefined;
  }
  const allow = mergeStringList(base?.permissions?.allow, override?.permissions?.allow);
  const ask = mergeStringList(base?.permissions?.ask, override?.permissions?.ask);
  const deny = mergeStringList(base?.permissions?.deny, override?.permissions?.deny);
  const hasPerms = Boolean(allow || ask || deny);
  const hooks =
    base?.hooks || override?.hooks ? { ...(base?.hooks ?? {}), ...(override?.hooks ?? {}) } : undefined;
  return {
    ...(hasPerms
      ? {
          permissions: {
            ...(allow ? { allow } : {}),
            ...(ask ? { ask } : {}),
            ...(deny ? { deny } : {}),
          },
        }
      : {}),
    ...(hooks ? { hooks } : {}),
  };
}

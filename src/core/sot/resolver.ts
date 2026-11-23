import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { McpServerConfig } from '../../schema/index.js';
import { DEFAULT_TARGETS } from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths } from './home.js';
import {
  assertPathInsideHubDir,
  loadMachineConfig,
  loadOverlayConfig,
  loadOverlayMarkdown,
  resolveProfileChain,
} from './loader.js';
import {
  assertIsolation,
  collectProfileRules,
  hubDirOf,
  type InheritedSystemAudit,
  parseScopedName,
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
 * 确定性合并项目级 SoT（Layer 1 profile+extends → Layer 2 overlay），并严格与系统级正交隔离：
 * - 兼容旧 Profile 中的 `extends: ["personal:global"]`，但将 `personal:global` 剥离至 `inheritedSystem`
 * - 自动与 `resolveSystem` 做同源差集过滤（剔除同名同源 Skill 与系统级重复 MCP）
 * - 强制执行域隔离：personal 项目禁止引用任何 company hub 资源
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
      `项目 "${projectName}" 未在 machine.local.yaml 中注册`,
      2,
    );
  }

  const ownerHub = binding.hub;
  const hubDir = hubDirOf(paths, ownerHub);
  const overlayDir = path.join(hubDir, 'overlays', projectName);
  const overlayYamlPath = path.join(overlayDir, 'overlay.yaml');
  const overlayMdPath = path.join(overlayDir, 'overlay.md');

  const overlayYamlText = await readTextIfExists(overlayYamlPath);
  const overlay = overlayYamlText ? await loadOverlayConfig(overlayYamlPath) : undefined;
  if (overlay && ownerHub === 'personal' && overlay.hub === 'company') {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：personal 项目 "${projectName}" 的 overlay.yaml 不得声明 hub: company`,
      1,
    );
  }

  const system = await resolveSystemInternal(paths, machine);
  const effectiveProfile = overlay?.profile ?? binding.profile;
  const profileChain = await resolveProfileChain(paths, ownerHub, effectiveProfile);

  const ruleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const sourcedMcpMap = new Map<string, SourcedMcpEntry>();
  const strippedProfileKeys: string[] = [];

  for (const node of profileChain) {
    // 兼容旧 extends: ["personal:global"]，但严格剥离至 inheritedSystem，不并入项目级投影
    if (node.key === 'personal:global') {
      strippedProfileKeys.push(node.key);
      continue;
    }

    const nodeHubDir = hubDirOf(paths, node.hub);
    ruleSegments.push(
      ...(await collectProfileRules(node.dir, 'profile', node.key, node.config.rules, nodeHubDir)),
    );

    for (const skillRef of node.config.skills ?? []) {
      assertIsolation(ownerHub, skillRef, 'Skill');
      const parsed = parseScopedName(skillRef, node.hub);
      const skillHubDir = hubDirOf(paths, parsed.hub);
      const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
      await assertPathInsideHubDir(sourceDir, skillHubDir, `Skill "${parsed.name}"`);
      skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
    }

    for (const agentRef of node.config.agents ?? []) {
      assertIsolation(ownerHub, agentRef, 'Agent');
      const parsed = parseScopedName(agentRef, node.hub);
      const agentHubDir = hubDirOf(paths, parsed.hub);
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
      const entries = await resolveMcpRefWithSource(paths, ownerHub, node.hub, mcpRef);
      for (const [serverName, entry] of Object.entries(entries)) {
        sourcedMcpMap.set(serverName, entry);
      }
    }
  }

  for (const skillRef of overlay?.extra_skills ?? []) {
    assertIsolation(ownerHub, skillRef, 'Skill');
    const parsed = parseScopedName(skillRef, ownerHub);
    const skillHubDir = hubDirOf(paths, parsed.hub);
    const sourceDir = path.join(skillHubDir, 'skills', parsed.name);
    await assertPathInsideHubDir(sourceDir, skillHubDir, `Overlay Skill "${parsed.name}"`);
    skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
  }

  for (const mcpRef of overlay?.extra_mcp ?? []) {
    const entries = await resolveMcpRefWithSource(paths, ownerHub, ownerHub, mcpRef);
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

  // 与 System Scope 做同源差集过滤（MCP：系统级已启用的同源或等价 server 从项目级剔除）
  const mcpServers: Record<string, McpServerConfig> = {};
  const deduplicatedMcpServers: string[] = [];
  for (const [serverName, entry] of sourcedMcpMap.entries()) {
    const sysServer = system.mcpServers[serverName];
    if (
      sysServer &&
      sysServer.enabled !== false &&
      (entry.sourceHub === 'personal' ||
        stableMcpSignature(entry.config) === stableMcpSignature(sysServer))
    ) {
      deduplicatedMcpServers.push(serverName);
      continue;
    }
    mcpServers[serverName] = entry.config;
  }

  const inheritedSystem: InheritedSystemAudit = {
    declaredInExtends: strippedProfileKeys.length > 0,
    strippedProfileKeys,
    systemRuleNames: system.ruleSegments.map((s) => s.name),
    systemSkillNames: system.skills.map((s) => s.name),
    systemMcpNames: Object.entries(system.mcpServers)
      .filter(([, cfg]) => cfg.enabled !== false)
      .map(([name]) => name)
      .sort((a, b) => a.localeCompare(b)),
  };

  const globalTargets = Array.isArray(machine.targets) ? machine.targets : machine.targets.global;
  const targets = overlay?.targets ?? binding.targets ?? globalTargets ?? [...DEFAULT_TARGETS];
  const gitExclude = overlay?.git_exclude ?? binding.git_exclude ?? ownerHub === 'company';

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
  };
}

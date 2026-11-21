import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind, McpServerConfig, SkillLinkMode, TargetId } from '../../schema/index.js';
import { DEFAULT_TARGETS } from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths, type HubPaths } from './home.js';
import {
  listMarkdownFiles,
  loadMachineConfig,
  loadMcpRegistry,
  loadOverlayConfig,
  loadOverlayMarkdown,
  resolveProfileChain,
} from './loader.js';

/** 合并后的单段规则内容。 */
export interface RuleSegment {
  readonly layer: 'global' | 'profile' | 'overlay';
  readonly source: string;
  readonly name: string;
  readonly content: string;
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

/** 三层 SoT 确定性合并后的项目完整配置。 */
export interface ResolvedProjectConfig {
  readonly projectName: string;
  readonly projectPath: string;
  readonly hub: HubKind;
  readonly profile: string;
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
  readonly skillLinkMode: SkillLinkMode;
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  readonly mcpServers: Record<string, McpServerConfig>;
}

function hubDirOf(paths: HubPaths, hub: HubKind): string {
  return hub === 'personal' ? paths.personalDir : paths.companyDir;
}

function assertIsolation(ownerHub: HubKind, ref: string, kind: string): void {
  if (ownerHub === 'personal' && ref.startsWith('company:')) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离违规：personal 项目禁止引用 company 域${kind} "${ref}"`,
      1,
    );
  }
}

function parseScopedName(ref: string, defaultHub: HubKind): { hub: HubKind; name: string } {
  const idx = ref.indexOf(':');
  if (idx === -1) {
    return { hub: defaultHub, name: ref.trim() };
  }
  const prefix = ref.slice(0, idx).trim();
  const name = ref.slice(idx + 1).trim();
  if (prefix !== 'personal' && prefix !== 'company') {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `无效的域前缀 "${prefix}": ${ref}`, 2);
  }
  return { hub: prefix, name };
}

async function collectProfileRules(
  profileDir: string,
  layer: 'global' | 'profile',
  sourceLabel: string,
  declaredRules?: string[],
): Promise<RuleSegment[]> {
  const rulesDir = path.join(profileDir, 'rules');
  const fileNames = declaredRules?.length ? declaredRules : await listMarkdownFiles(rulesDir);
  const segments: RuleSegment[] = [];

  for (const rawName of fileNames) {
    const fileName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    const fullPath = path.join(rulesDir, fileName);
    const content = await readTextIfExists(fullPath);
    if (content !== undefined && content.trim() !== '') {
      segments.push({
        layer,
        source: sourceLabel,
        name: fileName,
        content: content.replace(/\r\n/g, '\n').trimEnd(),
      });
    }
  }
  return segments;
}

async function resolveMcpRef(
  paths: HubPaths,
  ownerHub: HubKind,
  ref: string,
): Promise<Record<string, McpServerConfig>> {
  assertIsolation(ownerHub, ref, 'MCP');
  const { hub, name } = parseScopedName(ref, ownerHub);
  const hubDir = hubDirOf(paths, hub);
  const candidate = name.endsWith('.yaml')
    ? path.join(hubDir, name)
    : path.join(hubDir, 'mcp', `${name}.yaml`);
  const fallback = path.join(hubDir, 'mcp', `${hub}.yaml`);
  const text = await readTextIfExists(candidate);
  const targetPath = text !== undefined ? candidate : fallback;
  const registry = await loadMcpRegistry(targetPath);
  return registry.servers;
}

/**
 * 确定性合并三层 SoT（Layer 0 personal/global → Layer 1 profile+extends → Layer 2 overlay）。
 * 严格执行域隔离：personal 项目禁止引用任何 company hub 资源。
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

  const effectiveProfile = overlay?.profile ?? binding.profile;
  const profileChain = await resolveProfileChain(paths, ownerHub, effectiveProfile);

  // 严格域隔离：Layer 0 (personal:global) 仅在个人项目或 Profile 显式 extends personal:global 时生效
  // 公司项目若未显式 extends 个人规则，绝不强行注入个人全局规范
  const hasPersonalGlobal = profileChain.some((node) => node.key === 'personal:global');
  const globalDir = path.join(paths.personalDir, 'global');

  const ruleSegments: RuleSegment[] = [];
  const skillMap = new Map<string, ResolvedSkillRef>();
  const agentMap = new Map<string, ResolvedAgentRef>();
  const mcpServers: Record<string, McpServerConfig> = {};

  if (ownerHub === 'personal' && !hasPersonalGlobal) {
    ruleSegments.push(...(await collectProfileRules(globalDir, 'global', 'personal:global')));
    const globalMcp = await loadMcpRegistry(path.join(globalDir, 'mcp.yaml'));
    Object.assign(mcpServers, globalMcp.servers);
  }

  for (const node of profileChain) {
    const layer = node.key === 'personal:global' ? 'global' : 'profile';
    ruleSegments.push(...(await collectProfileRules(node.dir, layer, node.key, node.config.rules)));

    if (node.key === 'personal:global') {
      const globalMcp = await loadMcpRegistry(path.join(node.dir, 'mcp.yaml'));
      Object.assign(mcpServers, globalMcp.servers);
    }

    for (const skillRef of node.config.skills ?? []) {
      assertIsolation(ownerHub, skillRef, 'Skill');
      const parsed = parseScopedName(skillRef, node.hub);
      const sourceDir = path.join(hubDirOf(paths, parsed.hub), 'skills', parsed.name);
      skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
    }

    for (const agentRef of node.config.agents ?? []) {
      assertIsolation(ownerHub, agentRef, 'Agent');
      const parsed = parseScopedName(agentRef, node.hub);
      const fileName = parsed.name.endsWith('.md') ? parsed.name : `${parsed.name}.md`;
      const sourcePath = path.join(hubDirOf(paths, parsed.hub), 'agents', fileName);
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
      Object.assign(mcpServers, await resolveMcpRef(paths, node.hub, mcpRef));
    }
  }

  for (const skillRef of overlay?.extra_skills ?? []) {
    assertIsolation(ownerHub, skillRef, 'Skill');
    const parsed = parseScopedName(skillRef, ownerHub);
    const sourceDir = path.join(hubDirOf(paths, parsed.hub), 'skills', parsed.name);
    skillMap.set(parsed.name, { name: parsed.name, sourceHub: parsed.hub, sourceDir });
  }

  for (const mcpRef of overlay?.extra_mcp ?? []) {
    Object.assign(mcpServers, await resolveMcpRef(paths, ownerHub, mcpRef));
  }

  const overlayMd = await loadOverlayMarkdown(overlayMdPath);
  if (overlayMd !== undefined && overlayMd.trim() !== '') {
    ruleSegments.push({
      layer: 'overlay',
      source: `${ownerHub}:overlays/${projectName}`,
      name: 'overlay.md',
      content: overlayMd.replace(/\r\n/g, '\n').trimEnd(),
    });
  }

  const targets = overlay?.targets ?? binding.targets ?? [...DEFAULT_TARGETS];
  const gitExclude = overlay?.git_exclude ?? binding.git_exclude ?? ownerHub === 'company';

  return {
    projectName,
    projectPath: binding.path,
    hub: ownerHub,
    profile: effectiveProfile,
    targets: [...targets],
    gitExclude,
    skillLinkMode: machine.skill_link_mode,
    ruleSegments,
    skills: Array.from(skillMap.values()),
    agents: Array.from(agentMap.values()),
    mcpServers,
  };
}

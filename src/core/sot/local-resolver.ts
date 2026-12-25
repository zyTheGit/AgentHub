import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import { type McpServerConfig, type RepoConfig, RepoConfigSchema } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { BUILTIN_HUB_ID, getBuiltinRootDir, normalizeHubPath } from './home.js';
import {
  assertPathInsideHubDir,
  listMarkdownFiles,
  loadMcpRegistry,
  loadYamlWithSchema,
} from './loader.js';
import { normalizeSkillRef } from './rule-segment.js';
import {
  type ResolvedAgentRef,
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  type RuleSegment,
  toRuleSegment,
} from './system-resolver.js';

export interface RepoLocalPaths {
  readonly projectDir: string;
  readonly configDir: string;
  readonly configPath: string;
  readonly rulesDir: string;
  readonly skillsDir: string;
  readonly agentsDir: string;
  readonly mcpPath: string;
  readonly stateDir: string;
  readonly manifestPath: string;
  readonly fingerprintsPath: string;
}

/** 返回单仓自包含模式（`.agenthub/`）的标准路径集合。 */
export function getRepoLocalPaths(projectDir: string): RepoLocalPaths {
  const normalizedProject = normalizeHubPath(path.resolve(projectDir));
  const configDir = path.join(normalizedProject, '.agenthub');
  const stateDir = path.join(configDir, 'state');
  return {
    projectDir: normalizedProject,
    configDir,
    configPath: path.join(configDir, 'config.yaml'),
    rulesDir: path.join(configDir, 'rules'),
    skillsDir: path.join(configDir, 'skills'),
    agentsDir: path.join(configDir, 'agents'),
    mcpPath: path.join(configDir, 'mcp.yaml'),
    stateDir,
    manifestPath: path.join(stateDir, 'manifest.json'),
    fingerprintsPath: path.join(stateDir, 'fingerprints.json'),
  };
}

/** 检查项目目录下是否存在 `.agenthub/config.yaml`。 */
export async function hasRepoLocalConfig(projectDir: string): Promise<boolean> {
  if (!projectDir) {
    return false;
  }
  const paths = getRepoLocalPaths(projectDir);
  try {
    return (await stat(paths.configPath)).isFile();
  } catch {
    return false;
  }
}

/** 加载并校验 `<project>/.agenthub/config.yaml`。 */
export async function loadRepoLocalConfig(configPath: string): Promise<RepoConfig> {
  return loadYamlWithSchema(configPath, RepoConfigSchema, 'Repo-local config.yaml');
}

async function listSkillDirs(skillsDir: string): Promise<string[]> {
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function resolveLocalMcpServers(
  paths: RepoLocalPaths,
  declaredMcp: readonly string[] | undefined,
): Promise<Record<string, McpServerConfig>> {
  const servers: Record<string, McpServerConfig> = {};
  const rootMcpText = await readTextIfExists(paths.mcpPath);
  const rootRegistry = rootMcpText ? await loadMcpRegistry(paths.mcpPath) : { servers: {} };

  if (declaredMcp === undefined) {
    return { ...rootRegistry.servers };
  }

  for (const ref of declaredMcp) {
    if (ref.endsWith('.yaml') || ref.endsWith('.yml')) {
      const candidate = path.join(paths.configDir, ref);
      await assertPathInsideHubDir(candidate, paths.configDir, `Repo-local MCP "${ref}"`);
      const text = await readTextIfExists(candidate);
      if (text) {
        const reg = await loadMcpRegistry(candidate);
        Object.assign(servers, reg.servers);
      }
      continue;
    }

    if (rootRegistry.servers[ref]) {
      servers[ref] = rootRegistry.servers[ref];
      continue;
    }

    const subPath = path.join(paths.configDir, 'mcp', `${ref}.yaml`);
    await assertPathInsideHubDir(subPath, paths.configDir, `Repo-local MCP "${ref}"`);
    const subText = await readTextIfExists(subPath);
    if (subText) {
      const reg = await loadMcpRegistry(subPath);
      Object.assign(servers, reg.servers);
    }
  }

  return servers;
}

/**
 * 解析项目内自包含 `.agenthub/` 配置（零 `<AGENT_HUB_HOME>` 依赖）。
 * 返回与 `ResolvedProjectConfig` 兼容的结构，可直接驱动同步引擎与 CI 门禁。
 */
export async function resolveRepoLocalProject(projectDir: string): Promise<ResolvedProjectConfig> {
  const paths = getRepoLocalPaths(projectDir);
  const configText = await readTextIfExists(paths.configPath);
  if (configText === undefined) {
    throw new AgentHubError(
      'REPO_LOCAL_CONFIG_MISSING',
      `未找到项目内配置文件: ${paths.configPath}`,
      EXIT_CODES.ERROR,
    );
  }

  const config = await loadRepoLocalConfig(paths.configPath);

  const ruleFiles =
    config.rules !== undefined ? config.rules : await listMarkdownFiles(paths.rulesDir);
  const ruleSegments: RuleSegment[] = [];
  for (const rawName of ruleFiles) {
    const fileName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    const fullPath = path.join(paths.rulesDir, fileName);
    await assertPathInsideHubDir(fullPath, paths.configDir, `Repo-local 规则 "${fileName}"`);
    const content = await readTextIfExists(fullPath);
    if (content !== undefined && content.trim() !== '') {
      ruleSegments.push(toRuleSegment('repo-local', 'repo-local', fileName, content, fullPath));
    }
  }

  const skillEntries: Array<{ readonly path: string; readonly targets?: readonly string[] }> =
    config.skills !== undefined
      ? config.skills.map(normalizeSkillRef)
      : (await listSkillDirs(paths.skillsDir)).map((name) => ({ path: name }));
  const skills: ResolvedSkillRef[] = [];
  const builtinPrefix = `${BUILTIN_HUB_ID}:`;
  for (const { path: skillName, targets } of skillEntries) {
    const isBuiltin = skillName.startsWith(builtinPrefix);
    const resolvedName = isBuiltin ? skillName.slice(builtinPrefix.length).trim() : skillName;
    if (!resolvedName) {
      continue;
    }
    const baseRoot = isBuiltin ? getBuiltinRootDir() : paths.configDir;
    const sourceDir = isBuiltin
      ? path.join(baseRoot, 'skills', resolvedName)
      : path.join(paths.skillsDir, resolvedName);
    await assertPathInsideHubDir(
      sourceDir,
      baseRoot,
      isBuiltin ? `内置 Skill "${resolvedName}"` : `Repo-local Skill "${resolvedName}"`,
    );
    try {
      if ((await stat(sourceDir)).isDirectory()) {
        skills.push({
          name: resolvedName,
          sourceHub: isBuiltin ? BUILTIN_HUB_ID : 'repo-local',
          sourceDir,
          ...(targets ? { targets } : {}),
        });
      }
    } catch {
      // 声明了但目录尚未创建时忽略，交由后续检查或跳过
    }
  }

  const agentFiles =
    config.agents !== undefined ? config.agents : await listMarkdownFiles(paths.agentsDir);
  const agents: ResolvedAgentRef[] = [];
  for (const agentRef of agentFiles) {
    const fileName = agentRef.endsWith('.md') ? agentRef : `${agentRef}.md`;
    const sourcePath = path.join(paths.agentsDir, fileName);
    await assertPathInsideHubDir(sourcePath, paths.configDir, `Repo-local Agent "${agentRef}"`);
    const content = await readTextIfExists(sourcePath);
    if (content !== undefined) {
      agents.push({
        name: agentRef.replace(/\.md$/, ''),
        sourceHub: 'repo-local',
        sourcePath,
        content: content.replace(/\r\n/g, '\n').trimEnd(),
      });
    }
  }

  const mcpServers = await resolveLocalMcpServers(paths, config.mcp);
  const projectName = config.name ?? path.basename(paths.projectDir);

  return {
    projectName,
    projectPath: paths.projectDir,
    profile: 'repo-local',
    targets: [...config.targets],
    gitExclude: false,
    skillLinkMode: config.skill_link_mode ?? 'junction',
    ...(config.skill_link_mode ? { explicitProjectSkillLinkMode: config.skill_link_mode } : {}),
    ...(config.target_overrides ? { targetOverrides: config.target_overrides } : {}),
    ruleSegments,
    skills,
    deduplicatedSkills: [],
    agents,
    mcpServers,
    deduplicatedMcpServers: [],
    inheritedSystem: {
      declaredInExtends: false,
      strippedProfileKeys: [],
      systemRuleNames: [],
      systemSkillNames: [],
      systemMcpNames: [],
    },
    ...(config.settings ? { settings: config.settings } : {}),
    ...(config.ignore ? { ignore: config.ignore } : {}),
  };
}

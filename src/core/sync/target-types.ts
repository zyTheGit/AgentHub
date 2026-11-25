import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  CustomTargetDefinition,
  CustomTargetMcpFormat,
  HubId,
  SkillLinkMode,
  TargetId,
} from '../../schema/index.js';

/** 内置 14 大 AI 客户端标识 */
export type BuiltinTargetId =
  | 'agy'
  | 'qoder'
  | 'qoder-cn'
  | 'claude'
  | 'codex'
  | 'pi'
  | 'trae'
  | 'cursor'
  | 'copilot'
  | 'windsurf'
  | 'cline'
  | 'roo'
  | 'gemini'
  | 'opencode';

/** 规则激活模式：always 常驻注入 AGENTS.md；scoped 条件触发写入模块化 rules/ 目录 */
export type RuleActivation = 'always' | 'scoped';

/** 规则 YAML frontmatter 中解析出的触发条件元数据 */
export interface RuleTriggerMetadata {
  readonly activation: RuleActivation;
  readonly globs?: readonly string[];
  readonly description?: string;
  readonly manual?: boolean;
}

/** 规则 frontmatter 解析结果 */
export interface ParsedRuleFrontmatter {
  readonly activation: RuleActivation;
  readonly trigger: RuleTriggerMetadata;
  /** 去除 frontmatter 后的正文（无 frontmatter 时与 LF 归一化后的原文一致） */
  readonly body: string;
  readonly hasFrontmatter: boolean;
}

/** 系统级（User/System Scope）规则投影描述 */
export type SystemRulesDescriptor =
  | {
      readonly strategy: 'managed-block';
      /** 已展开为绝对路径的用户级规则文件（如 ~/.qoder/AGENTS.md） */
      readonly filePath: string;
      /** 历史易冲突的遗留文件路径（供 doctor 检查） */
      readonly legacyConflictPaths?: readonly string[];
    }
  | {
      readonly strategy: 'plugin';
      /** 独占全局插件 ID（如 agenthub-global） */
      readonly pluginId: string;
      /** 独占全局插件目录绝对路径（如 ~/.gemini/config/plugins/agenthub-global） */
      readonly pluginDir: string;
      /** 插件清单文件绝对路径（plugin.json） */
      readonly manifestFilePath: string;
      /** 插件内规则文件绝对路径（rules/AGENTS.md） */
      readonly filePath: string;
      /** 历史易冲突的遗留文件路径（如 ~/.gemini/GEMINI.md） */
      readonly legacyConflictPaths?: readonly string[];
    };

/** 系统级 MCP 投影描述 */
export interface SystemMcpDescriptor {
  readonly strategy: 'json-merge-managed' | 'managed-block';
  /** 已展开为绝对路径的系统级 MCP 文件路径 */
  readonly filePath: string;
  readonly format: CustomTargetMcpFormat;
  readonly rootKey: string;
  /** 是否剥离 server 对象中的 `type` 键（agy 规范要求） */
  readonly stripType?: boolean;
  /** 是否拦截告警并跳过不支持的 `sse` transport（agy 规范要求） */
  readonly rejectSse?: boolean;
}

/** 客户端系统级能力描述 */
export interface TargetSystemDescriptor {
  readonly homeRoot: string;
  readonly rules?: SystemRulesDescriptor;
  /** 系统级 Skills 分发目录绝对路径 */
  readonly skillsDir?: string;
  /** 系统级 Agents 分发目录绝对路径（空集不建目录） */
  readonly agentsDir?: string;
  readonly mcp?: SystemMcpDescriptor;
}

/** 项目级 Always-On 规则输出模式 */
export type ProjectAlwaysOnMode = 'agents-md-only' | 'single-file' | 'trae-modular' | 'modular';

/** 项目级规则投影描述 */
export interface ProjectRulesDescriptor {
  readonly alwaysOnMode: ProjectAlwaysOnMode;
  /** 除共享 AGENTS.md 外的薄壳文件（如 claude 的 CLAUDE.md -> @AGENTS.md） */
  readonly thinShellFile?: string;
  /** 独立单文件规则路径（相对项目根，如 .cursorrules 或 .trae/rules/project_rules.md） */
  readonly singleFile?: string;
  /** 条件触发规则目录（相对项目根，仅接收 activation === 'scoped' 规则） */
  readonly scopedDir?: string;
  /** 条件触发规则文件扩展名（默认 .md） */
  readonly scopedExt?: string;
  /** 历史遗留规则目录（供 --prune-legacy 特征识别清理） */
  readonly legacyRulesDirs?: readonly string[];
}

/** 项目级 Agents 投影描述 */
export interface ProjectAgentsDescriptor {
  /** 相对项目根的 Agents 目录（如 .qoder/agents / .agents/agents） */
  readonly dir: string;
  /** direct: 直接投影；conditional-subagent: Phase 1 仅在 frontmatter 含 subagent: 时直通 */
  readonly mode: 'direct' | 'conditional-subagent';
  /** 不可重名的内置保留 Agent 名称 */
  readonly reservedNames?: readonly string[];
}

/** 项目级 MCP 投影描述 */
export type ProjectMcpDescriptor =
  | {
      readonly strategy: 'json-merge-managed' | 'managed-block';
      /** git_exclude=false 或默认时的相对项目路径（如 .mcp.json） */
      readonly sharedPath: string;
      /** git_exclude=true 时的本地私有相对项目路径（如 .qoder/settings.local.json） */
      readonly localPath?: string;
      /** 历史遗留 MCP 相对路径（如 .qoder/mcp.json，供 --prune-legacy 清理） */
      readonly legacyPaths?: readonly string[];
      readonly format: CustomTargetMcpFormat;
      readonly rootKey: string;
    }
  | {
      readonly strategy: 'workspace-plugin';
      /** 相对项目根的 plugins 目录（如 .agents/plugins） */
      readonly pluginsDir: string;
      /** 独占插件目录名前缀（如 agenthub-proj-） */
      readonly pluginIdPrefix: string;
      readonly format: 'json_mcp_servers';
      readonly rootKey: 'mcpServers';
      readonly stripType: true;
      readonly resolveRelativeCwd: true;
      readonly rejectSse: true;
      readonly envMode: 'agy-plugin-variables';
    };

/** 客户端项目级能力描述 */
export interface TargetProjectDescriptor {
  /** 是否原生读取项目根目录 AGENTS.md（含 @AGENTS.md 薄壳） */
  readonly readsAgentsMd: boolean;
  readonly rules: ProjectRulesDescriptor;
  /** 项目级 Skills 相对目录 */
  readonly skillsDir?: string;
  /** 客户端项目级技能链接偏好模式（如 Windows 下 agy 默认 copy） */
  readonly skillLinkMode?: SkillLinkMode;
  readonly agents?: ProjectAgentsDescriptor;
  readonly mcp?: ProjectMcpDescriptor;
}

/** 归一化后的单个客户端完整双层能力描述 */
export interface TargetDescriptor {
  readonly id: TargetId;
  readonly builtin: boolean;
  readonly extendsFrom?: TargetId;
  readonly description: string;
  readonly system: TargetSystemDescriptor;
  readonly project: TargetProjectDescriptor;
}

/** 创建 TargetRegistry 时的可选项 */
export interface CreateTargetRegistryOptions {
  readonly customTargets?: Record<string, CustomTargetDefinition>;
  readonly userHomeDir?: string;
}

/** 展开 `~` 前缀路径为绝对路径 */
export function expandUserPath(rawPath: string, userHomeDir?: string): string {
  const home = userHomeDir ?? os.homedir();
  const trimmed = rawPath.trim();
  if (trimmed === '~') {
    return path.resolve(home);
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/** 基于跨机稳定的 `${hub}:${projectName}` 计算 6 位 SHA-256 十六进制短哈希。 */
export function computeProjectHash6(hub: HubId, projectName: string): string {
  return createHash('sha256').update(`${hub}:${projectName}`, 'utf8').digest('hex').slice(0, 6);
}

/** 将项目名规整为 URL/目录安全的 slug */
export function slugifyProjectName(projectName: string): string {
  const slug = projectName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

/** 构造 AGY 项目级独占 Workspace Plugin 标识（agenthub-proj-<slug>-<hash6>） */
export function buildAgyProjectPluginId(hub: HubId, projectName: string): string {
  return `agenthub-proj-${slugifyProjectName(projectName)}-${computeProjectHash6(hub, projectName)}`;
}

/** 根据项目 `git_exclude` 标志解析非 plugin 型项目 MCP 的相对路径 */
export function resolveProjectMcpRelPath(
  mcp: Exclude<ProjectMcpDescriptor, { strategy: 'workspace-plugin' }>,
  gitExclude: boolean,
): string {
  if (gitExclude && mcp.localPath) {
    return mcp.localPath;
  }
  return mcp.sharedPath;
}

/**
 * 解析 SoT 规则文件可选 YAML frontmatter：
 * - 识别 `activation: always | scoped` 与 `globs` / `description` / `manual`
 * - 默认 `activation` 为 `'always'`；未显式声明但含非空 `globs` 或 `manual: true` 时判定为 `'scoped'`
 */
export function parseRuleFrontmatter(rawContent: string): ParsedRuleFrontmatter {
  const stripped = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
  const normalized = stripped.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const emptyFmMatch = /^---[ \t]*\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (emptyFmMatch) {
    const body = normalized.slice(emptyFmMatch[0].length).replace(/^\n+/, '');
    return { activation: 'always', trigger: { activation: 'always' }, body, hasFrontmatter: true };
  }

  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match || match[1] === undefined) {
    return {
      activation: 'always',
      trigger: { activation: 'always' },
      body: normalized,
      hasFrontmatter: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch {
    return {
      activation: 'always',
      trigger: { activation: 'always' },
      body: normalized,
      hasFrontmatter: false,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      activation: 'always',
      trigger: { activation: 'always' },
      body: normalized,
      hasFrontmatter: false,
    };
  }

  const record = parsed as Record<string, unknown>;
  let globs: string[] | undefined;
  if (Array.isArray(record.globs)) {
    const cleaned = record.globs
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (cleaned.length > 0) {
      globs = cleaned;
    }
  } else if (typeof record.globs === 'string' && record.globs.trim() !== '') {
    globs = [record.globs.trim()];
  }

  const description =
    typeof record.description === 'string' && record.description.trim() !== ''
      ? record.description.trim()
      : undefined;
  const manual = typeof record.manual === 'boolean' ? record.manual : undefined;

  let activation: RuleActivation = 'always';
  if (record.activation === 'scoped' || record.activation === 'always') {
    activation = record.activation;
  } else if ((globs && globs.length > 0) || manual === true) {
    activation = 'scoped';
  }

  const trigger: RuleTriggerMetadata = {
    activation,
    ...(globs ? { globs } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(manual !== undefined ? { manual } : {}),
  };

  const body = normalized.slice(match[0].length).replace(/^\n+/, '');
  return { activation, trigger, body, hasFrontmatter: true };
}

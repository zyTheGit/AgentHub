import type { TargetId } from '../../schema/index.js';
import type { FileDiffEntry } from './diff-renderer.js';
import type { SkillLinkResult } from './skill-linker.js';
import type { SnapshotRecorder } from './snapshot.js';

export type ProjectedWriteStrategy = 'managed-block' | 'overwrite';

export type ProjectedFileKind =
  | 'rule'
  | 'agent'
  | 'mcp'
  | 'plugin-manifest'
  | 'settings'
  | 'ignore';

/** 单文件物理字节上限告警阈值（对应 AGY 24KB 硬截断前缓冲） */
export const RULE_BYTES_WARN_THRESHOLD = 22_000;
/** 单文件物理字节上限阻断阈值（对应 AGY 24KB 硬截断） */
export const RULE_BYTES_ERROR_THRESHOLD = 24_000;
/** 系统级 + 当前项目 Always-On 合并估算 Token 普通告警阈值 */
export const COMBINED_TOKENS_WARN_THRESHOLD = 8_000;
/** 系统级 + 当前项目 Always-On 合并估算 Token 高危告警阈值 */
export const COMBINED_TOKENS_HIGH_WARN_THRESHOLD = 15_000;

/** 共享 JSON 文件的托管键元信息（用于精确 GC，绝不误删宿主文件自身） */
export interface ManagedJsonKeyMeta {
  readonly rootKey: string;
  readonly keys: readonly string[];
  /** true 时表示宿主共享文件（如 ~/.gemini/config/mcp_config.json），清空托管键后也绝不删除文件 */
  readonly preserveFileWhenEmpty?: boolean;
}

/** 共享 JSON 文件中数组集合的托管元素元信息（用于 permissions.allow/ask/deny 等精确增删） */
export interface ManagedJsonSetMeta {
  readonly jsonPath: string;
  readonly items: readonly string[];
  readonly preserveFileWhenEmpty?: boolean;
}

/** 单个待投影文件的计划描述。 */
export interface ProjectedFile {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly strategy: ProjectedWriteStrategy;
  readonly content: string;
  readonly target?: TargetId | 'shared';
  readonly kind?: ProjectedFileKind;
  /** 若属于托管插件目录（agenthub-*），记录其目录绝对路径 */
  readonly pluginDir?: string;
  /** 若采用 json-merge-managed 策略，记录本次托管写入的键名列表 */
  readonly managedJson?: ManagedJsonKeyMeta;
  /** 若同一共享 JSON 文件同时包含多组托管键（如 mcpServers + hooks），记录附加键组 */
  readonly managedJsonList?: readonly ManagedJsonKeyMeta[];
  /** 若采用集合级合并策略，记录本次托管写入的 JSON 路径与元素集合 */
  readonly managedJsonSets?: readonly ManagedJsonSetMeta[];
  /** managed-block 自定义起始标记（默认 HTML 注释，Codex TOML / Ignore 使用 # BEGIN AGENTHUB） */
  readonly startMarker?: string;
  /** managed-block 自定义结束标记 */
  readonly endMarker?: string;
}

/** 同步过程中的提示、警告或阻断信息。 */
export interface SyncNotice {
  readonly level: 'info' | 'warn' | 'error';
  readonly code: string;
  readonly message: string;
  readonly filePath?: string;
  readonly hint?: string;
}

/** AGY Workspace Plugin 自动生成的单条 variable 声明。 */
export interface AgyPluginVariableSpec {
  readonly name: string;
  readonly envVar: string;
  readonly serverName: string;
  readonly sensitive: boolean;
  readonly description: string;
}

/** AGY Workspace Plugin 变量填值与启用引导信息。 */
export interface AgyPluginVariableGuide {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly mcpConfigPath: string;
  readonly variables: readonly AgyPluginVariableSpec[];
}

/** 单个规则文件的体积与 Token 预算度量。 */
export interface BudgetMetric {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly bytes: number;
  readonly estimatedTokens: number;
  readonly level: 'ok' | 'warn' | 'error';
}

/** 同步阶段上下文体积与合并 Always-On 估算 Token 摘要。 */
export interface ContextBudgetSummary {
  readonly files: BudgetMetric[];
  readonly systemAlwaysOnTokens: number;
  readonly projectAlwaysOnTokens: number;
  readonly combinedAlwaysOnTokens: number;
  readonly tokenLevel: 'ok' | 'warn' | 'high-warn';
}

/** Manifest 差集回收或清理的单项记录。 */
export interface StaleCleanupItem {
  readonly kind: 'file' | 'plugin-dir' | 'skill-link' | 'json-keys' | 'json-set' | 'managed-block';
  readonly path: string;
  readonly keys?: readonly string[];
  readonly reason: string;
}

export interface SyncOptions {
  readonly dryRun?: boolean;
  readonly diff?: boolean;
  readonly force?: boolean;
  readonly globalOnly?: boolean;
  /** 覆写用户主目录（用于测试或自定义环境，默认 os.homedir()） */
  readonly userHomeDir?: string;
  /** 内部事务快照记录器（由外层 sync 入口注入） */
  readonly recorder?: SnapshotRecorder;
}

export interface SyncReport {
  readonly scope: 'project' | 'global';
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly dryRun: boolean;
  readonly writtenFiles: string[];
  readonly skippedFiles: string[];
  readonly skillResults: SkillLinkResult[];
  readonly excludeUpdated: boolean;
  readonly durationMs: number;
  readonly deduplicatedSkills?: string[];
  readonly deduplicatedMcpServers?: string[];
  readonly removedStaleItems?: StaleCleanupItem[];
  readonly notices?: SyncNotice[];
  readonly agyPluginGuides?: AgyPluginVariableGuide[];
  readonly budget?: ContextBudgetSummary;
  readonly systemDriftDetected?: boolean;
  readonly diffs?: FileDiffEntry[];
}

/**
 * 中英混排友好的确定性近似 Token 估算器：
 * - CJK 字符按 ~0.7 token/char 估算；
 * - ASCII 及其他字符按 ~0.25 token/char（4 chars/token）估算。
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount * 0.7 + otherCount * 0.25);
}

import type { HubId } from '../../schema/index.js';
import {
  parseRuleFrontmatter,
  type RuleActivation,
  type RuleTriggerMetadata,
} from '../sync/target-registry.js';

/**
 * 合并后的单段规则内容（含激活模式与触发元数据）。
 * `layer`：`global` = Layer 0 `<home>/config.yaml`；`repo-local` = Layer 1 `.agenthub/`；
 * `profile` = Layer 2 `profiles/<id>.yaml`；`overlay` = Layer 3 项目补丁
 * `projects/<name>.yaml`（含 `inline_rules`，沿用既有 doctor/dedup 分桶语义）。
 */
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

/** 解析后的 Skill 引用（指向源目录）。全局底座使用 `'global'` / `'builtin'` 语义标签。 */
export interface ResolvedSkillRef {
  readonly name: string;
  readonly sourceHub: HubId | 'global' | 'builtin';
  readonly sourceDir: string;
}

/** 解析后的 Agent 角色定义引用。全局底座使用 `'global'` 语义标签。 */
export interface ResolvedAgentRef {
  readonly name: string;
  readonly sourceHub: HubId | 'global';
  readonly sourcePath: string;
  readonly content: string;
}

/** 将原始规则文本解析为 RuleSegment（LF 归一化、frontmatter 解析）。 */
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

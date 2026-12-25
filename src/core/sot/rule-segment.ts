import type { SkillRef } from '../../schema/index.js';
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

/** 解析后的 Skill 引用（指向源目录）。使用 `'global'` / `'builtin'` / `'repo-local'` 语义标签。 */
export interface ResolvedSkillRef {
  readonly name: string;
  readonly sourceHub: 'global' | 'builtin' | 'repo-local';
  readonly sourceDir: string;
  /** 限定分发的目标客户端；缺省表示作用于当前 scope 的全部 targets。 */
  readonly targets?: readonly string[];
}

/** 将声明条目（字符串或 `{ path, targets }`）归一化为路径与目标约束。 */
export function normalizeSkillRef(entry: SkillRef): {
  readonly path: string;
  readonly targets?: readonly string[];
} {
  if (typeof entry === 'string') {
    return { path: entry };
  }
  return entry.targets ? { path: entry.path, targets: entry.targets } : { path: entry.path };
}

/** 判定 Skill 是否应分发到指定目标客户端（无 targets 约束表示全部目标）。 */
export function skillAppliesToTarget(skill: ResolvedSkillRef, targetId: string): boolean {
  return skill.targets === undefined || skill.targets.includes(targetId);
}

/** 过滤出可分发到给定目标集合中任一客户端的 Skills。 */
export function filterSkillsForTargets(
  skills: readonly ResolvedSkillRef[],
  targets: readonly string[],
): ResolvedSkillRef[] {
  return skills.filter((skill) =>
    targets.some((targetId) => skillAppliesToTarget(skill, targetId)),
  );
}

/** 解析后的 Agent 角色定义引用。使用 `'global'` / `'repo-local'` 语义标签。 */
export interface ResolvedAgentRef {
  readonly name: string;
  readonly sourceHub: 'global' | 'repo-local';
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

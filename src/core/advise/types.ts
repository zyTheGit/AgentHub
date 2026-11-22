import type { HubKind, TargetId } from '../../schema/index.js';
import type { DetectedStack } from '../sot/index.js';

/** 规则文本所属层级桶（按权威度从高到低：system < profile < overlay < handwritten）。 */
export type RuleBucket = 'system' | 'profile' | 'overlay' | 'handwritten';

/** 预检建议级别。 */
export type AdviseSeverity = 'warn' | 'suggest' | 'info';

/** 预检建议编码。 */
export type AdviseFindingCode =
  | 'HUB_MISMATCH'
  | 'PROFILE_MISMATCH'
  | 'PROFILE_NOT_FOUND'
  | 'TARGETS_DRIFT'
  | 'GIT_EXCLUDE_MISMATCH'
  | 'OVERLAY_BINDING_DIVERGENCE'
  | 'IRRELEVANT_ALWAYS_ON_RULE'
  | 'DUPLICATE_RULE_CONTENT'
  | 'BUDGET_EXCEEDED'
  | 'BUDGET_WARN'
  | 'MISSING_OVERLAY'
  | 'RECOMMENDED_EXTRA_SKILL'
  | 'UNMANAGED_PROJECT_HINT';

/** 单条预检诊断或配置建议。 */
export interface AdviseFinding {
  readonly severity: AdviseSeverity;
  readonly code: AdviseFindingCode;
  readonly message: string;
  readonly suggestion: string;
}

/** Markdown 切分后的独立段落/条目单元。 */
export interface TextSection {
  readonly bucket: RuleBucket;
  readonly sourceLabel: string;
  readonly heading: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
  readonly preview: string;
}

/** 跨层或手写文档之间的疑似重复段落命中项。 */
export interface DuplicateSectionHit {
  readonly similarity: number;
  readonly leftBucket: RuleBucket;
  readonly leftSource: string;
  readonly leftHeading: string;
  readonly leftLines: string;
  readonly leftPreview: string;
  readonly rightBucket: RuleBucket;
  readonly rightSource: string;
  readonly rightHeading: string;
  readonly rightLines: string;
  readonly rightPreview: string;
  readonly recommendation: string;
}

/** 项目规则投影体积与合并 Token 预估。 */
export interface ProjectBudgetPreview {
  readonly alwaysOnBytes: number;
  readonly systemTokens: number;
  readonly projectTokens: number;
  readonly combinedTokens: number;
}

/** 针对单项目生成的推荐配置。 */
export interface RecommendedProjectConfig {
  readonly hub: HubKind;
  readonly profile: string;
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
  readonly extraSkills?: string[];
}

/** 单项目预检与配置建议完整结果。 */
export interface ProjectAdvice {
  readonly name: string;
  readonly path: string;
  readonly pathExists: boolean;
  readonly registered: boolean;
  readonly current?: {
    readonly hub: HubKind;
    readonly profile: string;
    readonly targets: TargetId[];
    readonly gitExclude: boolean;
    readonly overlayProfile?: string;
    readonly overlayTargets?: TargetId[];
    readonly extraSkills: string[];
    readonly extraMcp: string[];
  };
  readonly detected: DetectedStack;
  readonly recommended: RecommendedProjectConfig;
  readonly findings: AdviseFinding[];
  readonly duplicates: DuplicateSectionHit[];
  readonly budget: ProjectBudgetPreview;
  readonly bindingYaml: string;
  readonly overlayYaml?: string;
}

/** Hub overlays/ 目录中存在但未在 machine.local.yaml 注册的项目提示。 */
export interface UnregisteredOverlayAdvice {
  readonly name: string;
  readonly hub: HubKind;
  readonly overlayPath: string;
  readonly profile: string;
  readonly targets?: TargetId[];
  readonly gitExclude?: boolean;
}

/** `runAdvise` 执行选项。 */
export interface AdviseOptions {
  readonly target?: string;
  readonly threshold?: number;
  readonly maxDuplicatesPerProject?: number;
  readonly includeOverlays?: boolean;
}

/** `ahub advise` 完整只读预检报告。 */
export interface AdviseReport {
  readonly timestamp: string;
  readonly homeDir: string;
  readonly threshold: number;
  readonly globalTargets: TargetId[];
  readonly systemSummary: {
    readonly ruleCount: number;
    readonly skillCount: number;
    readonly mcpCount: number;
    readonly tokens: number;
  };
  readonly projects: ProjectAdvice[];
  readonly unregisteredOverlays?: UnregisteredOverlayAdvice[];
}

import type { ProjectBinding } from '../../schema/index.js';
import { getHubPaths } from '../sot/home.js';
import {
  checkHubAndProjects,
  checkPackageScripts,
  checkRuleDrift,
  checkSkillsJunctions,
  checkSyncedSkillDocs,
  type DoctorIssue,
  type DoctorIssueLevel,
  type DoctorReport,
} from './checks.js';

export { type RunDoctorCiOptions, runDoctorCi } from './checks-ci.js';
export { checkCiUnmanagedRepo } from './checks-ci-unmanaged.js';

import { checkDuplicateRuleContent } from './checks-dedup.js';
import { checkSettingsAndIgnoreDrift } from './checks-misc.js';

export {
  checkRepoLocalUnmatchedAssets,
  checkUnmatchedAssets,
  type UnmatchedScope,
  unmatchedAssetIssues,
} from './checks-unmatched.js';

import {
  CONTEXT_BYTE_ERROR_LIMIT,
  CONTEXT_BYTE_WARN_LIMIT,
  CONTEXT_TOKEN_HIGH_WARN_LIMIT,
  CONTEXT_TOKEN_WARN_LIMIT,
  checkContextBudget,
  checkDomainIsolationAudit,
  checkDuplicateInjection,
  checkSystemProjection,
  estimateRuleTokens,
} from './checks-system.js';
import { checkUnmatchedAssets } from './checks-unmatched.js';
import {
  DEFAULT_DUPLICATE_THRESHOLD,
  type DuplicateSectionHit,
  detectDuplicateSections,
  extractMarkdownSections,
  type RuleBucket,
  stripManagedBlockPreservingLines,
  type TextSection,
  trigramJaccard,
} from './content-dedup.js';

export type {
  DoctorIssue,
  DoctorIssueLevel,
  DoctorReport,
  DuplicateSectionHit,
  RuleBucket,
  TextSection,
};
export {
  CONTEXT_BYTE_ERROR_LIMIT,
  CONTEXT_BYTE_WARN_LIMIT,
  CONTEXT_TOKEN_HIGH_WARN_LIMIT,
  CONTEXT_TOKEN_WARN_LIMIT,
  checkContextBudget,
  checkDomainIsolationAudit,
  checkDuplicateInjection,
  checkDuplicateRuleContent,
  checkHubAndProjects,
  checkPackageScripts,
  checkRuleDrift,
  checkSkillsJunctions,
  checkSyncedSkillDocs,
  checkSystemProjection,
  DEFAULT_DUPLICATE_THRESHOLD,
  detectDuplicateSections,
  estimateRuleTokens,
  extractMarkdownSections,
  stripManagedBlockPreservingLines,
  trigramJaccard,
};

export interface RunDoctorOptions {
  readonly project?: string;
  readonly userHomeDir?: string;
}

/**
 * 执行 AgentHub 全套 11 项双层健康体检：
 * 1. 中心库目录、.local/machine.yaml 完整性与纳管项目路径可达性
 * 2. 全局底座投影完整性、SHA-256 漂移、Skill Junction 与遗留冲突（checkSystemProjection）
 * 3. 项目级规则漂移检测（AGENTS.md 托管块 + 真实 SHA-256 漂移对比）
 * 4. 规则声明的 `npm run <script>` 真实性门禁校验
 * 5. 项目级增量 Skills 来源与软链有效性（自动剔除全局覆盖项）
 * 6. 重复注入检测（AGENTS.md 内联 / rules/ 常驻双写 / 跨层同源 Skill）
 * 7. 跨层与手写文档 3-gram 相似度重复提示词检测
 * 8. 上下文体积（22KB/24KB）与全局+项目合并估算 Token（8K/15K）预算门禁
 * 9. 安全合规审计（SKILL_SECRET_FILE / HUB_TERM_AUDIT / PROJECT_STALE_MCP_KEY 等）
 * 10. 外部文档同步清单（.sync-manifest.json）源文档变更检测
 * 11. 资产池空匹配诊断（通配符/精确引用零命中，ASSET_REF_NO_MATCH）
 */
export async function runDoctor(
  homeDir: string,
  opts: RunDoctorOptions = {},
): Promise<DoctorReport> {
  const paths = getHubPaths(homeDir);
  const issues: DoctorIssue[] = [];

  const step1 = await checkHubAndProjects(homeDir, paths, opts.project);
  issues.push(...step1.issues);

  if (!step1.machine) {
    return buildReport(homeDir, issues);
  }

  const projectsToCheck: Record<string, ProjectBinding> = {};
  if (opts.project) {
    const binding = step1.machine.projects[opts.project];
    if (binding) {
      projectsToCheck[opts.project] = binding;
    }
  } else {
    for (const [name, binding] of Object.entries(step1.machine.projects)) {
      projectsToCheck[name] = binding;
    }
  }

  const [
    systemIssues,
    driftIssues,
    scriptIssues,
    skillIssues,
    duplicateIssues,
    dedupContentIssues,
    budgetIssues,
    isolationIssues,
    uiDocIssues,
    settingsIgnoreIssues,
    unmatchedIssues,
  ] = await Promise.all([
    checkSystemProjection(homeDir, paths, step1.machine, opts.userHomeDir),
    checkRuleDrift(projectsToCheck, homeDir, opts.userHomeDir),
    checkPackageScripts(homeDir, projectsToCheck),
    checkSkillsJunctions(homeDir, projectsToCheck, opts.userHomeDir),
    checkDuplicateInjection(homeDir, paths, projectsToCheck, opts.userHomeDir),
    checkDuplicateRuleContent(homeDir, projectsToCheck, opts.userHomeDir),
    checkContextBudget(homeDir, paths, projectsToCheck, opts.userHomeDir),
    checkDomainIsolationAudit(homeDir, paths, step1.machine, projectsToCheck, opts.userHomeDir),
    checkSyncedSkillDocs(paths, projectsToCheck),
    checkSettingsAndIgnoreDrift(homeDir, projectsToCheck),
    checkUnmatchedAssets(homeDir, projectsToCheck),
  ]);

  issues.push(
    ...systemIssues,
    ...driftIssues,
    ...scriptIssues,
    ...skillIssues,
    ...duplicateIssues,
    ...dedupContentIssues,
    ...budgetIssues,
    ...isolationIssues,
    ...uiDocIssues,
    ...settingsIgnoreIssues,
    ...unmatchedIssues,
  );

  return buildReport(homeDir, issues);
}

function buildReport(homeDir: string, issues: DoctorIssue[]): DoctorReport {
  let errors = 0;
  let warnings = 0;
  let infos = 0;

  for (const issue of issues) {
    if (issue.level === 'error') {
      errors += 1;
    } else if (issue.level === 'warn') {
      warnings += 1;
    } else {
      infos += 1;
    }
  }

  return {
    timestamp: new Date().toISOString(),
    homeDir,
    issues,
    summary: {
      errors,
      warnings,
      infos,
      passed: errors === 0,
    },
  };
}

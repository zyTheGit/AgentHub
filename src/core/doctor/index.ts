import type { ProjectBinding } from '../../schema/index.js';
import { getHubPaths } from '../sot/home.js';
import {
  checkHubAndProjects,
  checkPackageScripts,
  checkPendingCards,
  checkPmsElementUiDocs,
  checkRuleDrift,
  checkSkillsJunctions,
  type DoctorIssue,
  type DoctorIssueLevel,
  type DoctorReport,
} from './checks.js';

export type { DoctorIssue, DoctorIssueLevel, DoctorReport };
export {
  checkHubAndProjects,
  checkPackageScripts,
  checkPendingCards,
  checkPmsElementUiDocs,
  checkRuleDrift,
  checkSkillsJunctions,
};

export interface RunDoctorOptions {
  readonly project?: string;
}

/**
 * 执行 AgentHub 全套 6 项健康体检：
 * 1. Hub 目录、machine.local.yaml 完整性与纳管项目路径可达性
 * 2. 规则漂移检测（AGENTS.md 托管块存在与内容校验）
 * 3. 规则声明的 `npm run <script>` 真实性门禁校验
 * 4. Skills 来源目录与各客户端分发软链/目录有效性检查
 * 5. pms-element-ui 组件库源文档变更检测
 * 6. .local/pending/ 待审核经验卡堆积提醒
 */
export async function runDoctor(
  homeDir: string,
  opts: RunDoctorOptions = {},
): Promise<DoctorReport> {
  const paths = getHubPaths(homeDir);
  const issues: DoctorIssue[] = [];

  // 1. Hub 目录与项目配置检查
  const step1 = await checkHubAndProjects(homeDir, paths, opts.project);
  issues.push(...step1.issues);

  // 若 Hub 根本不可用或 machine.local.yaml 损坏，提前生成汇总返回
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

  // 并行执行其余 5 项检查
  const [driftIssues, scriptIssues, skillIssues, pmsIssues, pendingIssues] = await Promise.all([
    checkRuleDrift(projectsToCheck),
    checkPackageScripts(homeDir, projectsToCheck),
    checkSkillsJunctions(homeDir, projectsToCheck),
    checkPmsElementUiDocs(paths, projectsToCheck),
    checkPendingCards(paths),
  ]);

  issues.push(...driftIssues, ...scriptIssues, ...skillIssues, ...pmsIssues, ...pendingIssues);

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

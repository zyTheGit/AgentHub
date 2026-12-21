import type { ProjectBinding, RepoConfig } from '../../schema/index.js';
import {
  type AssetPoolRoots,
  resolveAssetPool,
  type UnmatchedAssetRef,
} from '../sot/asset-pool.js';
import { getRepoLocalPaths, loadRepoLocalConfig } from '../sot/local-resolver.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import type { DoctorIssue } from './checks.js';

const KIND_LABELS: Record<UnmatchedAssetRef['kind'], string> = {
  rule: '规则',
  skill: '技能',
  agent: 'Subagent',
  mcp: 'MCP 服务',
};

const REASON_LABELS: Record<UnmatchedAssetRef['reason'], string> = {
  'no-match': '未匹配到任何资产（通配符或名称可能拼写有误）',
  'builtin-not-found': '随 CLI 发布的内置技能不存在',
};

export interface UnmatchedScope {
  readonly project?: string;
  readonly sourceLabel: string;
}

/** 将资产池的空匹配审计项转换为可操作的 doctor 警告。 */
export function unmatchedAssetIssues(
  unmatched: readonly UnmatchedAssetRef[] | undefined,
  scope: UnmatchedScope,
): DoctorIssue[] {
  if (!unmatched || unmatched.length === 0) {
    return [];
  }
  const issues: DoctorIssue[] = [];
  const seen = new Set<string>();
  for (const item of unmatched) {
    const key = `${item.kind}\u0000${item.ref}\u0000${item.reason}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const label = KIND_LABELS[item.kind] ?? item.kind;
    const reason = REASON_LABELS[item.reason] ?? item.reason;
    const where = scope.project
      ? `项目 "${scope.project}" 的${scope.sourceLabel}`
      : scope.sourceLabel;
    issues.push({
      level: 'warn',
      code: 'ASSET_REF_NO_MATCH',
      ...(scope.project ? { project: scope.project } : {}),
      message: `${where} 声明的${label}引用 "${item.ref}" ${reason}`,
      hint: '请核对资产池目录（rules/、skills/、agents/、mcp.yaml）中的实际名称，或修正配置中的引用',
    });
  }
  return issues;
}

/** 审计扁平中心库全局底座与所有（或指定）项目的资产声明空匹配。 */
export async function checkUnmatchedAssets(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  try {
    const system = await resolveSystem(homeDir);
    issues.push(
      ...unmatchedAssetIssues(system.unmatchedAssets, { sourceLabel: '全局底座 config.yaml' }),
    );
  } catch {
    // 系统级配置解析失败由 checkSystemProjection 报告，此处不重复
  }
  for (const [name] of Object.entries(projects)) {
    try {
      const resolved = await resolveProject(homeDir, name);
      issues.push(
        ...unmatchedAssetIssues(resolved.unmatchedAssets, {
          project: name,
          sourceLabel: '单文件 Profile / 项目覆盖配置',
        }),
      );
    } catch {
      // 项目解析失败由其他检查暴露
    }
  }
  return issues;
}

/**
 * 审计单仓自包含 `.agenthub/config.yaml` 中声明但零匹配的规则/技能/Agent 引用。
 * repo-local MCP 允许 `mcp/<name>.yaml` 文件式引用，资产池不覆盖该语义，此处跳过 MCP 审计。
 */
export async function checkRepoLocalUnmatchedAssets(projectDir: string): Promise<DoctorIssue[]> {
  const paths = getRepoLocalPaths(projectDir);
  let config: RepoConfig;
  try {
    config = await loadRepoLocalConfig(paths.configPath);
  } catch {
    return [];
  }
  const roots: AssetPoolRoots = {
    rootDir: paths.configDir,
    rulesDir: paths.rulesDir,
    skillsDir: paths.skillsDir,
    agentsDir: paths.agentsDir,
    mcpPath: paths.mcpPath,
  };
  try {
    const pool = await resolveAssetPool(
      roots,
      { rules: config.rules, skills: config.skills, agents: config.agents, mcp: [] },
      { layer: 'repo-local', sourceLabel: '.agenthub/config.yaml' },
    );
    return unmatchedAssetIssues(
      pool.unmatched.filter((item) => item.kind !== 'mcp'),
      { sourceLabel: '.agenthub/config.yaml' },
    );
  } catch {
    // 配置解析失败由 CI_CONFIG_INVALID 报告，此处不重复
    return [];
  }
}

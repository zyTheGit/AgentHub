import { lstat, readlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { ProjectBinding } from '../../schema/index.js';
import { type HubPaths, normalizeHubPath } from '../sot/home.js';
import { loadCustomTargets } from '../sot/loader.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import {
  COMBINED_TOKENS_HIGH_WARN_THRESHOLD,
  COMBINED_TOKENS_WARN_THRESHOLD,
  createTargetRegistry,
  estimateTokens,
  RULE_BYTES_ERROR_THRESHOLD,
  RULE_BYTES_WARN_THRESHOLD,
  SKILL_MANIFEST_FILE,
} from '../sync/index.js';
import type { DoctorIssue } from './checks.js';

export const CONTEXT_BYTE_WARN_LIMIT = RULE_BYTES_WARN_THRESHOLD;
export const CONTEXT_BYTE_ERROR_LIMIT = RULE_BYTES_ERROR_THRESHOLD;
export const CONTEXT_TOKEN_WARN_LIMIT = COMBINED_TOKENS_WARN_THRESHOLD;
export const CONTEXT_TOKEN_HIGH_WARN_LIMIT = COMBINED_TOKENS_HIGH_WARN_THRESHOLD;

/** 估算中英混排规则文本的近似 Token 数（复用 sync 引擎单一算法）。 */
export function estimateRuleTokens(text: string): number {
  return estimateTokens(text);
}

export async function isDir(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const c = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  const r = pathIdentityKey(rootDir).replace(/\/+$/, '');
  return c === r || c.startsWith(`${r}/`);
}

export async function readJsonObj(filePath: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readTextIfExists(filePath);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function getSkillEntryOrigin(entryPath: string): Promise<string | undefined> {
  try {
    const st = await lstat(entryPath);
    if (st.isSymbolicLink()) {
      const rawTarget = await readlink(entryPath);
      return path.resolve(path.dirname(entryPath), rawTarget.replace(/^\\\\\?\\/, ''));
    }
    if (st.isDirectory()) {
      const manifest = await readJsonObj(path.join(entryPath, SKILL_MANIFEST_FILE));
      if (manifest && typeof manifest.sourceDir === 'string') {
        return manifest.sourceDir;
      }
    }
  } catch {
    // ignore unreadable entry
  }
  return undefined;
}

function checkRuleFileBytes(
  filePath: string,
  content: string,
  issues: DoctorIssue[],
  projectName?: string,
): void {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > CONTEXT_BYTE_ERROR_LIMIT) {
    issues.push({
      level: 'error',
      code: 'CONTEXT_FILE_SIZE_EXCEEDED',
      ...(projectName ? { project: projectName } : {}),
      message: `规则文件 ${normalizeHubPath(filePath)} 体积 ${bytes} bytes 超过硬上限 ${CONTEXT_BYTE_ERROR_LIMIT} bytes（AGY 将触发截断）`,
      hint: '请精简常驻规则或将局部规范拆分为 activation: scoped 条件规则',
    });
  } else if (bytes > CONTEXT_BYTE_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CONTEXT_FILE_SIZE_WARN',
      ...(projectName ? { project: projectName } : {}),
      message: `规则文件 ${normalizeHubPath(filePath)} 体积 ${bytes} bytes 接近 24KB 上限（预警阈值 ${CONTEXT_BYTE_WARN_LIMIT} bytes）`,
      hint: '建议精简规则内容或移入按需加载的 Skill / references',
    });
  }
}

/** 9. 上下文体积与 Token 预算门禁（单文件 >22KB WARN / >24KB ERROR；系统+项目合并估算 Token >8K / >15K WARN） */
export async function checkContextBudget(
  homeDir: string,
  _paths: HubPaths,
  projects: Record<string, ProjectBinding>,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets, userHomeDir });

  let systemAlwaysOnText = '';
  try {
    const system = await resolveSystem(homeDir);
    systemAlwaysOnText = system.ruleSegments
      .filter((s) => s.activation === 'always')
      .map((s) => s.content)
      .join('\n\n');

    const checkedSystemFiles = new Set<string>();
    for (const desc of registry.resolveMany(system.targets)) {
      const ruleFile = desc.system.rules?.filePath;
      if (!ruleFile) {
        continue;
      }
      const key = pathIdentityKey(ruleFile);
      if (checkedSystemFiles.has(key)) {
        continue;
      }
      checkedSystemFiles.add(key);
      const diskContent = await readTextIfExists(ruleFile);
      if (diskContent !== undefined) {
        checkRuleFileBytes(ruleFile, diskContent, issues);
        if (diskContent.length > systemAlwaysOnText.length) {
          systemAlwaysOnText = diskContent;
        }
      }
    }
  } catch {
    // 系统级解析失败由 checkSystemProjection 报告
  }

  const systemTokens = estimateRuleTokens(systemAlwaysOnText);

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    const agentsPath = path.join(binding.path, 'AGENTS.md');
    const agentsContent = await readTextIfExists(agentsPath);
    if (agentsContent !== undefined) {
      checkRuleFileBytes(agentsPath, agentsContent, issues, name);
    }

    let projectAlwaysOnText = agentsContent ?? '';
    try {
      const resolved = await resolveProject(homeDir, name);
      if (!agentsContent) {
        projectAlwaysOnText = resolved.ruleSegments
          .filter((s) => s.activation === 'always')
          .map((s) => s.content)
          .join('\n\n');
      }
      const checkedProjectFiles = new Set<string>([pathIdentityKey(agentsPath)]);
      for (const desc of registry.resolveMany(resolved.targets)) {
        if (desc.project.rules.singleFile) {
          const sf = path.join(binding.path, desc.project.rules.singleFile);
          const sfKey = pathIdentityKey(sf);
          if (!checkedProjectFiles.has(sfKey)) {
            checkedProjectFiles.add(sfKey);
            const sfContent = await readTextIfExists(sf);
            if (sfContent !== undefined) {
              checkRuleFileBytes(sf, sfContent, issues, name);
            }
          }
        }
      }
    } catch {
      // 忽略解析异常，仅用已有 AGENTS.md 检查
    }

    const totalTokens = systemTokens + estimateRuleTokens(projectAlwaysOnText);
    if (totalTokens > CONTEXT_TOKEN_HIGH_WARN_LIMIT) {
      issues.push({
        level: 'warn',
        code: 'CONTEXT_TOKEN_BUDGET_HIGH',
        project: name,
        message: `项目 "${name}" 系统+项目合并常驻规则估算约 ${totalTokens} tokens（高危告警：超过 ${CONTEXT_TOKEN_HIGH_WARN_LIMIT} tokens，逼近 20K 预算上限）`,
        hint: '建议将低频或目录相关规则转为 scoped 条件规则或拆入按需 Skill',
      });
    } else if (totalTokens > CONTEXT_TOKEN_WARN_LIMIT) {
      issues.push({
        level: 'warn',
        code: 'CONTEXT_TOKEN_BUDGET_WARN',
        project: name,
        message: `项目 "${name}" 系统+项目合并常驻规则估算约 ${totalTokens} tokens（超过预警阈值 ${CONTEXT_TOKEN_WARN_LIMIT} tokens）`,
        hint: '建议定期精简常驻规则以节省上下文窗口预算',
      });
    }
  }

  return issues;
}

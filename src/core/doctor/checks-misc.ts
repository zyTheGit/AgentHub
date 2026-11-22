import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists, stripBom } from '../../infra/fsutil.js';
import type { ProjectBinding } from '../../schema/index.js';
import { sha256 } from '../markers.js';
import type { HubPaths } from '../sot/home.js';
import type { DoctorIssue } from './checks.js';
import { isDir } from './checks-budget.js';

interface SyncManifest {
  readonly fileCount?: number;
  readonly total_files?: number;
  readonly hashes?: Record<string, string>;
  readonly files?: Record<string, string>;
}

/** 5. 检查 pms-element-ui 源文档（examples/docs/zh-CN/*.md）变更情况 */
export async function checkPmsElementUiDocs(
  paths: HubPaths,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const baseEntry = Object.entries(projects).find(
    ([name, b]) => name === 'pms-base-element' || b.path.includes('pms-base-element'),
  );
  if (!baseEntry) {
    return issues;
  }

  const [projName, binding] = baseEntry;
  const docsDir = path.join(binding.path, 'examples', 'docs', 'zh-CN');
  if (!(await isDir(docsDir))) {
    return issues;
  }

  let entries: string[] = [];
  try {
    entries = (await readdir(docsDir)).filter((f) => f.endsWith('.md'));
  } catch {
    return issues;
  }

  const locs = [
    path.join(paths.companyDir, 'skills', 'pms-element-ui', '.sync-manifest.json'),
    path.join(paths.stateDir, 'pms-element-ui.sync-manifest.json'),
    path.join(binding.path, '.sync-manifest.json'),
  ];

  let manifestText: string | undefined;
  for (const loc of locs) {
    manifestText = await readTextIfExists(loc);
    if (manifestText !== undefined) {
      break;
    }
  }

  if (manifestText === undefined) {
    issues.push({
      level: 'info',
      code: 'PMS_DOCS_NO_MANIFEST',
      project: projName,
      message: `检测到 pms-base-element 文档库（当前 ${entries.length} 篇 .md），暂无 .sync-manifest.json 记录`,
      hint: '可通过技能同步工具生成基线清单',
    });
    return issues;
  }

  try {
    const manifest = JSON.parse(manifestText) as SyncManifest;
    const hashMap = manifest.hashes ?? manifest.files;
    const expected =
      manifest.fileCount ??
      manifest.total_files ??
      (hashMap ? Object.keys(hashMap).length : undefined);
    if (expected !== undefined && expected !== entries.length) {
      issues.push({
        level: 'warn',
        code: 'PMS_DOCS_COUNT_DRIFT',
        project: projName,
        message: `pms-element-ui 源文档篇数发生变化: 现有 ${entries.length} 篇，清单记录 ${expected} 篇`,
        hint: '请重新提取 pms-element-ui 文档并更新技能清单',
      });
      return issues;
    }

    if (hashMap) {
      let changed = 0;
      for (const file of entries) {
        const expectedHash = hashMap[file];
        if (!expectedHash) {
          continue;
        }
        try {
          const rawBuf = await readFile(path.join(docsDir, file));
          const rawHash = createHash('sha256').update(rawBuf).digest('hex');
          if (expectedHash === rawHash) {
            continue;
          }
          const normalizedTextHash = sha256(stripBom(rawBuf.toString('utf8')));
          if (expectedHash !== normalizedTextHash) {
            changed += 1;
          }
        } catch {
          // 无法读取文档时跳过计数，避免误报
        }
      }
      if (changed > 0) {
        issues.push({
          level: 'warn',
          code: 'PMS_DOCS_CONTENT_DRIFT',
          project: projName,
          message: `pms-element-ui 检测到 ${changed} 篇文档内容发生变更`,
          hint: '建议同步刷新 pms-element-ui 技能内容',
        });
      }
    }
  } catch {
    issues.push({
      level: 'warn',
      code: 'PMS_MANIFEST_INVALID',
      project: projName,
      message: '.sync-manifest.json 格式解析失败',
    });
  }

  return issues;
}

/** 6. 检查 .local/pending/ 待审核经验卡数量 */
export async function checkPendingCards(paths: HubPaths): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  if (!(await isDir(paths.pendingDir))) {
    return issues;
  }

  try {
    const files = (await readdir(paths.pendingDir)).filter(
      (f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.json'),
    );
    if (files.length > 0) {
      issues.push({
        level: 'info',
        code: 'PENDING_CARDS_AWAITING_REVIEW',
        message: `发现 ${files.length} 张待审核经验卡（位于 .local/pending/）`,
        hint: '运行 "ahub learn review" 审核并晋升至对应 Hub',
      });
    }
  } catch {
    // 忽略无法读取
  }

  return issues;
}

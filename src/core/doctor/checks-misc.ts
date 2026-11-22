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
  readonly project?: string;
  readonly sourceDir?: string;
  readonly docsRelDir?: string;
  readonly fileCount?: number;
  readonly total_files?: number;
  readonly hashes?: Record<string, string>;
  readonly files?: Record<string, string>;
}

async function discoverSyncedSkillManifests(
  paths: HubPaths,
): Promise<Array<{ skillName: string; manifestPath: string }>> {
  const results: Array<{ skillName: string; manifestPath: string }> = [];
  for (const hubDir of [paths.personalDir, paths.companyDir]) {
    const skillsDir = path.join(hubDir, 'skills');
    if (!(await isDir(skillsDir))) {
      continue;
    }
    const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const manifestPath = path.join(skillsDir, entry.name, '.sync-manifest.json');
      if ((await readTextIfExists(manifestPath)) !== undefined) {
        results.push({ skillName: entry.name, manifestPath });
      }
    }
  }
  return results;
}

/**
 * 5. 通用外部文档同步清单（.sync-manifest.json）变更检测：
 * 扫描包含 `.sync-manifest.json` 的 Skill 或项目目录，校验源文档数量与 SHA-256 内容漂移（零特定项目硬编码）。
 */
export async function checkSyncedSkillDocs(
  paths: HubPaths,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const skillManifests = await discoverSyncedSkillManifests(paths);

  for (const [projName, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    const candidates = [
      ...skillManifests,
      {
        skillName: projName,
        manifestPath: path.join(binding.path, '.sync-manifest.json'),
      },
    ];

    let matchedManifestText: string | undefined;
    let matchedSkillName = projName;
    for (const item of candidates) {
      const text = await readTextIfExists(item.manifestPath);
      if (text !== undefined) {
        matchedManifestText = text;
        matchedSkillName = item.skillName;
        break;
      }
    }

    let manifest: SyncManifest | undefined;
    if (matchedManifestText !== undefined) {
      try {
        manifest = JSON.parse(matchedManifestText) as SyncManifest;
      } catch {
        issues.push({
          level: 'warn',
          code: 'SKILL_DOCS_MANIFEST_INVALID',
          project: projName,
          message: '.sync-manifest.json 格式解析失败',
        });
        continue;
      }
    }

    if (manifest?.project && manifest.project !== projName) {
      continue;
    }

    const candidateDocDirs = [
      ...(manifest?.docsRelDir ? [path.join(binding.path, manifest.docsRelDir)] : []),
      path.join(binding.path, 'docs', 'components'),
      path.join(binding.path, 'examples', 'docs', 'zh-CN'),
    ];

    let docsDir: string | undefined;
    for (const candidate of candidateDocDirs) {
      if (await isDir(candidate)) {
        docsDir = candidate;
        break;
      }
    }
    if (!docsDir) {
      continue;
    }

    let entries: string[] = [];
    try {
      entries = (await readdir(docsDir)).filter((f) => f.endsWith('.md'));
    } catch {
      continue;
    }

    if (!manifest) {
      issues.push({
        level: 'info',
        code: 'SKILL_DOCS_NO_MANIFEST',
        project: projName,
        message: `检测到项目 "${projName}" 的源文档目录（当前 ${entries.length} 篇 .md），暂无 .sync-manifest.json 记录`,
        hint: '可通过技能同步工具生成基线清单',
      });
      continue;
    }

    const hashMap = manifest.hashes ?? manifest.files;
    const expected =
      manifest.fileCount ??
      manifest.total_files ??
      (hashMap ? Object.keys(hashMap).length : undefined);
    if (expected !== undefined && expected !== entries.length) {
      issues.push({
        level: 'warn',
        code: 'SKILL_DOCS_COUNT_DRIFT',
        project: projName,
        message: `${matchedSkillName} 源文档篇数发生变化: 现有 ${entries.length} 篇，清单记录 ${expected} 篇`,
        hint: `请重新提取 ${matchedSkillName} 文档并更新技能清单`,
      });
      continue;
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
          code: 'SKILL_DOCS_CONTENT_DRIFT',
          project: projName,
          message: `${matchedSkillName} 检测到 ${changed} 篇文档内容发生变更`,
          hint: `建议同步刷新 ${matchedSkillName} 技能内容`,
        });
      }
    }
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

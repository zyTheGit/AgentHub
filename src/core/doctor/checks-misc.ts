import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists, stripBom } from '../../infra/fsutil.js';
import type { ProjectBinding } from '../../schema/index.js';
import { extractManagedBlock, sha256 } from '../markers.js';
import { type HubPaths } from '../sot/home.js';
import { discoverHubs } from '../sot/loader.js';
import { resolveProject } from '../sot/resolver.js';
import { isPlainObject } from '../sync/clean-helpers.js';
import {
  IGNORE_BLOCK_END,
  IGNORE_BLOCK_START,
  PERMISSION_CATEGORIES,
  resolveIgnoreTargetFiles,
  resolveSettingsTargetFiles,
} from '../sync/settings-merger.js';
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
  const hubMap = await discoverHubs(paths);
  const rootDirs = [paths.systemDir, ...Array.from(hubMap.values()).map((h) => h.dir)];
  for (const hubDir of rootDirs) {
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

/** 11. 检查项目级托管 Settings（permissions/hooks）与 Ignore 托管块漂移。 */
export async function checkSettingsAndIgnoreDrift(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    let resolved;
    try {
      resolved = await resolveProject(homeDir, name);
    } catch {
      continue;
    }

    const perms = resolved.settings?.permissions;
    const hooks = resolved.settings?.hooks;
    const hasPerms = Boolean(
      perms && PERMISSION_CATEGORIES.some((cat) => (perms[cat]?.length ?? 0) > 0),
    );
    const hasHooks = Boolean(hooks && Object.keys(hooks).length > 0);

    if (hasPerms || hasHooks) {
      for (const targetDesc of resolveSettingsTargetFiles(resolved)) {
        const raw = await readTextIfExists(targetDesc.filePath);
        if (raw === undefined) {
          issues.push({
            level: 'warn',
            code: 'SETTINGS_FILE_MISSING',
            project: name,
            message: `项目 "${name}" 缺少托管 Settings 文件: ${targetDesc.relativePath}`,
            hint: `运行 "ahub sync ${name}" 同步托管权限与 Hooks`,
          });
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          issues.push({
            level: 'warn',
            code: 'SETTINGS_DRIFT',
            project: name,
            message: `项目 "${name}" 的 Settings 文件 ${targetDesc.relativePath} JSON 格式损坏`,
            hint: `修复 JSON 后运行 "ahub sync ${name}"`,
          });
          continue;
        }
        if (!isPlainObject(parsed)) {
          issues.push({
            level: 'warn',
            code: 'SETTINGS_DRIFT',
            project: name,
            message: `项目 "${name}" 的 Settings 文件 ${targetDesc.relativePath} 根节点非对象`,
            hint: `运行 "ahub sync ${name}" 恢复托管配置`,
          });
          continue;
        }

        const missingParts: string[] = [];
        const permObj = isPlainObject(parsed.permissions) ? parsed.permissions : {};
        for (const cat of PERMISSION_CATEGORIES) {
          const expectedItems: readonly string[] = perms?.[cat] ?? [];
          if (expectedItems.length === 0) {
            continue;
          }
          const actualSet = new Set(
            Array.isArray(permObj[cat])
              ? permObj[cat].filter((v): v is string => typeof v === 'string')
              : [],
          );
          const missing = expectedItems.filter((item: string) => !actualSet.has(item));
          if (missing.length > 0) {
            missingParts.push(`permissions.${cat} 缺失 ${missing.length} 项`);
          }
        }

        if (hasHooks && hooks) {
          const actualHooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
          for (const [hk, hv] of Object.entries(hooks)) {
            if (JSON.stringify(actualHooks[hk]) !== JSON.stringify(hv)) {
              missingParts.push(`hooks.${hk} 不一致`);
            }
          }
        }

        if (missingParts.length > 0) {
          issues.push({
            level: 'warn',
            code: 'SETTINGS_DRIFT',
            project: name,
            message: `项目 "${name}" 的 ${targetDesc.relativePath} 与 SoT 声明发生漂移（${missingParts.join('；')}）`,
            hint: `运行 "ahub sync ${name}" 重新同步托管 Settings`,
          });
        }
      }
    }

    const ignoreItems = resolved.ignore ?? [];
    if (ignoreItems.length > 0) {
      const expectedIgnoreHash = sha256(ignoreItems.join('\n').trim());
      for (const ignoreDesc of resolveIgnoreTargetFiles(resolved)) {
        const raw = await readTextIfExists(ignoreDesc.filePath);
        if (raw === undefined) {
          issues.push({
            level: 'warn',
            code: 'IGNORE_FILE_MISSING',
            project: name,
            message: `项目 "${name}" 缺少托管 Ignore 文件: ${ignoreDesc.relativePath}`,
            hint: `运行 "ahub sync ${name}" 生成忽略规则`,
          });
          continue;
        }
        const block = extractManagedBlock(raw, IGNORE_BLOCK_START, IGNORE_BLOCK_END);
        if (!block.found) {
          issues.push({
            level: 'warn',
            code: 'IGNORE_BLOCK_MISSING',
            project: name,
            message: `项目 "${name}" 的 ${ignoreDesc.relativePath} 未包含 AGENTHUB 托管块`,
            hint: `运行 "ahub sync ${name}" 注入托管忽略块`,
          });
          continue;
        }
        if (sha256(block.body.trim()) !== expectedIgnoreHash) {
          issues.push({
            level: 'warn',
            code: 'IGNORE_DRIFT',
            project: name,
            message: `项目 "${name}" 的 ${ignoreDesc.relativePath} 托管忽略块与最新 SoT 不一致（已发生漂移）`,
            hint: `运行 "ahub sync ${name} --force" 刷新托管忽略块`,
          });
        }
      }
    }
  }

  return issues;
}

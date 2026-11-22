import { promises as fs } from 'node:fs';
import path from 'node:path';
import { normalizeLf, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { removeManagedBlock, upsertManagedBlock } from '../markers.js';

const EXCLUDE_START = '# BEGIN AGENTHUB';
const EXCLUDE_END = '# END AGENTHUB';

export interface UpsertGitExcludeOptions {
  readonly dryRun?: boolean;
}

export interface UpsertGitExcludeResult {
  readonly updated: boolean;
  readonly filePath: string;
}

function normalizeExcludeEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const raw of entries) {
    const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (cleaned === '' || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    normalized.push(cleaned);
  }

  return normalized.sort((a, b) => a.localeCompare(b));
}

async function isGitRepoDir(projectPath: string): Promise<boolean> {
  const gitDir = path.join(projectPath, '.git');
  try {
    const stat = await fs.stat(gitDir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 在 <projectPath>/.git/info/exclude 中维护 `# BEGIN AGENTHUB` / `# END AGENTHUB` 托管块。
 * 若条目集合收缩为空则移除托管块；若非 git 仓库则静默跳过，绝不修改团队共享 .gitignore。
 */
export async function upsertGitExclude(
  projectPath: string,
  entries: string[],
  opts: UpsertGitExcludeOptions = {},
): Promise<UpsertGitExcludeResult> {
  const filePath = path.join(projectPath, '.git', 'info', 'exclude');
  if (!(await isGitRepoDir(projectPath))) {
    return { updated: false, filePath };
  }

  const normalizedEntries = normalizeExcludeEntries(entries);
  if (normalizedEntries.length === 0) {
    return removeGitExclude(projectPath, opts);
  }

  const existing = (await readTextIfExists(filePath)) ?? '';
  const body = normalizedEntries.join('\n');
  const nextContent = upsertManagedBlock(existing, body, {
    startMarker: EXCLUDE_START,
    endMarker: EXCLUDE_END,
    force: true,
  });

  if (normalizeLf(nextContent) === normalizeLf(existing)) {
    return { updated: false, filePath };
  }

  if (!opts.dryRun) {
    await writeTextAtomic(filePath, nextContent);
  }

  return { updated: true, filePath };
}

/**
 * 从 <projectPath>/.git/info/exclude 中精准移除 AGENTHUB 托管块（保留用户手写规则）
 */
export async function removeGitExclude(
  projectPath: string,
  opts: UpsertGitExcludeOptions = {},
): Promise<UpsertGitExcludeResult> {
  const filePath = path.join(projectPath, '.git', 'info', 'exclude');
  if (!(await isGitRepoDir(projectPath))) {
    return { updated: false, filePath };
  }

  const existing = await readTextIfExists(filePath);
  if (existing === undefined) {
    return { updated: false, filePath };
  }

  const res = removeManagedBlock(existing, EXCLUDE_START, EXCLUDE_END);
  if (!res.removed) {
    return { updated: false, filePath };
  }

  if (!opts.dryRun) {
    await writeTextAtomic(filePath, res.content);
  }

  return { updated: true, filePath };
}

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import type { SkillLinkMode } from '../../schema/index.js';
import type { ResolvedSkillRef } from '../sot/resolver.js';

export const SKILL_MANIFEST_FILE = '.agenthub-skill-manifest.json';

export interface SkillLinkOptions {
  readonly dryRun?: boolean;
}

export interface SkillLinkResult {
  readonly skillName: string;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly mode: SkillLinkMode | 'skipped';
  readonly action: 'linked' | 'copied' | 'unchanged' | 'dry-run';
  readonly reason?: string;
}

interface SkillManifest {
  readonly version: 1;
  readonly skillName: string;
  readonly sourceDir: string;
  readonly rootHash: string;
  readonly files: Record<string, string>;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function inspectExistingTarget(
  dst: string,
): Promise<{ kind: 'missing' } | { kind: 'symlink'; target: string } | { kind: 'other' }> {
  try {
    const stat = await fs.lstat(dst);
    if (stat.isSymbolicLink()) {
      const rawTarget = await fs.readlink(dst);
      const resolvedTarget = path.resolve(path.dirname(dst), rawTarget);
      return { kind: 'symlink', target: resolvedTarget };
    }
    return { kind: 'other' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    throw err;
  }
}

async function collectFileHashes(rootDir: string, prefix = ''): Promise<Record<string, string>> {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  const files: Record<string, string> = {};

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (entry.name === SKILL_MANIFEST_FILE) {
      continue;
    }
    const fullPath = path.join(rootDir, entry.name);
    const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      Object.assign(files, await collectFileHashes(fullPath, relPath));
    } else if (entry.isFile()) {
      const buf = await fs.readFile(fullPath);
      files[relPath] = createHash('sha256').update(buf).digest('hex');
    }
  }

  return files;
}

async function buildSkillManifest(skill: ResolvedSkillRef): Promise<SkillManifest> {
  const files = await collectFileHashes(skill.sourceDir);
  const digest = createHash('sha256');
  for (const [relPath, hash] of Object.entries(files)) {
    digest.update(`${relPath}:${hash}\n`, 'utf8');
  }

  return {
    version: 1,
    skillName: skill.name,
    sourceDir: skill.sourceDir,
    rootHash: digest.digest('hex'),
    files,
  };
}

async function hasMatchingManifest(dst: string, expectedHash: string): Promise<boolean> {
  const raw = await readTextIfExists(path.join(dst, SKILL_MANIFEST_FILE));
  if (!raw) {
    return false;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SkillManifest>;
    return parsed.rootHash === expectedHash;
  } catch {
    return false;
  }
}

async function copySkillWithManifest(
  skill: ResolvedSkillRef,
  dst: string,
  dryRun: boolean,
  fallbackReason?: string,
): Promise<SkillLinkResult> {
  const manifest = await buildSkillManifest(skill);
  const existing = await inspectExistingTarget(dst);

  if (existing.kind === 'other' && (await hasMatchingManifest(dst, manifest.rootHash))) {
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'copy',
      action: 'unchanged',
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  }

  if (dryRun) {
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'copy',
      action: 'dry-run',
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  }

  if (existing.kind !== 'missing') {
    await fs.rm(dst, { recursive: true, force: true });
  }
  await ensureDir(path.dirname(dst));
  await fs.cp(skill.sourceDir, dst, { recursive: true });
  await writeTextAtomic(
    path.join(dst, SKILL_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return {
    skillName: skill.name,
    sourceDir: skill.sourceDir,
    targetDir: dst,
    mode: 'copy',
    action: 'copied',
    ...(fallbackReason ? { reason: fallbackReason } : {}),
  };
}

async function linkSingleSkill(
  skill: ResolvedSkillRef,
  dst: string,
  mode: SkillLinkMode,
  dryRun: boolean,
): Promise<SkillLinkResult> {
  if (!(await isDirectory(skill.sourceDir))) {
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'skipped',
      action: 'unchanged',
      reason: `Source skill directory not found: ${skill.sourceDir}`,
    };
  }

  if (mode === 'copy') {
    return copySkillWithManifest(skill, dst, dryRun);
  }

  const existing = await inspectExistingTarget(dst);
  if (
    existing.kind === 'symlink' &&
    pathIdentityKey(existing.target) === pathIdentityKey(skill.sourceDir)
  ) {
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'junction',
      action: 'unchanged',
    };
  }

  if (dryRun) {
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'junction',
      action: 'dry-run',
    };
  }

  try {
    await ensureDir(path.dirname(dst));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (existing.kind === 'missing') {
      await fs.symlink(skill.sourceDir, dst, linkType);
    } else {
      const tmpLink = `${dst}.tmp-link-${Date.now()}`;
      try {
        await fs.symlink(skill.sourceDir, tmpLink, linkType);
        await fs.rm(dst, { recursive: true, force: true });
        await fs.rename(tmpLink, dst);
      } catch (innerErr) {
        await fs.rm(tmpLink, { recursive: true, force: true }).catch(() => {});
        throw innerErr;
      }
    }
    return {
      skillName: skill.name,
      sourceDir: skill.sourceDir,
      targetDir: dst,
      mode: 'junction',
      action: 'linked',
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return copySkillWithManifest(skill, dst, dryRun, `Junction fallback to copy: ${reason}`);
  }
}

/**
 * 分发 Skills 到多个目标目录。
 * Windows 优先使用 fs.symlink(..., 'junction')（无需管理员权限）；
 * 若指向相同路径则幂等跳过；失败或 mode==='copy' 时自动降级为带 manifest 哈希校验的实体拷贝。
 */
export async function linkSkills(
  skills: ResolvedSkillRef[],
  targetDirs: string[],
  mode: SkillLinkMode,
  opts: SkillLinkOptions = {},
): Promise<SkillLinkResult[]> {
  const dryRun = opts.dryRun ?? false;
  const results: SkillLinkResult[] = [];
  const seenDirs = new Set<string>();

  for (const baseDir of targetDirs) {
    const key = pathIdentityKey(baseDir);
    if (seenDirs.has(key)) {
      continue;
    }
    seenDirs.add(key);

    for (const skill of skills) {
      const dst = path.join(baseDir, skill.name);
      results.push(await linkSingleSkill(skill, dst, mode, dryRun));
    }
  }

  return results;
}

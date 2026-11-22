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

export interface ManagedSkillInspection {
  readonly managed: boolean;
  readonly kind: 'missing' | 'symlink' | 'copy' | 'unmanaged';
  readonly linkTarget?: string;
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

function normalizeLinkTarget(rawTarget: string, baseDir: string): string {
  const stripped = rawTarget.replace(/^\\\\\?\\/, '');
  return path.resolve(baseDir, stripped);
}

function isPathInsideAny(candidatePath: string, roots: readonly string[]): boolean {
  const candidateKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  for (const root of roots) {
    const rootKey = pathIdentityKey(root).replace(/\/+$/, '');
    if (candidateKey === rootKey || candidateKey.startsWith(`${rootKey}/`)) {
      return true;
    }
  }
  return false;
}

async function inspectExistingTarget(
  dst: string,
): Promise<{ kind: 'missing' } | { kind: 'symlink'; target: string } | { kind: 'other' }> {
  try {
    const stat = await fs.lstat(dst);
    if (stat.isSymbolicLink()) {
      const rawTarget = await fs.readlink(dst);
      return { kind: 'symlink', target: normalizeLinkTarget(rawTarget, path.dirname(dst)) };
    }
    return { kind: 'other' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    throw err;
  }
}

/**
 * 特征校验目标 Skill 目录是否由 AgentHub 托管：
 * - Junction/Symlink：若提供 hubRoots，必须指向 hubRoots 之内；
 * - 实体副本目录：必须包含合法的 `.agenthub-skill-manifest.json`（若提供 hubRoots，则校验 sourceDir 归属）。
 */
export async function inspectManagedSkillTarget(
  dst: string,
  hubRoots?: readonly string[],
): Promise<ManagedSkillInspection> {
  const roots = hubRoots?.filter((r) => r.trim() !== '');
  let st: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    st = await fs.lstat(dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { managed: false, kind: 'missing' };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    try {
      const rawTarget = await fs.readlink(dst);
      const resolvedTarget = normalizeLinkTarget(rawTarget, path.dirname(dst));
      if (!roots || roots.length === 0 || isPathInsideAny(resolvedTarget, roots)) {
        return {
          managed: true,
          kind: 'symlink',
          linkTarget: resolvedTarget,
          reason: 'Junction/Symlink 指向 AgentHub 源码目录',
        };
      }
      return { managed: false, kind: 'unmanaged', linkTarget: resolvedTarget };
    } catch {
      return { managed: false, kind: 'unmanaged' };
    }
  }

  if (st.isDirectory()) {
    const manifestRaw = await readTextIfExists(path.join(dst, SKILL_MANIFEST_FILE));
    if (!manifestRaw) {
      return { managed: false, kind: 'unmanaged' };
    }
    try {
      const parsed = JSON.parse(manifestRaw) as { version?: unknown; sourceDir?: unknown };
      if (parsed.version !== 1 || typeof parsed.sourceDir !== 'string') {
        return { managed: false, kind: 'unmanaged' };
      }
      if (!roots || roots.length === 0 || isPathInsideAny(parsed.sourceDir, roots)) {
        return {
          managed: true,
          kind: 'copy',
          linkTarget: parsed.sourceDir,
          reason: `目录包含托管清单 ${SKILL_MANIFEST_FILE}`,
        };
      }
    } catch {
      return { managed: false, kind: 'unmanaged' };
    }
  }

  return { managed: false, kind: 'unmanaged' };
}

/**
 * 安全移除单个托管 Skill（绝不穿透删除 Hub 源码目录，也绝不误删非托管目录）。
 */
export async function removeManagedSkillTarget(
  dst: string,
  opts: { readonly hubRoots?: readonly string[]; readonly dryRun?: boolean } = {},
): Promise<{ readonly removed: boolean; readonly inspection: ManagedSkillInspection }> {
  const inspection = await inspectManagedSkillTarget(dst, opts.hubRoots);
  if (!inspection.managed) {
    return { removed: false, inspection };
  }
  if (opts.dryRun) {
    return { removed: true, inspection };
  }

  if (inspection.kind === 'symlink') {
    try {
      await fs.unlink(dst);
      return { removed: true, inspection };
    } catch {
      try {
        await fs.rmdir(dst);
        return { removed: true, inspection };
      } catch {
        return { removed: false, inspection };
      }
    }
  }

  try {
    await fs.rm(dst, { recursive: true, force: true });
    return { removed: true, inspection };
  } catch {
    return { removed: false, inspection };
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

  if (existing.kind === 'symlink') {
    await fs.unlink(dst).catch(() => fs.rmdir(dst));
  } else if (existing.kind === 'other') {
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

  if (existing.kind === 'other') {
    const manifest = await buildSkillManifest(skill);
    if (await hasMatchingManifest(dst, manifest.rootHash)) {
      return {
        skillName: skill.name,
        sourceDir: skill.sourceDir,
        targetDir: dst,
        mode: 'copy',
        action: 'unchanged',
      };
    }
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
        if (existing.kind === 'symlink') {
          await fs.unlink(dst).catch(() => fs.rmdir(dst));
        } else {
          await fs.rm(dst, { recursive: true, force: true });
        }
        await fs.rename(tmpLink, dst);
      } catch (innerErr) {
        await fs
          .unlink(tmpLink)
          .catch(() => fs.rm(tmpLink, { recursive: true, force: true }).catch(() => {}));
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

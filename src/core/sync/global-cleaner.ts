import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import {
  cleanJsonMcpFile,
  cleanTomlManagedFile,
  type FileCleanAccumulator,
  fileExists,
  safeRemoveDir,
  safeUnlink,
} from './clean-helpers.js';
import { SKILL_MANIFEST_FILE } from './skill-linker.js';

export interface GlobalCleanOptions {
  readonly hubSkillRoots: readonly string[];
  readonly targets: readonly TargetId[];
  readonly mcpServerNames?: readonly string[];
  readonly customTargets?: Record<string, CustomTargetDefinition>;
  readonly userHomeDir?: string;
  readonly globalFingerprintPath?: string;
  readonly dryRun?: boolean;
}

export interface GlobalCleanReport {
  readonly removedSkillLinks: string[];
  readonly cleanedMcpFiles: string[];
  readonly removedMcpFiles: string[];
  readonly fingerprintRemoved: boolean;
}

async function safeRemoveSymlink(linkPath: string): Promise<boolean> {
  try {
    await fs.unlink(linkPath);
    return true;
  } catch {
    try {
      await fs.rmdir(linkPath);
      return true;
    } catch {
      return false;
    }
  }
}

function normalizeLinkTarget(rawTarget: string, baseDir: string): string {
  const stripped = rawTarget.replace(/^\\\\\?\\/, '');
  return path.resolve(baseDir, stripped);
}

function isPathInsideAny(candidatePath: string, roots: readonly string[]): boolean {
  const candidateKey = pathIdentityKey(candidatePath);
  for (const root of roots) {
    const rootKey = pathIdentityKey(root).replace(/\/+$/, '');
    if (candidateKey === rootKey || candidateKey.startsWith(`${rootKey}/`)) {
      return true;
    }
  }
  return false;
}

function collectGlobalSkillDirs(userHome: string, targets: readonly TargetId[]): string[] {
  const candidates: string[] = [];
  const targetSet = new Set<string>(targets);
  if (targetSet.has('claude')) {
    candidates.push(path.join(userHome, '.claude', 'skills'));
  }
  if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
    candidates.push(path.join(userHome, '.agents', 'skills'));
  }
  if (targetSet.has('agy')) {
    candidates.push(path.join(userHome, '.gemini', 'config', 'skills'));
  }
  if (targetSet.has('qoder')) {
    candidates.push(path.join(userHome, '.qoder', 'skills'));
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const key = pathIdentityKey(dir);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(dir);
    }
  }
  return deduped;
}

/**
 * 安全清理指定 Hub 投影到用户全局客户端目录的 Skills 软链/副本、全局 MCP 托管项与全局指纹。
 * 对 symlink/junction 仅移除链接本身，绝不穿透删除 Hub 源码目录。
 */
export async function cleanGlobalProjections(
  options: GlobalCleanOptions,
): Promise<GlobalCleanReport> {
  const dryRun = options.dryRun ?? false;
  const userHome = options.userHomeDir ?? os.homedir();
  const mcpServerNames = options.mcpServerNames ?? [];
  const hubRoots = options.hubSkillRoots.filter((r) => r.trim() !== '');
  const removedSkillLinks: string[] = [];
  const cleanedMcpFiles: string[] = [];
  const removedMcpFiles: string[] = [];
  const mcpReport: FileCleanAccumulator = {
    cleanedFiles: cleanedMcpFiles,
    removedFiles: removedMcpFiles,
  };
  const targetSet = new Set<string>(options.targets);

  if (hubRoots.length > 0) {
    const globalSkillDirs = collectGlobalSkillDirs(userHome, options.targets);
    for (const baseDir of globalSkillDirs) {
      let entries: string[];
      try {
        entries = (await fs.readdir(baseDir)).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }

      for (const entryName of entries) {
        const entryPath = path.join(baseDir, entryName);
        let st: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          st = await fs.lstat(entryPath);
        } catch {
          continue;
        }

        if (st.isSymbolicLink()) {
          try {
            const rawTarget = await fs.readlink(entryPath);
            const resolvedTarget = normalizeLinkTarget(rawTarget, path.dirname(entryPath));
            if (isPathInsideAny(resolvedTarget, hubRoots)) {
              if (dryRun || (await safeRemoveSymlink(entryPath))) {
                removedSkillLinks.push(entryPath);
              }
            }
          } catch {
            // 忽略读取失败的异常链接
          }
          continue;
        }

        if (st.isDirectory()) {
          const manifestRaw = await readTextIfExists(path.join(entryPath, SKILL_MANIFEST_FILE));
          if (!manifestRaw) {
            continue;
          }
          try {
            const parsed = JSON.parse(manifestRaw) as { sourceDir?: unknown };
            if (
              typeof parsed.sourceDir === 'string' &&
              isPathInsideAny(parsed.sourceDir, hubRoots)
            ) {
              if (dryRun || (await safeRemoveDir(entryPath))) {
                removedSkillLinks.push(entryPath);
              }
            }
          } catch {
            // manifest 损坏则跳过
          }
        }
      }
    }
  }

  if (targetSet.has('agy') && mcpServerNames.length > 0) {
    await cleanJsonMcpFile(
      path.join(userHome, '.gemini', 'config', 'mcp_config.json'),
      mcpServerNames,
      'mcpServers',
      mcpReport,
      dryRun,
    );
  }

  if (options.customTargets) {
    for (const [targetName, def] of Object.entries(options.customTargets)) {
      if (!targetSet.has(targetName) || !def.mcp) {
        continue;
      }
      const rawPath = def.mcp.path;
      const isHomePath = rawPath.startsWith('~/') || rawPath.startsWith('~\\');
      if (!isHomePath && !path.isAbsolute(rawPath)) {
        continue;
      }
      const filePath = isHomePath ? path.join(userHome, rawPath.slice(2)) : rawPath;
      if (def.mcp.format === 'toml_mcp_servers') {
        await cleanTomlManagedFile(filePath, mcpReport, dryRun);
      } else {
        await cleanJsonMcpFile(
          filePath,
          mcpServerNames,
          def.mcp.root_key ?? 'mcpServers',
          mcpReport,
          dryRun,
        );
      }
    }
  }

  let fingerprintRemoved = false;
  if (options.globalFingerprintPath && (await fileExists(options.globalFingerprintPath))) {
    fingerprintRemoved = dryRun ? true : await safeUnlink(options.globalFingerprintPath);
  }

  return {
    removedSkillLinks,
    cleanedMcpFiles,
    removedMcpFiles,
    fingerprintRemoved,
  };
}

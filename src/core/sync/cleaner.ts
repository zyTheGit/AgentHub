import path from 'node:path';
import { pathIdentityKey } from '../../infra/fsutil.js';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import {
  cleanJsonMcpFile,
  cleanManagedFile,
  cleanTomlManagedFile,
  type FileCleanAccumulator,
  fileExists,
  removeDirIfEmpty,
  safeRemoveDir,
  safeUnlink,
} from './clean-helpers.js';
import { removeGitExclude } from './exclude.js';

export {
  cleanGlobalProjections,
  type GlobalCleanOptions,
  type GlobalCleanReport,
} from './global-cleaner.js';

export interface CleanReport {
  readonly cleanedFiles: string[];
  readonly removedFiles: string[];
  readonly removedDirs: string[];
  readonly excludeCleaned: boolean;
  readonly fingerprintRemoved?: boolean;
}

export interface CleanProjectOptions {
  readonly mcpServerNames?: readonly string[];
  readonly homeDir?: string;
  readonly projectName?: string;
  readonly dryRun?: boolean;
}

/**
 * 安全清理指定项目中的 AgentHub 投影生成物：
 * - 对含托管块的文件（AGENTS.md / CLAUDE.md / project_rules.md / 自定义 single_file）：
 *   若块外有用户手写内容则仅移除托管块；若文件为空则安全删除。
 * - 清理各客户端生成的 rules / skills / agents 子目录（若父目录变空则一并清理）。
 * - 清理项目级 MCP 投影（.codex/config.toml 托管块及 JSON MCP 托管 server 键）。
 * - 清理 .git/info/exclude 中的 AGENTHUB 托管块及可选清理状态指纹文件。
 */
export async function cleanProjectProjections(
  projectPath: string,
  targets: TargetId[],
  customTargets?: Record<string, CustomTargetDefinition>,
  options: CleanProjectOptions = {},
): Promise<CleanReport> {
  const dryRun = options.dryRun ?? false;
  const mcpServerNames = options.mcpServerNames ?? [];
  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const fileReport: FileCleanAccumulator = { cleanedFiles, removedFiles };
  const targetSet = new Set<string>(targets);

  const managedFiles = new Set<string>([
    path.join(projectPath, 'AGENTS.md'),
    path.join(projectPath, 'CLAUDE.md'),
    path.join(projectPath, '.trae', 'rules', 'project_rules.md'),
  ]);

  const dirsToRemove = new Set<string>();
  const parentDirsToPrune = new Set<string>();

  if (targetSet.has('claude')) {
    dirsToRemove.add(path.join(projectPath, '.claude', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.claude', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.claude'));
  }
  if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
    dirsToRemove.add(path.join(projectPath, '.agents', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.agents', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.agents'));
  }
  if (targetSet.has('codex')) {
    parentDirsToPrune.add(path.join(projectPath, '.codex'));
  }
  if (targetSet.has('pi')) {
    parentDirsToPrune.add(path.join(projectPath, '.pi'));
  }
  if (targetSet.has('qoder')) {
    dirsToRemove.add(path.join(projectPath, '.qoder', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.qoder', 'agents'));
    dirsToRemove.add(path.join(projectPath, '.qoder', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.qoder'));
  }
  if (targetSet.has('trae')) {
    dirsToRemove.add(path.join(projectPath, '.trae', 'rules'));
    dirsToRemove.add(path.join(projectPath, '.trae', 'skills'));
    parentDirsToPrune.add(path.join(projectPath, '.trae'));
  }

  if (customTargets) {
    for (const [name, def] of Object.entries(customTargets)) {
      if (!targetSet.has(name)) {
        continue;
      }
      if (def.rules?.single_file) {
        const singleFilePath = path.join(projectPath, def.rules.single_file);
        managedFiles.add(singleFilePath);
        parentDirsToPrune.add(path.dirname(singleFilePath));
      }
      if (def.rules?.dir) {
        const rulesDir = path.join(projectPath, def.rules.dir);
        dirsToRemove.add(rulesDir);
        parentDirsToPrune.add(path.dirname(rulesDir));
      }
      if (def.skills_dir) {
        const skillsDir = path.join(projectPath, def.skills_dir);
        dirsToRemove.add(skillsDir);
        parentDirsToPrune.add(path.dirname(skillsDir));
      }
    }
  }

  for (const filePath of managedFiles) {
    await cleanManagedFile(filePath, fileReport, dryRun);
  }

  if (targetSet.has('codex')) {
    await cleanTomlManagedFile(path.join(projectPath, '.codex', 'config.toml'), fileReport, dryRun);
  }

  if (mcpServerNames.length > 0) {
    const jsonMcpTargets: Array<{ target: string; relPath: string }> = [
      { target: 'claude', relPath: '.mcp.json' },
      { target: 'pi', relPath: '.pi/settings.json' },
      { target: 'qoder', relPath: '.qoder/mcp.json' },
      { target: 'trae', relPath: '.trae/mcp.json' },
    ];
    for (const item of jsonMcpTargets) {
      if (targetSet.has(item.target)) {
        await cleanJsonMcpFile(
          path.join(projectPath, item.relPath),
          mcpServerNames,
          'mcpServers',
          fileReport,
          dryRun,
        );
      }
    }
  }

  if (customTargets) {
    for (const [name, def] of Object.entries(customTargets)) {
      if (!targetSet.has(name) || !def.mcp) {
        continue;
      }
      const rawPath = def.mcp.path;
      const isHomePath = rawPath.startsWith('~/') || rawPath.startsWith('~\\');
      if (isHomePath || path.isAbsolute(rawPath)) {
        continue;
      }
      const mcpFilePath = path.join(projectPath, rawPath);
      parentDirsToPrune.add(path.dirname(mcpFilePath));
      if (def.mcp.format === 'toml_mcp_servers') {
        await cleanTomlManagedFile(mcpFilePath, fileReport, dryRun);
      } else {
        await cleanJsonMcpFile(
          mcpFilePath,
          mcpServerNames,
          def.mcp.root_key ?? 'mcpServers',
          fileReport,
          dryRun,
        );
      }
    }
  }

  for (const dirPath of dirsToRemove) {
    if (await fileExists(dirPath)) {
      if (dryRun || (await safeRemoveDir(dirPath))) {
        removedDirs.push(dirPath);
      }
    }
  }

  if (!dryRun) {
    const sortedParents = [...parentDirsToPrune].sort((a, b) => b.length - a.length);
    for (const parentDir of sortedParents) {
      if (pathIdentityKey(parentDir) !== pathIdentityKey(projectPath)) {
        await removeDirIfEmpty(parentDir);
      }
    }
  }

  const excludeRes = await removeGitExclude(projectPath, { dryRun });

  let fingerprintRemoved: boolean | undefined;
  if (options.homeDir && options.projectName) {
    const fpPath = path.join(
      options.homeDir,
      '.local',
      'state',
      'fingerprints',
      `${options.projectName}.json`,
    );
    if (await fileExists(fpPath)) {
      fingerprintRemoved = dryRun ? true : await safeUnlink(fpPath);
    } else {
      fingerprintRemoved = false;
    }
  }

  return {
    cleanedFiles,
    removedFiles,
    removedDirs,
    excludeCleaned: excludeRes.updated,
    ...(fingerprintRemoved !== undefined ? { fingerprintRemoved } : {}),
  };
}

import path from 'node:path';
import { pathIdentityKey } from '../../infra/fsutil.js';
import { getBuiltinRootDir } from '../sot/home.js';
import {
  getRepoLocalPaths,
  hasRepoLocalConfig,
  resolveRepoLocalProject,
} from '../sot/local-resolver.js';
import {
  cleanManagedFile,
  cleanTomlManagedFile,
  type FileCleanAccumulator,
  fileExists,
  removeDirIfEmpty,
  safeRemoveDir,
  safeUnlink,
} from './clean-helpers.js';
import { type CleanReport, cleanProjectProjections } from './cleaner.js';
import { loadManifest } from './manifest.js';
import { CODEX_MCP_START, removeManagedJsonKeys } from './mcp-matrix.js';
import { removeManagedJsonSetItems } from './settings-merger.js';
import { removeManagedSkillTarget } from './skill-linker.js';
import { pruneEmptyParentsUpTo } from './stale-cleaner.js';

function isInsideDir(candidate: string, parent: string): boolean {
  const p = pathIdentityKey(parent).replace(/\/+$/, '');
  const c = pathIdentityKey(candidate).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

function addUniquePath(list: string[], value: string): void {
  const key = pathIdentityKey(value);
  if (!list.some((item) => pathIdentityKey(item) === key)) {
    list.push(value);
  }
}

/**
 * 依据 `<project>/.agenthub/state/manifest.json` 精确剥离本地托管投影（零 Global Home 依赖），
 * 完整保留 `<!-- BEGIN/END AGENTHUB -->` 托管块之外的全部手写内容。
 */
export async function cleanLocalProjections(
  projectDir: string,
  options: { readonly dryRun?: boolean } = {},
): Promise<CleanReport> {
  const dryRun = options.dryRun ?? false;
  const localPaths = getRepoLocalPaths(projectDir);
  const manifest = await loadManifest(localPaths.manifestPath);

  if (!manifest) {
    if (await hasRepoLocalConfig(localPaths.projectDir)) {
      const resolved = await resolveRepoLocalProject(localPaths.projectDir);
      return cleanProjectProjections(localPaths.projectDir, resolved.targets, undefined, {
        dryRun,
      });
    }
    return {
      cleanedFiles: [],
      removedFiles: [],
      removedDirs: [],
      excludeCleaned: false,
    };
  }

  const cleanedFiles: string[] = [];
  const removedFiles: string[] = [];
  const removedDirs: string[] = [];
  const fileReport: FileCleanAccumulator = { cleanedFiles, removedFiles };
  const dirsToPruneIfEmpty = new Set<string>();

  for (const block of manifest.managedBlocks) {
    const targetPath = block.relativePath
      ? path.resolve(localPaths.projectDir, block.relativePath)
      : block.filePath;
    if (block.startMarker === CODEX_MCP_START) {
      await cleanTomlManagedFile(targetPath, fileReport, dryRun);
    } else {
      await cleanManagedFile(targetPath, fileReport, dryRun);
    }
    dirsToPruneIfEmpty.add(path.dirname(targetPath));
  }

  for (const pluginDir of manifest.pluginDirs) {
    if (
      path.basename(pluginDir).startsWith('agenthub-') &&
      isInsideDir(pluginDir, localPaths.projectDir) &&
      (await fileExists(pluginDir))
    ) {
      if (dryRun || (await safeRemoveDir(pluginDir))) {
        addUniquePath(removedDirs, pluginDir);
      }
      dirsToPruneIfEmpty.add(path.dirname(pluginDir));
      dirsToPruneIfEmpty.add(path.dirname(path.dirname(pluginDir)));
    }
  }

  for (const filePath of manifest.managedFiles) {
    if (isInsideDir(filePath, localPaths.projectDir) && (await fileExists(filePath))) {
      if (dryRun || (await safeUnlink(filePath))) {
        addUniquePath(removedFiles, filePath);
      }
      dirsToPruneIfEmpty.add(path.dirname(filePath));
    }
  }

  for (const skillLink of manifest.skillLinks) {
    if (isInsideDir(skillLink, localPaths.projectDir) && (await fileExists(skillLink))) {
      if (dryRun) {
        addUniquePath(removedDirs, skillLink);
      } else if (
        await removeManagedSkillTarget(skillLink, {
          hubRoots: [localPaths.configDir, getBuiltinRootDir()],
        })
      ) {
        addUniquePath(removedDirs, skillLink);
      }
      dirsToPruneIfEmpty.add(path.dirname(skillLink));
    }
  }

  for (const jsonRecord of manifest.managedJsonKeys) {
    const targetPath = jsonRecord.relativePath
      ? path.resolve(localPaths.projectDir, jsonRecord.relativePath)
      : jsonRecord.filePath;
    const res = await removeManagedJsonKeys(targetPath, jsonRecord.rootKey, jsonRecord.keys, {
      preserveFileWhenEmpty: jsonRecord.preserveFileWhenEmpty ?? true,
      dryRun,
    });
    if (res.action === 'updated') {
      addUniquePath(cleanedFiles, targetPath);
    } else if (res.action === 'removed') {
      addUniquePath(removedFiles, targetPath);
      dirsToPruneIfEmpty.add(path.dirname(targetPath));
    }
  }

  for (const setRecord of manifest.managedJsonSets ?? []) {
    const targetPath = setRecord.relativePath
      ? path.resolve(localPaths.projectDir, setRecord.relativePath)
      : setRecord.filePath;
    const res = await removeManagedJsonSetItems(targetPath, setRecord.jsonPath, setRecord.items, {
      preserveFileWhenEmpty: setRecord.preserveFileWhenEmpty ?? false,
      projectPath: localPaths.projectDir,
      dryRun,
    });
    if (res.action === 'updated') {
      addUniquePath(cleanedFiles, targetPath);
    } else if (res.action === 'removed') {
      addUniquePath(removedFiles, targetPath);
      dirsToPruneIfEmpty.add(path.dirname(targetPath));
    }
  }

  if (!dryRun) {
    for (const dir of dirsToPruneIfEmpty) {
      await pruneEmptyParentsUpTo(dir, localPaths.projectDir);
    }
  }

  let manifestRemoved = false;
  let fingerprintRemoved = false;
  if (!dryRun) {
    manifestRemoved = await safeUnlink(localPaths.manifestPath);
    fingerprintRemoved = await safeUnlink(localPaths.fingerprintsPath);
    await removeDirIfEmpty(localPaths.stateDir);
  }

  return {
    cleanedFiles,
    removedFiles,
    removedDirs,
    excludeCleaned: false,
    manifestRemoved,
    fingerprintRemoved,
  };
}

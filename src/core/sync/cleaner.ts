import { type Dirent, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey } from '../../infra/fsutil.js';
import {
  type CustomTargetDefinition,
  DEFAULT_TARGETS,
  type ProjectBinding,
  type TargetId,
} from '../../schema/index.js';
import { getBuiltinRootDir, getHubPaths } from '../sot/home.js';
import { loadMachineConfig, loadMcpRegistry } from '../sot/loader.js';
import { findProjectBinding } from '../sot/project-manager.js';
import { resolveProject } from '../sot/resolver.js';
import {
  cleanManagedFile,
  cleanTomlManagedFile,
  type FileCleanAccumulator,
  fileExists,
  removeDirIfEmpty,
  safeRemoveDir,
  safeUnlink,
} from './clean-helpers.js';
import { removeGitExclude } from './exclude.js';
import { getManifestPath, loadManifest } from './manifest.js';
import { CODEX_MCP_START, removeManagedJsonKeys } from './mcp-matrix.js';
import { removeManagedJsonSetItems } from './settings-merger.js';
import { removeManagedSkillTarget } from './skill-linker.js';
import { hasSourceHeaderSignature } from './stale-cleaner.js';
import { createTargetRegistry } from './target-registry.js';

export interface ProjectCleanContext {
  readonly targets: TargetId[];
  readonly mcpServerNames: string[];
}

export interface CleanReport {
  readonly cleanedFiles: string[];
  readonly removedFiles: string[];
  readonly removedDirs: string[];
  readonly excludeCleaned: boolean;
  readonly fingerprintRemoved?: boolean;
  readonly manifestRemoved?: boolean;
}

export interface CleanProjectOptions {
  readonly mcpServerNames?: readonly string[];
  readonly homeDir?: string;
  readonly projectName?: string;
  readonly userHomeDir?: string;
  readonly dryRun?: boolean;
}

/**
 * 在解绑前采集项目清理所需的上下文（项目绑定 targets 与解析后的 MCP server 名称），
 * 若 Profile 缺失导致 resolveProject 失败，则回退到绑定 targets 与根 `mcp.yaml` 注册表。
 */
export async function collectProjectCleanContext(
  homeDir: string,
  projectNameOrPath: string,
  fallbackBinding?: ProjectBinding,
): Promise<ProjectCleanContext> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath).catch(() => undefined);
  const found = machine ? findProjectBinding(machine, projectNameOrPath) : undefined;
  const resolvedName = found?.name ?? projectNameOrPath;
  const binding = fallbackBinding ?? found?.binding;

  try {
    const resolved = await resolveProject(homeDir, resolvedName);
    const targets = Array.from(
      new Set<TargetId>([...(binding?.targets ?? []), ...resolved.targets]),
    );
    return {
      targets,
      mcpServerNames: Object.keys(resolved.mcpServers),
    };
  } catch {
    let mcpServerNames: string[] = [];
    try {
      const registry = await loadMcpRegistry(paths.mcpPath);
      mcpServerNames = Object.keys(registry.servers);
    } catch {
      // 根 mcp.yaml 缺失或损坏时保持空集合
    }
    return {
      targets: Array.from(new Set<TargetId>(binding?.targets ?? [...DEFAULT_TARGETS])),
      mcpServerNames,
    };
  }
}

function addUnique(list: string[], value: string): void {
  const key = pathIdentityKey(value);
  if (!list.some((item) => pathIdentityKey(item) === key)) {
    list.push(value);
  }
}

function isInsideDir(candidate: string, parent: string): boolean {
  const p = pathIdentityKey(parent).replace(/\/+$/, '');
  const c = pathIdentityKey(candidate).replace(/\/+$/, '');
  return c === p || c.startsWith(`${p}/`);
}

/**
 * 安全精确清理指定项目中的 AgentHub 投影生成物（彻底废除整目录 `rm -rf`）：
 * 1. 优先依据 `.local/state/manifests/<project>.json` 精确回收托管文件、插件目录、Skill 链接与 JSON 托管键；
 * 2. 结合 TargetRegistry + 特征校验（托管块、`<!-- Source: ` 首行、Junction/`.agenthub-skill-manifest.json`、
 *    `agenthub-proj-*` 插件目录）兜底清理无 Manifest 场景；
 * 3. 绝不误删仓库自有非托管目录与文件（如 `custom-e2e-testing`、`.claude/plans/`）。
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
  const dirsToPruneIfEmpty = new Set<string>();

  let hubRoots: string[] | undefined;
  if (options.homeDir) {
    const paths = getHubPaths(options.homeDir);
    hubRoots = [paths.skillsDir, getBuiltinRootDir()];
  }

  // Tier 1: Manifest 精确回收
  let manifestRemoved: boolean | undefined;
  if (options.homeDir && options.projectName) {
    const manifestPath = getManifestPath(options.homeDir, 'project', options.projectName);
    const manifest = await loadManifest(manifestPath);
    if (manifest) {
      for (const block of manifest.managedBlocks) {
        if (block.startMarker === CODEX_MCP_START) {
          await cleanTomlManagedFile(block.filePath, fileReport, dryRun);
        } else {
          await cleanManagedFile(block.filePath, fileReport, dryRun);
        }
        dirsToPruneIfEmpty.add(path.dirname(block.filePath));
      }

      for (const pluginDir of manifest.pluginDirs) {
        if (
          path.basename(pluginDir).startsWith('agenthub-') &&
          isInsideDir(pluginDir, projectPath) &&
          (await fileExists(pluginDir))
        ) {
          if (dryRun || (await safeRemoveDir(pluginDir))) {
            addUnique(removedDirs, pluginDir);
          }
          dirsToPruneIfEmpty.add(path.dirname(pluginDir));
          dirsToPruneIfEmpty.add(path.dirname(path.dirname(pluginDir)));
        }
      }

      for (const filePath of manifest.managedFiles) {
        if (isInsideDir(filePath, projectPath) && (await fileExists(filePath))) {
          if (dryRun || (await safeUnlink(filePath))) {
            addUnique(removedFiles, filePath);
          }
          dirsToPruneIfEmpty.add(path.dirname(filePath));
        }
      }

      for (const skillLink of manifest.skillLinks) {
        const res = await removeManagedSkillTarget(skillLink, { hubRoots, dryRun });
        if (res.removed) {
          addUnique(removedDirs, skillLink);
          dirsToPruneIfEmpty.add(path.dirname(skillLink));
          dirsToPruneIfEmpty.add(path.dirname(path.dirname(skillLink)));
        }
      }

      for (const jsonRec of manifest.managedJsonKeys) {
        const res = await removeManagedJsonKeys(jsonRec.filePath, jsonRec.rootKey, jsonRec.keys, {
          preserveFileWhenEmpty: jsonRec.preserveFileWhenEmpty,
          projectPath,
          dryRun,
        });
        if (res.action === 'removed') {
          addUnique(removedFiles, jsonRec.filePath);
          dirsToPruneIfEmpty.add(path.dirname(jsonRec.filePath));
        } else if (res.action === 'updated') {
          addUnique(cleanedFiles, jsonRec.filePath);
        }
      }

      for (const setRec of manifest.managedJsonSets ?? []) {
        const res = await removeManagedJsonSetItems(
          setRec.filePath,
          setRec.jsonPath,
          setRec.items,
          {
            preserveFileWhenEmpty: setRec.preserveFileWhenEmpty,
            projectPath,
            dryRun,
          },
        );
        if (res.action === 'removed') {
          addUnique(removedFiles, setRec.filePath);
          dirsToPruneIfEmpty.add(path.dirname(setRec.filePath));
        } else if (res.action === 'updated') {
          addUnique(cleanedFiles, setRec.filePath);
        }
      }

      manifestRemoved = dryRun ? true : await safeUnlink(manifestPath);
    } else {
      manifestRemoved = false;
    }
  }

  // Tier 2: TargetRegistry + 特征校验兜底清理（不执行整目录 rm -rf）
  const registry = createTargetRegistry({
    customTargets,
    userHomeDir: options.userHomeDir ?? os.homedir(),
  });
  const descriptors = registry.resolveMany(targets);

  const managedBlockFiles = new Set<string>([path.join(projectPath, 'AGENTS.md')]);
  const ruleDirsToScan = new Set<string>();
  const skillDirsToScan = new Set<string>();
  const pluginRootsToScan = new Map<string, { dir: string; prefix: string }>();
  const tomlFiles = new Set<string>();
  const jsonMcpTargets = new Map<string, { filePath: string; rootKey: string }>();

  for (const desc of descriptors) {
    const { rules, skillsDir, agents, mcp } = desc.project;
    if (rules.thinShellFile) {
      const p = path.join(projectPath, rules.thinShellFile);
      managedBlockFiles.add(p);
      dirsToPruneIfEmpty.add(path.dirname(p));
    }
    if (rules.singleFile) {
      const p = path.join(projectPath, rules.singleFile);
      managedBlockFiles.add(p);
      dirsToPruneIfEmpty.add(path.dirname(p));
    }
    if (rules.scopedDir) {
      const d = path.join(projectPath, rules.scopedDir);
      ruleDirsToScan.add(d);
      dirsToPruneIfEmpty.add(d);
      dirsToPruneIfEmpty.add(path.dirname(d));
    }
    for (const legacyDir of rules.legacyRulesDirs ?? []) {
      const d = path.join(projectPath, legacyDir);
      ruleDirsToScan.add(d);
      dirsToPruneIfEmpty.add(d);
      dirsToPruneIfEmpty.add(path.dirname(d));
    }
    if (skillsDir) {
      const d = path.join(projectPath, skillsDir);
      skillDirsToScan.add(d);
      dirsToPruneIfEmpty.add(d);
      dirsToPruneIfEmpty.add(path.dirname(d));
    }
    if (agents?.dir) {
      const d = path.join(projectPath, agents.dir);
      dirsToPruneIfEmpty.add(d);
      dirsToPruneIfEmpty.add(path.dirname(d));
    }
    if (mcp) {
      if (mcp.strategy === 'workspace-plugin') {
        const pluginsDir = path.join(projectPath, mcp.pluginsDir);
        pluginRootsToScan.set(pathIdentityKey(pluginsDir), {
          dir: pluginsDir,
          prefix: mcp.pluginIdPrefix,
        });
        dirsToPruneIfEmpty.add(pluginsDir);
        dirsToPruneIfEmpty.add(path.dirname(pluginsDir));
      } else if (mcp.strategy === 'managed-block' || mcp.format === 'toml_mcp_servers') {
        const p = path.join(projectPath, mcp.sharedPath);
        tomlFiles.add(p);
        dirsToPruneIfEmpty.add(path.dirname(p));
      } else {
        const rels = [
          mcp.sharedPath,
          ...(mcp.localPath ? [mcp.localPath] : []),
          ...(mcp.legacyPaths ?? []),
        ];
        for (const rel of rels) {
          const p = path.join(projectPath, rel);
          jsonMcpTargets.set(`${pathIdentityKey(p)}::${mcp.rootKey}`, {
            filePath: p,
            rootKey: mcp.rootKey,
          });
          dirsToPruneIfEmpty.add(path.dirname(p));
        }
      }
    }
  }

  for (const ignoreRel of ['.claudeignore', '.cursorignore', '.aiignore']) {
    tomlFiles.add(path.join(projectPath, ignoreRel));
  }
  for (const filePath of managedBlockFiles) {
    await cleanManagedFile(filePath, fileReport, dryRun);
  }
  for (const tomlPath of tomlFiles) {
    await cleanTomlManagedFile(tomlPath, fileReport, dryRun);
  }

  // 逐文件校验 <!-- Source: 特征清理规则文件
  for (const ruleDir of ruleDirsToScan) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(ruleDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const filePath = path.join(ruleDir, entry.name);
      if (await hasSourceHeaderSignature(filePath)) {
        if (dryRun || (await safeUnlink(filePath))) {
          addUnique(removedFiles, filePath);
        }
      }
    }
  }

  // 逐项校验 agenthub-proj-* 插件目录
  for (const { dir: pluginsDir, prefix } of pluginRootsToScan.values()) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) {
        continue;
      }
      const pluginDir = path.join(pluginsDir, entry.name);
      if (await fileExists(path.join(pluginDir, 'plugin.json'))) {
        if (dryRun || (await safeRemoveDir(pluginDir))) {
          addUnique(removedDirs, pluginDir);
        }
      }
    }
  }

  // 逐项校验 Skill 链接/带 manifest 副本（绝不误删非托管目录如 custom-e2e-testing）
  for (const skillDir of skillDirsToScan) {
    let entries: string[];
    try {
      entries = await fs.readdir(skillDir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const entryPath = path.join(skillDir, name);
      const res = await removeManagedSkillTarget(entryPath, { hubRoots, dryRun });
      if (res.removed) {
        addUnique(removedDirs, entryPath);
      }
    }
  }

  // 清理项目 JSON MCP 中的已知托管 server 键
  if (mcpServerNames.length > 0) {
    for (const target of jsonMcpTargets.values()) {
      const res = await removeManagedJsonKeys(target.filePath, target.rootKey, mcpServerNames, {
        preserveFileWhenEmpty: false,
        projectPath,
        dryRun,
      });
      if (res.action === 'removed') {
        addUnique(removedFiles, target.filePath);
      } else if (res.action === 'updated') {
        addUnique(cleanedFiles, target.filePath);
      }
    }
  }

  // 仅当目录已完全变空时自底向上回收空目录
  if (!dryRun) {
    const sortedParents = Array.from(dirsToPruneIfEmpty).sort((a, b) => b.length - a.length);
    for (const parentDir of sortedParents) {
      if (
        isInsideDir(parentDir, projectPath) &&
        pathIdentityKey(parentDir) !== pathIdentityKey(projectPath)
      ) {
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
    ...(manifestRemoved !== undefined ? { manifestRemoved } : {}),
  };
}

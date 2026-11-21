import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeLf, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import { extractManagedBlock, sha256, upsertManagedBlock } from '../markers.js';
import { getHubPaths } from '../sot/home.js';
import { loadCustomTargets, loadMachineConfig, loadMcpRegistry } from '../sot/loader.js';
import { type ResolvedSkillRef, resolveProject } from '../sot/resolver.js';
import { upsertGitExclude } from './exclude.js';
import { projectMcpConfigs } from './mcp-matrix.js';
import { buildProjectFiles } from './projectors.js';
import { linkSkills, type SkillLinkResult } from './skill-linker.js';
import type { ProjectedFile } from './types.js';

export interface SyncOptions {
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly globalOnly?: boolean;
}

export interface SyncReport {
  readonly scope: 'project' | 'global';
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly dryRun: boolean;
  readonly writtenFiles: string[];
  readonly skippedFiles: string[];
  readonly skillResults: SkillLinkResult[];
  readonly excludeUpdated: boolean;
  readonly durationMs: number;
}

interface FileSnapshot {
  readonly filePath: string;
  readonly existed: boolean;
  readonly previousContent: string | undefined;
}

interface PreparedWrite {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly nextContent: string;
  readonly changed: boolean;
  readonly managedHash?: string;
}

async function loadFingerprints(fingerprintPath: string): Promise<Record<string, string>> {
  const raw = await readTextIfExists(fingerprintPath);
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // 指纹文件损坏时视为无历史记录
  }
  return {};
}

async function prepareWrite(
  file: ProjectedFile,
  fingerprints: Record<string, string>,
  force: boolean,
): Promise<PreparedWrite> {
  const existing = await readTextIfExists(file.filePath);

  if (file.strategy === 'managed-block') {
    const fpKey = file.relativePath ?? file.filePath;
    const expectedHash = fingerprints[fpKey];
    const existingBlock = existing !== undefined ? extractManagedBlock(existing) : undefined;
    const nextContent = upsertManagedBlock(existing ?? '', file.content, {
      force,
      ...(existingBlock?.found && expectedHash !== undefined ? { expectedHash } : {}),
    });
    const changed = existing === undefined || normalizeLf(nextContent) !== normalizeLf(existing);
    const trimmedBody = file.content.replace(/^\r?\n+/, '').replace(/\r?\n+$/, '');
    return {
      filePath: file.filePath,
      ...(file.relativePath ? { relativePath: file.relativePath } : {}),
      nextContent,
      changed,
      managedHash: sha256(trimmedBody),
    };
  }

  const changed = existing === undefined || normalizeLf(file.content) !== normalizeLf(existing);
  return {
    filePath: file.filePath,
    ...(file.relativePath ? { relativePath: file.relativePath } : {}),
    nextContent: file.content,
    changed,
  };
}

async function captureSnapshot(filePath: string): Promise<FileSnapshot> {
  const previousContent = await readTextIfExists(filePath);
  return {
    filePath,
    existed: previousContent !== undefined,
    previousContent,
  };
}

async function rollbackSnapshots(snapshots: FileSnapshot[]): Promise<void> {
  const { unlink } = await import('node:fs/promises');
  for (let i = snapshots.length - 1; i >= 0; i -= 1) {
    const snap = snapshots[i];
    if (!snap) {
      continue;
    }
    try {
      if (snap.existed && snap.previousContent !== undefined) {
        await writeTextAtomic(snap.filePath, snap.previousContent);
      } else if (!snap.existed) {
        await unlink(snap.filePath);
      }
    } catch {
      // 回滚阶段尽力恢复每个文件
    }
  }
}

function collectProjectSkillDirs(
  projectPath: string,
  targets: TargetId[],
  customTargets?: Record<string, CustomTargetDefinition>,
): string[] {
  const dirs = new Set<string>();
  const targetSet = new Set<TargetId>(targets);
  if (targetSet.has('claude')) {
    dirs.add(path.join(projectPath, '.claude', 'skills'));
  }
  if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
    dirs.add(path.join(projectPath, '.agents', 'skills'));
  }
  if (targetSet.has('qoder')) {
    dirs.add(path.join(projectPath, '.qoder', 'skills'));
  }
  if (customTargets) {
    for (const [name, def] of Object.entries(customTargets)) {
      if (targetSet.has(name) && def.skills_dir) {
        dirs.add(path.join(projectPath, def.skills_dir));
      }
    }
  }
  return [...dirs];
}

function collectGlobalSkillDirs(targets: TargetId[]): string[] {
  const home = os.homedir();
  const dirs: string[] = [];
  const targetSet = new Set<TargetId>(targets);
  if (targetSet.has('claude')) {
    dirs.push(path.join(home, '.claude', 'skills'));
  }
  if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
    dirs.push(path.join(home, '.agents', 'skills'));
  }
  if (targetSet.has('agy')) {
    dirs.push(path.join(home, '.gemini', 'config', 'skills'));
  }
  if (targetSet.has('qoder')) {
    dirs.push(path.join(home, '.qoder', 'skills'));
  }
  return dirs;
}

function collectExcludeEntries(
  files: ProjectedFile[],
  skills: ResolvedSkillRef[],
  targets: TargetId[],
  customTargets?: Record<string, CustomTargetDefinition>,
): string[] {
  const entries: string[] = [];
  for (const file of files) {
    if (file.relativePath) {
      entries.push(file.relativePath);
    }
  }
  const targetSet = new Set<TargetId>(targets);
  for (const skill of skills) {
    if (targetSet.has('claude')) {
      entries.push(`.claude/skills/${skill.name}`);
    }
    if (targetSet.has('codex') || targetSet.has('pi') || targetSet.has('agy')) {
      entries.push(`.agents/skills/${skill.name}`);
    }
    if (targetSet.has('qoder')) {
      entries.push(`.qoder/skills/${skill.name}`);
    }
    if (customTargets) {
      for (const [name, def] of Object.entries(customTargets)) {
        if (targetSet.has(name) && def.skills_dir) {
          const cleanDir = def.skills_dir.replaceAll('\\', '/').replace(/\/+$/, '');
          entries.push(`${cleanDir}/${skill.name}`);
        }
      }
    }
  }
  return entries;
}

async function applyTransactionalWrites(
  prepared: PreparedWrite[],
  fingerprints: Record<string, string>,
  fingerprintPath: string,
  extraSnapshotPaths: string[],
  onAfterWrites: () => Promise<void>,
): Promise<void> {
  const snapshots: FileSnapshot[] = [];
  const changedWrites = prepared.filter((w) => w.changed);

  for (const item of changedWrites) {
    snapshots.push(await captureSnapshot(item.filePath));
  }
  for (const extraPath of extraSnapshotPaths) {
    snapshots.push(await captureSnapshot(extraPath));
  }

  try {
    for (const item of changedWrites) {
      await writeTextAtomic(item.filePath, item.nextContent);
    }
    await onAfterWrites();

    const nextFingerprints: Record<string, string> = { ...fingerprints };
    for (const item of prepared) {
      if (item.managedHash !== undefined) {
        const fpKey = item.relativePath ?? item.filePath;
        nextFingerprints[fpKey] = item.managedHash;
      }
    }
    await writeTextAtomic(fingerprintPath, `${JSON.stringify(nextFingerprints, null, 2)}\n`);
  } catch (err) {
    await rollbackSnapshots(snapshots);
    throw err;
  }
}

async function executeSyncProject(
  homeDir: string,
  projectName: string,
  opts: SyncOptions,
): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const globalOnly = opts.globalOnly ?? false;
  const paths = getHubPaths(homeDir);
  const customTargetsRegistry = await loadCustomTargets(homeDir);

  const resolved = await resolveProject(homeDir, projectName);
  const projectFiles = globalOnly ? [] : buildProjectFiles(resolved, customTargetsRegistry.targets);
  const mcpFiles = await projectMcpConfigs(
    resolved.mcpServers,
    resolved.projectPath,
    resolved.targets,
    { dryRun: true, globalOnly, customTargets: customTargetsRegistry.targets },
  );
  const allProjected = [...projectFiles, ...mcpFiles];

  const fingerprintPath = path.join(paths.stateDir, 'fingerprints', `${projectName}.json`);
  const fingerprints = await loadFingerprints(fingerprintPath);
  const prepared: PreparedWrite[] = [];
  for (const file of allProjected) {
    prepared.push(await prepareWrite(file, fingerprints, force));
  }

  const writtenFiles = prepared.filter((w) => w.changed).map((w) => w.filePath);
  const skippedFiles = prepared.filter((w) => !w.changed).map((w) => w.filePath);
  const skillDirs = globalOnly
    ? []
    : collectProjectSkillDirs(
        resolved.projectPath,
        resolved.targets,
        customTargetsRegistry.targets,
      );
  const excludeEntries =
    !globalOnly && resolved.gitExclude
      ? collectExcludeEntries(
          allProjected,
          resolved.skills,
          resolved.targets,
          customTargetsRegistry.targets,
        )
      : [];

  if (dryRun) {
    const excludePreview =
      !globalOnly && resolved.gitExclude
        ? await upsertGitExclude(resolved.projectPath, excludeEntries, { dryRun: true })
        : { updated: false, filePath: '' };
    const skillResults = globalOnly
      ? []
      : await linkSkills(resolved.skills, skillDirs, resolved.skillLinkMode, { dryRun: true });
    return {
      scope: 'project',
      projectName: resolved.projectName,
      projectPath: resolved.projectPath,
      dryRun: true,
      writtenFiles,
      skippedFiles,
      skillResults,
      excludeUpdated: excludePreview.updated,
      durationMs: Date.now() - startedAt,
    };
  }

  let excludeUpdated = false;
  let skillResults: SkillLinkResult[] = [];
  const excludePath = path.join(resolved.projectPath, '.git', 'info', 'exclude');
  const extraSnapshots = !globalOnly && resolved.gitExclude ? [excludePath] : [];

  await applyTransactionalWrites(
    prepared,
    fingerprints,
    fingerprintPath,
    extraSnapshots,
    async () => {
      if (!globalOnly && resolved.gitExclude) {
        const res = await upsertGitExclude(resolved.projectPath, excludeEntries, { dryRun: false });
        excludeUpdated = res.updated;
      }
      if (!globalOnly) {
        skillResults = await linkSkills(resolved.skills, skillDirs, resolved.skillLinkMode, {
          dryRun: false,
        });
      }
    },
  );

  return {
    scope: 'project',
    projectName: resolved.projectName,
    projectPath: resolved.projectPath,
    dryRun: false,
    writtenFiles,
    skippedFiles,
    skillResults,
    excludeUpdated,
    durationMs: Date.now() - startedAt,
  };
}

/** 事务化同步单个纳管项目（带目录锁、指纹冲突校验与异常回滚）。 */
export async function syncProject(
  homeDir: string,
  projectName: string,
  opts: SyncOptions = {},
): Promise<SyncReport> {
  const paths = getHubPaths(homeDir);
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, () => executeSyncProject(homeDir, projectName, opts));
}

/** 事务化同步 machine.local.yaml 中全部纳管项目。 */
export async function syncAllProjects(
  homeDir: string,
  opts: SyncOptions = {},
): Promise<SyncReport[]> {
  const paths = getHubPaths(homeDir);
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, async () => {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const reports: SyncReport[] = [];
    for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      reports.push(await executeSyncProject(homeDir, projectName, opts));
    }
    return reports;
  });
}

async function listPersonalSkills(personalDir: string): Promise<ResolvedSkillRef[]> {
  const skillsDir = path.join(personalDir, 'skills');
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    const refs: ResolvedSkillRef[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullDir = path.join(skillsDir, entry.name);
      const st = await stat(fullDir);
      if (st.isDirectory()) {
        refs.push({ name: entry.name, sourceHub: 'personal', sourceDir: fullDir });
      }
    }
    return refs;
  } catch {
    return [];
  }
}

/** 同步个人全局 MCP 与通用 Skills 到本机全局客户端目录。 */
export async function syncGlobal(homeDir: string, opts: SyncOptions = {}): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const paths = getHubPaths(homeDir);
  const lockDir = path.join(paths.stateDir, 'sync.lock');

  return withDirLock(lockDir, async () => {
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const globalTargets = Array.isArray(machine.targets) ? machine.targets : machine.targets.global;

    const globalMcp = await loadMcpRegistry(path.join(paths.personalDir, 'global', 'mcp.yaml'));
    const mcpFiles = await projectMcpConfigs(globalMcp.servers, homeDir, globalTargets, {
      dryRun: true,
      globalOnly: true,
    });

    const fingerprintPath = path.join(paths.stateDir, 'fingerprints', '__global__.json');
    const fingerprints = await loadFingerprints(fingerprintPath);
    const prepared: PreparedWrite[] = [];
    for (const file of mcpFiles) {
      prepared.push(await prepareWrite(file, fingerprints, force));
    }

    const skills = await listPersonalSkills(paths.personalDir);
    const skillDirs = collectGlobalSkillDirs(globalTargets);

    if (dryRun) {
      const skillResults = await linkSkills(skills, skillDirs, machine.skill_link_mode, {
        dryRun: true,
      });
      return {
        scope: 'global',
        dryRun: true,
        writtenFiles: prepared.filter((w) => w.changed).map((w) => w.filePath),
        skippedFiles: prepared.filter((w) => !w.changed).map((w) => w.filePath),
        skillResults,
        excludeUpdated: false,
        durationMs: Date.now() - startedAt,
      };
    }

    let skillResults: SkillLinkResult[] = [];
    await applyTransactionalWrites(prepared, fingerprints, fingerprintPath, [], async () => {
      skillResults = await linkSkills(skills, skillDirs, machine.skill_link_mode, {
        dryRun: false,
      });
    });

    return {
      scope: 'global',
      dryRun: false,
      writtenFiles: prepared.filter((w) => w.changed).map((w) => w.filePath),
      skippedFiles: prepared.filter((w) => !w.changed).map((w) => w.filePath),
      skillResults,
      excludeUpdated: false,
      durationMs: Date.now() - startedAt,
    };
  });
}

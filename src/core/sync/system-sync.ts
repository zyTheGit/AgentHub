import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { withDirLock } from '../../infra/lock.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { getHubPaths } from '../sot/home.js';
import { assertPathInsideHubDir, loadCustomTargets } from '../sot/loader.js';
import { type ResolvedSystemConfig, resolveSystem } from '../sot/resolver.js';
import {
  buildManifestFromProjection,
  diffManifest,
  getManifestPath,
  loadManifest,
  saveManifest,
} from './manifest.js';
import { planSystemMcpProjections } from './mcp-matrix.js';
import {
  buildAgyGlobalPluginManifest,
  buildSystemRulesMarkdownBody,
  hasSubagentFrontmatter,
} from './projectors.js';
import { linkSkills, type SkillLinkResult } from './skill-linker.js';
import {
  applyManifestDiffCleanup,
  type CleanupSnapshot,
  rollbackCleanupSnapshots,
} from './stale-cleaner.js';
import {
  evaluateRuleBudgets,
  loadFingerprints,
  type PreparedWrite,
  partitionFoldedStaleJsonKeys,
  prepareProjectedWrite,
  splitManifestDiffForFoldedJson,
} from './sync-helpers.js';
import { createTargetRegistry, type TargetRegistry } from './target-registry.js';
import type { ProjectedFile, SyncNotice, SyncOptions, SyncReport } from './types.js';

export {
  evaluateRuleBudgets,
  loadFingerprints,
  type PreparedWrite,
  partitionFoldedStaleJsonKeys,
  prepareProjectedWrite,
  splitManifestDiffForFoldedJson,
} from './sync-helpers.js';

async function assertSystemPersonalIsolation(
  system: ResolvedSystemConfig,
  personalDir: string,
): Promise<void> {
  if (system.hub !== 'personal' && system.hub !== 'system') {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `系统级隔离违规：system scope 仅允许 personal 或 system 域（当前 ${String(system.hub)}）`,
      EXIT_CODES.ERROR,
    );
  }
  const allowedDir = system.hub === 'system' ? system.globalDir : personalDir;
  await assertPathInsideHubDir(system.globalDir, allowedDir, '系统级 global 目录');
  for (const seg of system.ruleSegments) {
    if (seg.sourcePath) {
      await assertPathInsideHubDir(seg.sourcePath, allowedDir, `系统级规则 "${seg.name}"`);
    }
  }
  for (const skill of system.skills) {
    if (skill.sourceHub !== 'personal' && skill.sourceHub !== 'system') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `系统级隔离违规：Skill "${skill.name}" 非 personal 或 system 域资产 (${skill.sourceHub})`,
        EXIT_CODES.ERROR,
      );
    }
    const skillDir = skill.sourceHub === 'system' ? system.globalDir : personalDir;
    await assertPathInsideHubDir(skill.sourceDir, skillDir, `系统级 Skill "${skill.name}"`);
  }
  for (const agent of system.agents) {
    if (agent.sourceHub !== 'personal' && agent.sourceHub !== 'system') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `系统级隔离违规：Agent "${agent.name}" 非 personal 或 system 域资产 (${agent.sourceHub})`,
        EXIT_CODES.ERROR,
      );
    }
    const agentDir = agent.sourceHub === 'system' ? system.globalDir : personalDir;
    await assertPathInsideHubDir(agent.sourcePath, agentDir, `系统级 Agent "${agent.name}"`);
  }
}

function buildSystemRuleAndAgentFiles(
  system: ResolvedSystemConfig,
  registry: TargetRegistry,
  notices: SyncNotice[],
): { files: ProjectedFile[]; alwaysOnBody: string; skillDirs: string[] } {
  const descriptors = registry.resolveMany(system.targets);
  const alwaysOnBody = system.ruleSegments.length > 0 ? buildSystemRulesMarkdownBody(system) : '';
  const files: ProjectedFile[] = [];
  const seenFiles = new Set<string>();
  const skillDirs: string[] = [];
  const seenSkillDirs = new Set<string>();

  const pushUnique = (file: ProjectedFile): void => {
    const key = pathIdentityKey(file.filePath);
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      files.push(file);
    }
  };

  for (const desc of descriptors) {
    const { rules, skillsDir, agentsDir } = desc.system;

    if (rules && system.ruleSegments.length > 0) {
      if (rules.strategy === 'plugin') {
        pushUnique({
          filePath: rules.manifestFilePath,
          strategy: 'overwrite',
          content: buildAgyGlobalPluginManifest(rules.pluginId),
          target: desc.id,
          kind: 'plugin-manifest',
          pluginDir: rules.pluginDir,
        });
        pushUnique({
          filePath: rules.filePath,
          strategy: 'overwrite',
          content: `${alwaysOnBody}\n`,
          target: desc.id,
          kind: 'rule',
          pluginDir: rules.pluginDir,
        });
      } else {
        pushUnique({
          filePath: rules.filePath,
          strategy: 'managed-block',
          content: alwaysOnBody,
          target: desc.id,
          kind: 'rule',
        });
      }
    }

    if (skillsDir) {
      const dirKey = pathIdentityKey(skillsDir);
      if (!seenSkillDirs.has(dirKey)) {
        seenSkillDirs.add(dirKey);
        skillDirs.push(skillsDir);
      }
    }

    // 系统级 Agents：空集不建目录
    if (agentsDir && system.agents.length > 0) {
      const pluginDir = rules?.strategy === 'plugin' ? rules.pluginDir : undefined;
      const conditional = desc.project.agents?.mode === 'conditional-subagent';
      const reservedSet = new Set(
        (desc.project.agents?.reservedNames ?? []).map((n) => n.toLowerCase()),
      );
      for (const agent of system.agents) {
        const baseName = agent.name.replace(/\.md$/i, '');
        if (reservedSet.has(baseName.toLowerCase())) {
          notices.push({
            level: 'warn',
            code: 'AGENT_RESERVED_NAME',
            message: `跳过系统级 ${desc.id} Agent "${agent.name}"：与内置保留名称冲突`,
            filePath: agent.sourcePath,
          });
          continue;
        }
        if (conditional && !hasSubagentFrontmatter(agent.content)) {
          notices.push({
            level: 'info',
            code: 'AGY_AGENT_SKIPPED',
            message: `跳过系统级 ${desc.id} Agent "${agent.name}"：frontmatter 未声明 subagent:`,
            filePath: agent.sourcePath,
          });
          continue;
        }
        const fileName = agent.name.endsWith('.md') ? agent.name : `${agent.name}.md`;
        pushUnique({
          filePath: path.join(agentsDir, fileName),
          strategy: 'overwrite',
          content: `${agent.content}\n`,
          target: desc.id,
          kind: 'agent',
          ...(pluginDir ? { pluginDir } : {}),
        });
      }
    }
  }

  return { files, alwaysOnBody, skillDirs };
}

/** 无锁内部实现，供 syncSystem 与 syncSystemAndAllProjects 复用。 */
export async function executeSyncSystem(
  homeDir: string,
  opts: SyncOptions = {},
): Promise<SyncReport> {
  const startedAt = Date.now();
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  const userHome = opts.userHomeDir ?? os.homedir();
  const paths = getHubPaths(homeDir);

  const system = await resolveSystem(homeDir);
  await assertSystemPersonalIsolation(system, paths.personalDir);

  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir: userHome,
  });

  const notices: SyncNotice[] = [];
  const {
    files: ruleAndAgentFiles,
    alwaysOnBody,
    skillDirs,
  } = buildSystemRuleAndAgentFiles(system, registry, notices);

  const manifestPath = getManifestPath(homeDir, 'global');
  const prevManifest = await loadManifest(manifestPath);

  const enabledMcpNames = new Set(
    Object.entries(system.mcpServers)
      .filter(([, cfg]) => cfg.enabled !== false)
      .map(([name]) => name),
  );
  const activeJsonTargets = new Map<string, ReadonlySet<string>>();
  if (enabledMcpNames.size > 0) {
    for (const desc of registry.resolveMany(system.targets)) {
      if (desc.system.mcp && desc.system.mcp.strategy === 'json-merge-managed') {
        const composite = `${pathIdentityKey(desc.system.mcp.filePath)}::${desc.system.mcp.rootKey}`;
        activeJsonTargets.set(composite, enabledMcpNames);
      }
    }
  }

  const { staleKeysByFile, foldedKeyComposites } = partitionFoldedStaleJsonKeys(
    prevManifest,
    activeJsonTargets,
  );

  const mcpPlan = await planSystemMcpProjections(system.mcpServers, system.targets, registry, {
    staleKeysByFile,
  });
  notices.push(...mcpPlan.notices);

  const allProjected: ProjectedFile[] = [];
  const seenAll = new Set<string>();
  for (const file of [...ruleAndAgentFiles, ...mcpPlan.files]) {
    const key = pathIdentityKey(file.filePath);
    if (!seenAll.has(key)) {
      seenAll.add(key);
      allProjected.push(file);
    }
  }

  const fingerprintPath = path.join(paths.stateDir, 'fingerprints', '__global__.json');
  const fingerprints = await loadFingerprints(fingerprintPath);
  const prepared: PreparedWrite[] = [];
  const blockHashes = new Map<string, string>();
  for (const file of allProjected) {
    const item = await prepareProjectedWrite(file, fingerprints, force);
    prepared.push(item);
    if (item.managedHash !== undefined) {
      blockHashes.set(pathIdentityKey(file.filePath), item.managedHash);
    }
  }

  const budget = evaluateRuleBudgets(prepared, {
    systemAlwaysOnBody: alwaysOnBody,
    force,
    notices,
  });

  const plannedSkillLinks: string[] = [];
  for (const dir of skillDirs) {
    for (const skill of system.skills) {
      plannedSkillLinks.push(path.join(dir, skill.name));
    }
  }

  const nextManifest = buildManifestFromProjection({
    scope: 'global',
    projectedFiles: allProjected,
    blockHashes,
    skillLinks: plannedSkillLinks,
  });
  const rawDiff = diffManifest(prevManifest, nextManifest);
  const { remainingDiff, foldedJsonKeys } = splitManifestDiffForFoldedJson(
    rawDiff,
    foldedKeyComposites,
  );

  const writtenFiles = prepared.filter((w) => w.changed).map((w) => w.filePath);
  const skippedFiles = prepared.filter((w) => !w.changed).map((w) => w.filePath);
  const hubRoots = [paths.personalDir, paths.companyDir];

  if (dryRun) {
    const removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
      hubRoots,
      dryRun: true,
      foldedJsonKeys,
    });
    const skillResults = await linkSkills(system.skills, skillDirs, system.skillLinkMode, {
      dryRun: true,
    });
    return {
      scope: 'global',
      dryRun: true,
      writtenFiles,
      skippedFiles,
      skillResults,
      excludeUpdated: false,
      durationMs: Date.now() - startedAt,
      removedStaleItems,
      notices,
      budget,
    };
  }

  const snapshots: CleanupSnapshot[] = [];
  const changedWrites = prepared.filter((w) => w.changed);
  let removedStaleItems = [];
  let skillResults: SkillLinkResult[] = [];

  try {
    removedStaleItems = await applyManifestDiffCleanup(remainingDiff, {
      hubRoots,
      dryRun: false,
      snapshots,
      foldedJsonKeys,
    });

    for (const item of changedWrites) {
      const prev = await readTextIfExists(item.filePath);
      snapshots.push({
        kind: 'file',
        filePath: item.filePath,
        existed: prev !== undefined,
        previousContent: prev,
      });
    }
    for (const item of changedWrites) {
      await writeTextAtomic(item.filePath, item.nextContent);
    }
    skillResults = await linkSkills(system.skills, skillDirs, system.skillLinkMode, {
      dryRun: false,
    });

    const nextFingerprints: Record<string, string> = {};
    for (const item of prepared) {
      if (item.managedHash !== undefined) {
        nextFingerprints[item.relativePath ?? item.filePath] = item.managedHash;
      }
    }
    await writeTextAtomic(fingerprintPath, `${JSON.stringify(nextFingerprints, null, 2)}\n`);
    await saveManifest(manifestPath, nextManifest);
  } catch (err) {
    await rollbackCleanupSnapshots(snapshots);
    throw err;
  }

  return {
    scope: 'global',
    dryRun: false,
    writtenFiles,
    skippedFiles,
    skillResults,
    excludeUpdated: false,
    durationMs: Date.now() - startedAt,
    removedStaleItems,
    notices,
    budget,
  };
}

/** 同步系统级（Layer 0 / User Scope）Rules + Skills + Agents + System MCP。 */
export async function syncSystem(homeDir: string, opts: SyncOptions = {}): Promise<SyncReport> {
  if (opts.dryRun) {
    return executeSyncSystem(homeDir, opts);
  }
  const paths = getHubPaths(homeDir);
  const lockDir = path.join(paths.stateDir, 'sync.lock');
  return withDirLock(lockDir, () => executeSyncSystem(homeDir, opts));
}

/** `syncSystem` 向后兼容别名。 */
export async function syncGlobal(homeDir: string, opts: SyncOptions = {}): Promise<SyncReport> {
  return syncSystem(homeDir, opts);
}

/** 检测用户主目录的系统级投影是否缺失或已漂移（供单项目 `ahub sync <project>` 提示）。 */
export async function detectSystemDrift(
  homeDir: string,
  opts: { readonly userHomeDir?: string } = {},
): Promise<boolean> {
  try {
    const report = await executeSyncSystem(homeDir, {
      dryRun: true,
      force: true,
      userHomeDir: opts.userHomeDir,
    });
    if (report.writtenFiles.length > 0) {
      return true;
    }
    if ((report.removedStaleItems?.length ?? 0) > 0) {
      return true;
    }
    return report.skillResults.some((r) => r.mode !== 'skipped' && r.action !== 'unchanged');
  } catch {
    return false;
  }
}

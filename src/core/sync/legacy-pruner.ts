import { type Dirent, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey } from '../../infra/fsutil.js';
import { getHubPaths, type HubPaths } from '../sot/home.js';
import { loadCustomTargets, loadMachineConfig, loadMcpRegistry } from '../sot/loader.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import { removeDirIfEmpty, safeUnlink } from './clean-helpers.js';
import { planProjectMcpProjections, removeManagedJsonKeys } from './mcp-matrix.js';
import { planProjectProjections } from './projectors.js';
import { removeManagedSkillTarget } from './skill-linker.js';
import { hasSourceHeaderSignature, pruneEmptyParentsUpTo } from './stale-cleaner.js';
import { createTargetRegistry, resolveProjectMcpRelPath } from './target-registry.js';

export interface PruneLegacyOptions {
  readonly dryRun?: boolean;
  readonly userHomeDir?: string;
}

export interface PruneLegacyItem {
  readonly kind: 'rule-file' | 'skill-link' | 'mcp-keys' | 'mcp-file';
  readonly path: string;
  readonly keys?: readonly string[];
  readonly reason: string;
}

export interface PruneLegacyReport {
  readonly scope: 'project' | 'global';
  readonly projectName?: string;
  readonly projectPath?: string;
  readonly dryRun: boolean;
  readonly items: PruneLegacyItem[];
  readonly removedDirs: string[];
}

async function collectKnownHubMcpNames(paths: HubPaths): Promise<Set<string>> {
  const names = new Set<string>();
  const candidates: string[] = [path.join(paths.personalDir, 'global', 'mcp.yaml')];
  for (const hubDir of [paths.personalDir, paths.companyDir]) {
    const mcpDir = path.join(hubDir, 'mcp');
    try {
      const entries = await fs.readdir(mcpDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))) {
          candidates.push(path.join(mcpDir, entry.name));
        }
      }
    } catch {
      // 目录不存在时跳过
    }
  }
  for (const filePath of candidates) {
    try {
      const reg = await loadMcpRegistry(filePath);
      for (const serverName of Object.keys(reg.servers)) {
        names.add(serverName);
      }
    } catch {
      // 忽略无法读取的配置
    }
  }
  return names;
}

async function collectCompanyMcpNames(paths: HubPaths): Promise<Set<string>> {
  const names = new Set<string>();
  const mcpDir = path.join(paths.companyDir, 'mcp');
  try {
    const entries = await fs.readdir(mcpDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml'))) {
        const reg = await loadMcpRegistry(path.join(mcpDir, entry.name));
        for (const serverName of Object.keys(reg.servers)) {
          names.add(serverName);
        }
      }
    }
  } catch {
    // company hub 缺失时跳过
  }
  return names;
}

/**
 * 扫描并安全清理无 Manifest 时期遗留的单项目历史托管残留（供 `ahub sync --prune-legacy` 调用）：
 * - 旧 `.agents/rules/`、`.qoder/rules/`、`.claude/rules/` 须首行匹配 `<!-- Source: ` 才删；
 * - 旧 Skill 须确认 Junction 指向 Hub 或含 `.agenthub-skill-manifest.json` 才删；
 * - 旧 `.qoder/mcp.json` / `.mcp.json` 仅清理已知托管/越权键，空且未跟踪时才删整文件。
 */
export async function pruneLegacyProject(
  homeDir: string,
  projectName: string,
  opts: PruneLegacyOptions = {},
): Promise<PruneLegacyReport> {
  const dryRun = opts.dryRun ?? false;
  const paths = getHubPaths(homeDir);
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir: opts.userHomeDir ?? os.homedir(),
  });
  const resolved = await resolveProject(homeDir, projectName);
  const activeDescriptors = registry.resolveMany(resolved.targets);
  const allDescriptors = registry.listAll();
  const activeTargetIds = new Set<string>(resolved.targets);
  const hubRoots = [paths.personalDir, paths.companyDir];

  const items: PruneLegacyItem[] = [];
  const removedDirs: string[] = [];

  const rulePlan = planProjectProjections(resolved, registry);
  const mcpPlan = await planProjectMcpProjections(
    resolved.mcpServers,
    resolved.projectPath,
    resolved.targets,
    registry,
    { hub: resolved.hub, projectName: resolved.projectName, gitExclude: resolved.gitExclude },
  );

  const expectedRuleKeys = new Set(
    rulePlan.files.filter((f) => f.kind === 'rule').map((f) => pathIdentityKey(f.filePath)),
  );
  const expectedSkillKeys = new Set<string>();
  const skillDirsToScan = new Set<string>();
  const legacyRuleDirsToScan = new Set<string>();

  // 仅按当前已启用 targets 收集预期保留的 Skills
  for (const desc of activeDescriptors) {
    if (desc.project.skillsDir) {
      const absSkillsDir = path.join(resolved.projectPath, desc.project.skillsDir);
      for (const skill of resolved.skills) {
        expectedSkillKeys.add(pathIdentityKey(path.join(absSkillsDir, skill.name)));
      }
    }
  }

  // 待扫描的遗留规则目录与 Skill 目录覆盖全部已注册客户端（含历史曾启用、现已停用的 claude/pi/trae 等）
  for (const desc of allDescriptors) {
    if (desc.project.skillsDir) {
      skillDirsToScan.add(path.join(resolved.projectPath, desc.project.skillsDir));
    }
    for (const relDir of desc.project.rules.legacyRulesDirs ?? []) {
      legacyRuleDirsToScan.add(path.join(resolved.projectPath, relDir));
    }
    if (desc.project.rules.scopedDir) {
      legacyRuleDirsToScan.add(path.join(resolved.projectPath, desc.project.rules.scopedDir));
    }
  }

  // 1. 清理历史重复规则文件（严格匹配首行 <!-- Source: ）
  for (const ruleDir of legacyRuleDirsToScan) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(ruleDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) {
        continue;
      }
      const filePath = path.join(ruleDir, entry.name);
      if (expectedRuleKeys.has(pathIdentityKey(filePath))) {
        continue;
      }
      if (!(await hasSourceHeaderSignature(filePath))) {
        continue;
      }
      if (!dryRun) {
        await safeUnlink(filePath);
      }
      items.push({
        kind: 'rule-file',
        path: filePath,
        reason: '首行匹配 "<!-- Source: " 的历史重复常驻规则文件',
      });
    }
    if (!dryRun) {
      await pruneEmptyParentsUpTo(ruleDir, resolved.projectPath, removedDirs);
    }
  }

  // 2. 清理历史重复/下线 Skill（仅删指向 Hub 的 Junction 或含 .agenthub-skill-manifest.json 的副本）
  const scannedSkillDirs = new Set<string>();
  for (const skillDir of skillDirsToScan) {
    const dirKey = pathIdentityKey(skillDir);
    if (scannedSkillDirs.has(dirKey)) {
      continue;
    }
    scannedSkillDirs.add(dirKey);

    let entries: string[];
    try {
      entries = (await fs.readdir(skillDir)).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const entryName of entries) {
      const entryPath = path.join(skillDir, entryName);
      if (expectedSkillKeys.has(pathIdentityKey(entryPath))) {
        continue;
      }
      const res = await removeManagedSkillTarget(entryPath, { hubRoots, dryRun });
      if (res.removed) {
        items.push({
          kind: 'skill-link',
          path: entryPath,
          reason: `${res.inspection.reason ?? 'Hub 托管 Skill'}（已上提系统级或不再绑定）`,
        });
      }
    }
    if (!dryRun) {
      await pruneEmptyParentsUpTo(skillDir, resolved.projectPath, removedDirs);
    }
  }

  // 3. 清理旧 .qoder/mcp.json 与项目内错放/越权 MCP 键
  const knownHubMcpNames = await collectKnownHubMcpNames(paths);
  const expectedMcpKeysByFile = new Map<string, Set<string>>();
  for (const f of mcpPlan.files) {
    if (f.managedJson) {
      const composite = `${pathIdentityKey(f.filePath)}::${f.managedJson.rootKey}`;
      expectedMcpKeysByFile.set(composite, new Set(f.managedJson.keys));
    }
  }

  const mcpFilesToInspect = new Map<
    string,
    { filePath: string; rootKey: string; isLegacy: boolean }
  >();
  for (const desc of allDescriptors) {
    const mcp = desc.project.mcp;
    if (!mcp || mcp.strategy !== 'json-merge-managed') {
      continue;
    }
    const isActiveTarget = activeTargetIds.has(desc.id);
    const activeRel = resolveProjectMcpRelPath(mcp, resolved.gitExclude);
    const candidates: Array<{ rel: string; isLegacy: boolean }> = [
      { rel: activeRel, isLegacy: !isActiveTarget },
      { rel: mcp.sharedPath, isLegacy: !isActiveTarget || activeRel !== mcp.sharedPath },
      ...(mcp.localPath
        ? [{ rel: mcp.localPath, isLegacy: !isActiveTarget || activeRel !== mcp.localPath }]
        : []),
      ...(mcp.legacyPaths ?? []).map((rel) => ({ rel, isLegacy: true })),
    ];
    for (const cand of candidates) {
      const absPath = path.join(resolved.projectPath, cand.rel);
      const composite = `${pathIdentityKey(absPath)}::${mcp.rootKey}`;
      const existing = mcpFilesToInspect.get(composite);
      if (!existing) {
        mcpFilesToInspect.set(composite, {
          filePath: absPath,
          rootKey: mcp.rootKey,
          isLegacy: cand.isLegacy,
        });
      } else if (!cand.isLegacy && existing.isLegacy) {
        mcpFilesToInspect.set(composite, { ...existing, isLegacy: false });
      }
    }
  }

  for (const [composite, target] of mcpFilesToInspect.entries()) {
    const expectedKeys = expectedMcpKeysByFile.get(composite) ?? new Set<string>();
    const staleKeys = Array.from(knownHubMcpNames).filter((k) => !expectedKeys.has(k));
    if (staleKeys.length === 0) {
      continue;
    }
    const res = await removeManagedJsonKeys(target.filePath, target.rootKey, staleKeys, {
      preserveFileWhenEmpty: false,
      projectPath: resolved.projectPath,
      dryRun,
    });
    if (res.action !== 'none') {
      if (!dryRun && res.action === 'removed') {
        await pruneEmptyParentsUpTo(
          path.dirname(target.filePath),
          resolved.projectPath,
          removedDirs,
        );
      }
      items.push({
        kind: res.action === 'removed' ? 'mcp-file' : 'mcp-keys',
        path: target.filePath,
        keys: res.removedKeys,
        reason: target.isLegacy
          ? '清理遗留 MCP 路径中的已知托管键'
          : '清理越权或已下线的已知 Hub MCP 键',
      });
    }
  }

  return {
    scope: 'project',
    projectName: resolved.projectName,
    projectPath: resolved.projectPath,
    dryRun,
    items,
    removedDirs,
  };
}

/** 清理用户主目录历史遗留（AGY `~/.agents/skills/` 冗余双链、越权流入全局的 company MCP 键等）。 */
export async function pruneLegacyGlobal(
  homeDir: string,
  opts: PruneLegacyOptions = {},
): Promise<PruneLegacyReport> {
  const dryRun = opts.dryRun ?? false;
  const userHome = opts.userHomeDir ?? os.homedir();
  const paths = getHubPaths(homeDir);
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir: userHome,
  });
  const system = await resolveSystem(homeDir);
  const activeDescriptors = registry.resolveMany(system.targets);
  const allDescriptors = registry.listAll();
  const hubRoots = [paths.personalDir, paths.companyDir];

  const items: PruneLegacyItem[] = [];
  const removedDirs: string[] = [];

  const companyMcpNames = await collectCompanyMcpNames(paths);
  const systemMcpSet = new Set(Object.keys(system.mcpServers));
  const leakedKeys = Array.from(companyMcpNames).filter((k) => !systemMcpSet.has(k));
  if (leakedKeys.length > 0) {
    const checkedFiles = new Set<string>();
    for (const desc of allDescriptors) {
      const mcp = desc.system.mcp;
      if (!mcp || mcp.strategy !== 'json-merge-managed') {
        continue;
      }
      const key = pathIdentityKey(mcp.filePath);
      if (checkedFiles.has(key)) {
        continue;
      }
      checkedFiles.add(key);
      const res = await removeManagedJsonKeys(mcp.filePath, mcp.rootKey, leakedKeys, {
        preserveFileWhenEmpty: true,
        dryRun,
      });
      if (res.action !== 'none') {
        items.push({
          kind: 'mcp-keys',
          path: mcp.filePath,
          keys: res.removedKeys,
          reason: '清除历史越权泄漏至全局的 company 域 MCP 键（保留宿主文件）',
        });
      }
    }
  }

  const expectedSkillPaths = new Set<string>();
  for (const desc of activeDescriptors) {
    if (desc.system.skillsDir) {
      for (const skill of system.skills) {
        expectedSkillPaths.add(pathIdentityKey(path.join(desc.system.skillsDir, skill.name)));
      }
    }
  }

  const candidateSkillDirs = new Set<string>([path.join(userHome, '.agents', 'skills')]);
  for (const desc of allDescriptors) {
    if (desc.system.skillsDir) {
      candidateSkillDirs.add(desc.system.skillsDir);
    }
  }
  const visitedDirs = new Set<string>();
  for (const dir of candidateSkillDirs) {
    const dirKey = pathIdentityKey(dir);
    if (visitedDirs.has(dirKey)) {
      continue;
    }
    visitedDirs.add(dirKey);

    let entries: string[];
    try {
      entries = (await fs.readdir(dir)).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const name of entries) {
      const entryPath = path.join(dir, name);
      if (expectedSkillPaths.has(pathIdentityKey(entryPath))) {
        continue;
      }
      const res = await removeManagedSkillTarget(entryPath, { hubRoots, dryRun });
      if (res.removed) {
        items.push({
          kind: 'skill-link',
          path: entryPath,
          reason: `${res.inspection.reason ?? 'Hub 托管 Skill'}（系统级已取消或冗余目录）`,
        });
      }
    }
    if (!dryRun) {
      await removeDirIfEmpty(dir);
    }
  }

  return {
    scope: 'global',
    dryRun,
    items,
    removedDirs,
  };
}

/** 批量对所有已纳管项目执行 `--prune-legacy`。 */
export async function pruneLegacyAllProjects(
  homeDir: string,
  opts: PruneLegacyOptions = {},
): Promise<PruneLegacyReport[]> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const reports: PruneLegacyReport[] = [];
  for (const projectName of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
    reports.push(await pruneLegacyProject(homeDir, projectName, opts));
  }
  return reports;
}

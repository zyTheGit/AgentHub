import { lstat, readdir, readlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { MachineConfig, ProjectBinding } from '../../schema/index.js';
import { extractManagedBlock, sha256 } from '../markers.js';
import { getBuiltinRootDir, type HubPaths, normalizeHubPath } from '../sot/home.js';
import { loadCustomTargets } from '../sot/loader.js';
import {
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  type ResolvedSystemConfig,
  resolveProject,
  resolveSystem,
} from '../sot/resolver.js';
import { filterSkillsForTargets } from '../sot/rule-segment.js';
import {
  buildAgyGlobalPluginManifest,
  buildSystemRulesMarkdownBody,
  createTargetRegistry,
  type TargetDescriptor,
} from '../sync/index.js';
import type { DoctorIssue } from './checks.js';
import { getSkillEntryOrigin, isDir, isInsideDir, readJsonObj } from './checks-budget.js';

export {
  CONTEXT_BYTE_ERROR_LIMIT,
  CONTEXT_BYTE_WARN_LIMIT,
  CONTEXT_TOKEN_HIGH_WARN_LIMIT,
  CONTEXT_TOKEN_WARN_LIMIT,
  checkContextBudget,
  estimateRuleTokens,
} from './checks-budget.js';
export { checkDomainIsolationAudit } from './checks-isolation.js';

async function loadFingerprints(fpPath: string): Promise<Record<string, string>> {
  const obj = await readJsonObj(fpPath);
  if (!obj) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

function lookupFingerprint(fps: Record<string, string>, filePath: string): string | undefined {
  return fps[filePath] ?? fps[normalizeHubPath(filePath)] ?? fps[path.resolve(filePath)];
}

function extractSourceMarkerLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/, 25);
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^<!--\s*Source:\s*.+\s*-->$/.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function extractSourceRuleName(text: string): string | undefined {
  const lines = text.split(/\r?\n/, 25);
  for (const line of lines) {
    const match = /^<!--\s*Source:\s*[^/]+\/(.+?)\s*-->$/.exec(line.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

async function verifySystemRuleTarget(
  desc: TargetDescriptor,
  system: ResolvedSystemConfig,
  expectedBody: string,
  globalFps: Record<string, string>,
  issues: DoctorIssue[],
): Promise<void> {
  const sysRules = desc.system.rules;
  if (!sysRules) {
    return;
  }
  const hasRules = system.ruleSegments.length > 0;
  const expectedBodyTrimmed = expectedBody.replace(/^\r?\n+/, '').replace(/\r?\n+$/, '');
  const expectedBodyHash = sha256(expectedBodyTrimmed);

  if (sysRules.strategy === 'plugin') {
    const manifestContent = await readTextIfExists(sysRules.manifestFilePath);
    if (hasRules && manifestContent === undefined) {
      issues.push({
        level: 'warn',
        code: 'SYSTEM_PLUGIN_MANIFEST_MISSING',
        message: `[${desc.id}] 系统级插件清单缺失: ${normalizeHubPath(sysRules.manifestFilePath)}`,
        hint: '运行 "ahub sync --system" 重新生成系统级插件',
      });
    } else if (hasRules && manifestContent !== undefined) {
      const expectedManifest = buildAgyGlobalPluginManifest(sysRules.pluginId);
      if (sha256(manifestContent) !== sha256(expectedManifest)) {
        issues.push({
          level: 'warn',
          code: 'SYSTEM_RULES_DRIFT',
          message: `[${desc.id}] 系统级插件清单发生漂移: ${normalizeHubPath(sysRules.manifestFilePath)}`,
          hint: '运行 "ahub sync --system" 刷新系统级插件',
        });
      }
    }

    const content = await readTextIfExists(sysRules.filePath);
    if (content === undefined) {
      if (hasRules) {
        issues.push({
          level: 'warn',
          code: 'SYSTEM_RULES_MISSING',
          message: `[${desc.id}] 系统级规则文件缺失: ${normalizeHubPath(sysRules.filePath)}`,
          hint: '运行 "ahub sync --system" 同步系统级规则',
        });
      }
      return;
    }

    const expectedFpHash = lookupFingerprint(globalFps, sysRules.filePath);
    const block = extractManagedBlock(content);
    const actualHash = block.found ? block.hash : sha256(content.trimEnd());
    const fpMismatch =
      expectedFpHash !== undefined &&
      actualHash !== expectedFpHash &&
      sha256(content) !== expectedFpHash;
    const sotMismatch = hasRules && actualHash !== expectedBodyHash;
    if (fpMismatch || sotMismatch) {
      issues.push({
        level: 'warn',
        code: 'SYSTEM_RULES_DRIFT',
        message: `[${desc.id}] 系统级规则文件与预期 SHA-256 不一致（已发生漂移）: ${normalizeHubPath(sysRules.filePath)}`,
        hint: '运行 "ahub sync --system" 刷新系统级规则',
      });
    }
    return;
  }

  const content = await readTextIfExists(sysRules.filePath);
  if (content === undefined) {
    if (hasRules) {
      issues.push({
        level: 'warn',
        code: 'SYSTEM_RULES_MISSING',
        message: `[${desc.id}] 系统级规则文件缺失: ${normalizeHubPath(sysRules.filePath)}`,
        hint: '运行 "ahub sync --system" 同步系统级规则',
      });
    }
    return;
  }
  const block = extractManagedBlock(content);
  if (!block.found) {
    issues.push({
      level: 'warn',
      code: 'SYSTEM_MANAGED_BLOCK_MISSING',
      message: `[${desc.id}] 系统级规则文件缺少 AGENTHUB 托管块: ${normalizeHubPath(sysRules.filePath)}`,
      hint: '运行 "ahub sync --system --force" 重新写入托管块',
    });
    return;
  }
  if (hasRules && block.body.trim().length === 0) {
    issues.push({
      level: 'warn',
      code: 'SYSTEM_MANAGED_BLOCK_EMPTY',
      message: `[${desc.id}] 系统级规则托管块为空: ${normalizeHubPath(sysRules.filePath)}`,
      hint: '运行 "ahub sync --system --force" 重新同步系统级规则',
    });
    return;
  }
  const expectedFpHash = lookupFingerprint(globalFps, sysRules.filePath);
  if (
    (expectedFpHash !== undefined && block.hash !== expectedFpHash) ||
    (hasRules && block.hash !== expectedBodyHash)
  ) {
    issues.push({
      level: 'warn',
      code: 'SYSTEM_RULES_DRIFT',
      message: `[${desc.id}] 系统级规则托管块发生漂移: ${normalizeHubPath(sysRules.filePath)}`,
      hint: '运行 "ahub sync --system" 刷新或检查手工修改',
    });
  }
}

async function verifySystemSkillDir(
  skillsDir: string,
  expectedSkills: readonly ResolvedSkillRef[],
  hubHomeDir: string,
  issues: DoctorIssue[],
): Promise<void> {
  const checkedNames = new Set<string>();
  for (const skill of expectedSkills) {
    checkedNames.add(skill.name);
    if (!(await isDir(skill.sourceDir))) {
      issues.push({
        level: 'error',
        code: 'SYSTEM_SKILL_SOURCE_NOT_FOUND',
        message: `系统级 Skill "${skill.name}" 源目录不存在: ${skill.sourceDir}`,
        hint:
          skill.sourceHub === 'builtin'
            ? '检查 builtin:<name> 技能名称是否正确（随 CLI 发布的内置技能位于包内 skills/ 目录）'
            : '检查 skills/ 目录或修正 config.yaml',
      });
      continue;
    }
    const dst = path.join(skillsDir, skill.name);
    try {
      const l = await lstat(dst);
      if (l.isSymbolicLink()) {
        try {
          await stat(dst);
        } catch {
          issues.push({
            level: 'error',
            code: 'SYSTEM_SKILL_JUNCTION_BROKEN',
            message: `系统级 Skill Junction 已悬空失效: ${normalizeHubPath(dst)}`,
            hint: '运行 "ahub sync --system" 重建系统级 Skill 链接',
          });
        }
      }
    } catch {
      issues.push({
        level: 'info',
        code: 'SYSTEM_SKILL_NOT_LINKED',
        message: `系统级 Skill "${skill.name}" 尚未分发到 ${normalizeHubPath(dst)}`,
        hint: '运行 "ahub sync --system" 完成系统级分发',
      });
    }
  }

  if (!(await isDir(skillsDir))) {
    return;
  }
  for (const name of (await readdir(skillsDir)).sort()) {
    if (checkedNames.has(name)) {
      continue;
    }
    const full = path.join(skillsDir, name);
    try {
      const l = await lstat(full);
      if (!l.isSymbolicLink()) {
        continue;
      }
      try {
        await stat(full);
      } catch {
        const rawTarget = await readlink(full);
        const resolved = path.resolve(path.dirname(full), rawTarget.replace(/^\\\\\?\\/, ''));
        if (isInsideDir(resolved, hubHomeDir) || isInsideDir(resolved, getBuiltinRootDir())) {
          issues.push({
            level: 'error',
            code: 'SYSTEM_SKILL_JUNCTION_BROKEN',
            message: `检测到指向 Hub 的悬空系统级 Skill 链接: ${normalizeHubPath(full)}`,
            hint: '运行 "ahub sync --system" 清理过期链接',
          });
        }
      }
    } catch {
      // ignore unreadable entry
    }
  }
}

/** 7. 检查系统级（User Scope）规则托管块/plugin 完整性与漂移、Skill Junction 悬空与遗留冲突 */
export async function checkSystemProjection(
  homeDir: string,
  paths: HubPaths,
  _machine: MachineConfig,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  let system: ResolvedSystemConfig;
  try {
    system = await resolveSystem(homeDir);
  } catch (err) {
    issues.push({
      level: 'error',
      code: 'SYSTEM_RESOLVE_FAILED',
      message: `系统级配置解析失败: ${err instanceof Error ? err.message : String(err)}`,
      hint: '检查 config.yaml 与根目录 mcp.yaml 配置及资产池引用合法性',
    });
    return issues;
  }

  if (!system.hasSystemConfig) {
    issues.push({
      level: 'info',
      code: 'SYSTEM_CONFIG_MISSING',
      message: '未找到全局底座 config.yaml（当前以兼容模式加载 rules/**/*.md）',
      hint: '建议创建 config.yaml 显式声明全局 rules 与 skills',
    });
  }

  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets, userHomeDir });
  const descriptors = registry.resolveMany(system.targets);
  const globalFps = await loadFingerprints(
    path.join(paths.stateDir, 'fingerprints', '__global__.json'),
  );
  const expectedBody = system.ruleSegments.length > 0 ? buildSystemRulesMarkdownBody(system) : '';

  const checkedRuleFiles = new Set<string>();
  const checkedConflicts = new Set<string>();
  const checkedSkillDirs = new Set<string>();

  for (const desc of descriptors) {
    const sysRules = desc.system.rules;
    if (sysRules) {
      const ruleKey = pathIdentityKey(sysRules.filePath);
      if (!checkedRuleFiles.has(ruleKey)) {
        checkedRuleFiles.add(ruleKey);
        await verifySystemRuleTarget(desc, system, expectedBody, globalFps, issues);
      }
      for (const legacyPath of sysRules.legacyConflictPaths ?? []) {
        const conflictKey = pathIdentityKey(legacyPath);
        if (checkedConflicts.has(conflictKey)) {
          continue;
        }
        checkedConflicts.add(conflictKey);
        const legacyContent = await readTextIfExists(legacyPath);
        if (legacyContent !== undefined && legacyContent.trim().length > 0) {
          issues.push({
            level: 'warn',
            code: 'AGY_LEGACY_GEMINI_MD_CONFLICT',
            message: `检测到非空遗留文件 ${normalizeHubPath(legacyPath)}，可能与 ${desc.id} 系统级插件规则产生叠加冲突`,
            hint: '建议将有效规则迁入 rules/ 后清理该遗留文件',
          });
        }
      }
    }

    if (desc.system.skillsDir) {
      const dirKey = pathIdentityKey(desc.system.skillsDir);
      if (!checkedSkillDirs.has(dirKey)) {
        checkedSkillDirs.add(dirKey);
        await verifySystemSkillDir(
          desc.system.skillsDir,
          filterSkillsForTargets(system.skills, [desc.id]),
          paths.homeDir,
          issues,
        );
      }
    }
  }

  return issues;
}

/** 8. 检查重复注入：AGENTS.md 未剥离系统级内联、rules/ 重复常驻规则、跨层同源 Skill 双重挂载 */
export async function checkDuplicateInjection(
  homeDir: string,
  _paths: HubPaths,
  projects: Record<string, ProjectBinding>,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  let system: ResolvedSystemConfig;
  try {
    system = await resolveSystem(homeDir);
  } catch {
    return issues;
  }

  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets, userHomeDir });
  const systemSkillMap = new Map(system.skills.map((s) => [s.name, s]));

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }
    let resolved: ResolvedProjectConfig;
    try {
      resolved = await resolveProject(homeDir, name);
    } catch {
      continue;
    }

    const agentsContent = await readTextIfExists(path.join(binding.path, 'AGENTS.md'));
    if (agentsContent !== undefined) {
      const block = extractManagedBlock(agentsContent);
      if (block.found && /^## \[global\] /m.test(block.body)) {
        issues.push({
          level: 'warn',
          code: 'SYSTEM_RULES_INLINED',
          project: name,
          message: `项目 "${name}" 的 AGENTS.md 托管块仍包含未剥离的系统级 [global] 规则内联`,
          hint: `运行 "ahub sync ${name}" 重新生成零重叠项目级规则`,
        });
      }
    }

    const descriptors = registry.resolveMany(resolved.targets);
    const scopedSegments = resolved.ruleSegments.filter((s) => s.activation === 'scoped');
    const scopedRuleNames = new Set(scopedSegments.map((s) => s.name));
    const scopedRuleMarkers = new Set(
      scopedSegments.map((s) => `<!-- Source: ${s.layer}:${s.source}/${s.name} -->`),
    );
    const checkedRuleDirs = new Set<string>();
    const checkedSkillDirs = new Set<string>();

    for (const desc of descriptors) {
      if (desc.project.readsAgentsMd) {
        const ruleDirs = new Set<string>([
          ...(desc.project.rules.scopedDir ? [desc.project.rules.scopedDir] : []),
          ...(desc.project.rules.legacyRulesDirs ?? []),
        ]);
        for (const relDir of ruleDirs) {
          if (checkedRuleDirs.has(relDir)) {
            continue;
          }
          checkedRuleDirs.add(relDir);
          const absDir = path.join(binding.path, relDir);
          if (!(await isDir(absDir))) {
            continue;
          }
          for (const fileName of (await readdir(absDir)).filter((f) => f.endsWith('.md')).sort()) {
            const text = await readTextIfExists(path.join(absDir, fileName));
            if (!text) {
              continue;
            }
            const markerLine = extractSourceMarkerLine(text);
            const sourceRuleName = extractSourceRuleName(text);
            const matchesScopedRule =
              markerLine !== undefined &&
              (scopedRuleMarkers.has(markerLine) ||
                (sourceRuleName !== undefined && scopedRuleNames.has(sourceRuleName)));
            if (markerLine !== undefined && !matchesScopedRule) {
              issues.push({
                level: 'warn',
                code: 'DUPLICATE_ALWAYS_ON_RULES',
                project: name,
                message: `目录 ${relDir}/${fileName} 与 AGENTS.md 存在重复常驻规则投影`,
                hint: `运行 "ahub sync ${name}" 清理重复规则`,
              });
            }
          }
        }
      }

      if (desc.project.skillsDir && !checkedSkillDirs.has(desc.project.skillsDir)) {
        checkedSkillDirs.add(desc.project.skillsDir);
        for (const [skillName, sysSkill] of systemSkillMap.entries()) {
          const projSkillPath = path.join(binding.path, desc.project.skillsDir, skillName);
          const origin = await getSkillEntryOrigin(projSkillPath);
          if (origin && pathIdentityKey(origin) === pathIdentityKey(sysSkill.sourceDir)) {
            issues.push({
              level: 'warn',
              code: 'DUPLICATE_CROSS_LAYER_SKILL',
              project: name,
              message: `Skill "${skillName}" 已在系统级挂载，项目目录 ${desc.project.skillsDir}/${skillName} 存在同源双重挂载`,
              hint: `运行 "ahub sync ${name}" 清理重复 Skill 链接`,
            });
          }
        }
      }
    }
  }

  return issues;
}

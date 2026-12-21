import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { MachineConfig, ProjectBinding } from '../../schema/index.js';
import { extractManagedBlock, sha256 } from '../markers.js';
import type { HubPaths } from '../sot/home.js';
import { readLegacyMachineCompat, resolveLegacyProjectHub } from '../sot/legacy-machine-compat.js';
import { discoverHubs, loadCustomTargets, loadMachineConfig } from '../sot/loader.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import { createTargetRegistry, planProjectProjections } from '../sync/index.js';
import { isDir, readJsonObj } from './checks-budget.js';

export { checkSyncedSkillDocs } from './checks-misc.js';

export type DoctorIssueLevel = 'error' | 'warn' | 'info';

export interface DoctorIssue {
  readonly level: DoctorIssueLevel;
  readonly code: string;
  readonly project?: string;
  readonly message: string;
  readonly hint?: string;
}

export interface DoctorReport {
  readonly timestamp: string;
  readonly homeDir: string;
  readonly issues: DoctorIssue[];
  readonly summary: {
    readonly errors: number;
    readonly warnings: number;
    readonly infos: number;
    readonly passed: boolean;
  };
}

async function readFingerprintMap(fpPath: string): Promise<Record<string, string>> {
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

/** 1. 检查 Hub 目录、machine.yaml 与纳管项目路径是否存在 */
export async function checkHubAndProjects(
  _homeDir: string,
  paths: HubPaths,
  projectFilter?: string,
): Promise<{ issues: DoctorIssue[]; machine?: MachineConfig }> {
  const issues: DoctorIssue[] = [];

  if (!(await isDir(paths.homeDir))) {
    issues.push({
      level: 'error',
      code: 'HUB_HOME_NOT_FOUND',
      message: `Hub 根目录不存在: ${paths.homeDir}`,
      hint: '请先运行 "ahub init --global" 初始化 Global Home',
    });
    return { issues };
  }

  if ((await readTextIfExists(paths.configPath)) === undefined) {
    issues.push({
      level: 'warn',
      code: 'GLOBAL_CONFIG_NOT_FOUND',
      message: `全局底座配置文件不存在: ${paths.configPath}`,
      hint: '请运行 "ahub init --global" 初始化扁平 Global Home',
    });
  }

  let machine: MachineConfig | undefined;
  try {
    machine = await loadMachineConfig(paths.machineConfigPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    issues.push({
      level: 'error',
      code: 'MACHINE_CONFIG_INVALID',
      message: `machine.yaml 缺失或格式错误: ${msg}`,
      hint: '请检查 .local/machine.yaml 或运行 "ahub hub restore"',
    });
    return { issues };
  }

  const hubMap = await discoverHubs(paths);
  const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
  const hasLegacyHubLayout = hubMap.size > 0 || Object.keys(legacyCompat.projectHubs).length > 0;
  const missingHubs = new Set<string>();
  if (hasLegacyHubLayout) {
    for (const [name, binding] of Object.entries(machine.projects)) {
      const projectHub = await resolveLegacyProjectHub(name, binding.profile, legacyCompat, hubMap);
      if (!hubMap.has(projectHub) && !missingHubs.has(projectHub)) {
        missingHubs.add(projectHub);
        issues.push({
          level: 'error',
          code: 'HUB_NOT_FOUND',
          project: name,
          message: `项目 "${name}" 绑定的配置库 "${projectHub}" 目录缺失`,
          hint: `请恢复配置库 "${projectHub}"，或运行 "ahub detach --hub ${projectHub}" 解绑`,
        });
      }
    }
  }

  if (projectFilter && !machine.projects[projectFilter]) {
    issues.push({
      level: 'error',
      code: 'PROJECT_NOT_REGISTERED',
      project: projectFilter,
      message: `项目 "${projectFilter}" 未在 machine.yaml 中注册`,
      hint: '运行 "ahub project add <path>" 注册项目',
    });
  }

  const projectsToCheck = projectFilter
    ? machine.projects[projectFilter]
      ? { [projectFilter]: machine.projects[projectFilter] }
      : {}
    : machine.projects;

  for (const [name, binding] of Object.entries(projectsToCheck)) {
    if (!binding.path || !(await isDir(binding.path))) {
      issues.push({
        level: 'error',
        code: 'PROJECT_PATH_NOT_FOUND',
        project: name,
        message: `项目 "${name}" 路径不存在或不是目录: ${binding.path || '(空路径)'}`,
        hint: '请更新 .local/machine.yaml 中对应项目的 path',
      });
    }
  }

  return { issues, machine };
}

/** 2. 检查已纳管项目的 AGENTS.md 托管块有效性及真实 SHA-256 内容漂移 */
export async function checkRuleDrift(
  projects: Record<string, ProjectBinding>,
  homeDir?: string,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const customTargets = homeDir ? await loadCustomTargets(homeDir) : { targets: {} };
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir,
  });

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    const agentsMdPath = path.join(binding.path, 'AGENTS.md');
    const content = await readTextIfExists(agentsMdPath);
    if (content === undefined) {
      issues.push({
        level: 'warn',
        code: 'AGENTS_MD_MISSING',
        project: name,
        message: `项目 "${name}" 缺少 AGENTS.md 文件`,
        hint: `运行 "ahub sync ${name}" 生成规则`,
      });
      continue;
    }

    const block = extractManagedBlock(content);
    if (!block.found) {
      issues.push({
        level: 'warn',
        code: 'MANAGED_BLOCK_MISSING',
        project: name,
        message: `项目 "${name}" 的 AGENTS.md 未包含 AGENTHUB 托管标记块`,
        hint: `运行 "ahub sync ${name} --force" 重新托管`,
      });
      continue;
    }

    if (block.body.trim().length === 0) {
      issues.push({
        level: 'warn',
        code: 'MANAGED_BLOCK_EMPTY',
        project: name,
        message: `项目 "${name}" 的 AGENTS.md 托管块内容为空`,
        hint: `运行 "ahub sync ${name} --force" 重新同步规则`,
      });
      continue;
    }

    if (!homeDir) {
      continue;
    }

    const fpPath = path.join(homeDir, '.local', 'state', 'fingerprints', `${name}.json`);
    const fps = await readFingerprintMap(fpPath);
    const savedHash = fps['AGENTS.md'] ?? fps[agentsMdPath];
    let manualDrift = false;
    if (savedHash && block.hash !== savedHash) {
      manualDrift = true;
      issues.push({
        level: 'warn',
        code: 'RULE_DRIFT_MANUAL_EDIT',
        project: name,
        message: `项目 "${name}" 的 AGENTS.md 托管块与上次同步指纹不一致（疑似被手工修改）`,
        hint: `请核对本地修改，或运行 "ahub sync ${name} --force" 覆盖刷新`,
      });
    }

    try {
      const resolved = await resolveProject(homeDir, name);
      const plan = planProjectProjections(resolved, registry);
      const trimmedExpected = plan.alwaysOnBody.replace(/^\r?\n+/, '').replace(/\r?\n+$/, '');
      const expectedHash = sha256(trimmedExpected);
      if (block.hash !== expectedHash && !manualDrift) {
        issues.push({
          level: 'warn',
          code: 'RULE_DRIFT',
          project: name,
          message: `项目 "${name}" 的 AGENTS.md 托管块与最新 SoT 预期内容 SHA-256 不一致（已发生漂移）`,
          hint: `运行 "ahub sync ${name}" 同步最新规则`,
        });
      }
    } catch {
      // 解析失败时跳过预期内容对比，由其他检查暴露配置问题
    }
  }

  return issues;
}

/** 3. 校验规则引用的 `npm run <script>` 在目标项目 package.json 中是否真实存在 */
export async function checkPackageScripts(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const scriptRegex = /(?:npm run|yarn run|pnpm run|pnpm)\s+([a-zA-Z0-9_\-:]+)/g;

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    const pkgRaw = await readTextIfExists(path.join(binding.path, 'package.json'));
    if (!pkgRaw) {
      continue;
    }

    let definedScripts: Record<string, string> = {};
    try {
      const parsed = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
      definedScripts = parsed.scripts ?? {};
    } catch {
      issues.push({
        level: 'warn',
        code: 'PACKAGE_JSON_PARSE_ERROR',
        project: name,
        message: `项目 "${name}" 的 package.json 解析失败`,
      });
      continue;
    }

    let ruleText = '';
    try {
      const resolved = await resolveProject(homeDir, name);
      ruleText = resolved.ruleSegments.map((s) => s.content).join('\n');
    } catch {
      ruleText = (await readTextIfExists(path.join(binding.path, 'AGENTS.md'))) ?? '';
    }

    const referencedScripts = new Set<string>();
    let match: RegExpExecArray | null = null;
    scriptRegex.lastIndex = 0;
    while (true) {
      match = scriptRegex.exec(ruleText);
      if (!match) {
        break;
      }
      if (match[1]) {
        referencedScripts.add(match[1]);
      }
    }

    for (const script of referencedScripts) {
      if (!(script in definedScripts)) {
        issues.push({
          level: 'warn',
          code: 'SCRIPT_NOT_FOUND_IN_PACKAGE_JSON',
          project: name,
          message: `规则正文引用了 "npm run ${script}"，但 package.json 中未配置该 script`,
          hint: `在 package.json 的 scripts 中添加 "${script}" 或修改规则杜绝虚假测试门禁`,
        });
      }
    }
  }

  return issues;
}

/** 4. 检查项目级增量 Skills 来源有效性与各客户端分发软链/目录有效性（自动剔除系统级已覆盖 Skill） */
export async function checkSkillsJunctions(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir,
  });

  const systemSkillOriginMap = new Map<string, string>();
  try {
    const sys = await resolveSystem(homeDir);
    for (const s of sys.skills) {
      systemSkillOriginMap.set(s.name, pathIdentityKey(s.sourceDir));
    }
  } catch {
    // 忽略系统解析失败，由 checkSystemProjection 报告
  }

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    let resolved: Awaited<ReturnType<typeof resolveProject>> | undefined;
    try {
      resolved = await resolveProject(homeDir, name);
    } catch {
      continue;
    }

    const projectSkillDirs = new Set<string>();
    for (const desc of registry.resolveMany(resolved.targets)) {
      if (desc.project.skillsDir) {
        projectSkillDirs.add(desc.project.skillsDir);
      }
    }

    for (const skill of resolved.skills) {
      const sysOrigin = systemSkillOriginMap.get(skill.name);
      if (sysOrigin && sysOrigin === pathIdentityKey(skill.sourceDir)) {
        continue;
      }

      if (!(await isDir(skill.sourceDir))) {
        issues.push({
          level: 'error',
          code: 'SKILL_SOURCE_NOT_FOUND',
          project: name,
          message: `Skill "${skill.name}" 来源目录不存在: ${skill.sourceDir}`,
          hint: '检查 Hub skills/ 下是否存在对应技能目录',
        });
        continue;
      }

      for (const skillsRelBase of projectSkillDirs) {
        const relDir = path.join(skillsRelBase, skill.name);
        const fullDst = path.join(binding.path, relDir);
        try {
          const l = await lstat(fullDst);
          if (l.isSymbolicLink()) {
            try {
              await stat(fullDst);
            } catch {
              issues.push({
                level: 'error',
                code: 'SKILL_JUNCTION_BROKEN',
                project: name,
                message: `Skill 链接已失效（悬空软链/Junction）: ${relDir}`,
                hint: `运行 "ahub sync ${name}" 重新建立链接`,
              });
            }
          }
        } catch {
          issues.push({
            level: 'info',
            code: 'SKILL_NOT_LINKED',
            project: name,
            message: `Skill "${skill.name}" 尚未分发到目标路径: ${relDir}`,
            hint: `运行 "ahub sync ${name}" 完成分发`,
          });
        }
      }
    }
  }

  return issues;
}

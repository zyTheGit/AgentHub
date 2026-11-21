import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists, stripBom } from '../../infra/fsutil.js';
import type { MachineConfig, ProjectBinding } from '../../schema/index.js';
import { extractManagedBlock, sha256 } from '../markers.js';
import type { HubPaths } from '../sot/home.js';
import { loadMachineConfig } from '../sot/loader.js';
import { resolveProject } from '../sot/resolver.js';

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

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/** 1. 检查 Hub 目录、machine.local.yaml 与纳管项目路径是否存在 */
export async function checkHubAndProjects(
  _homeDir: string,
  paths: HubPaths,
  projectFilter?: string,
): Promise<{ issues: DoctorIssue[]; machine?: MachineConfig }> {
  const issues: DoctorIssue[] = [];

  if (!(await isDirectory(paths.homeDir))) {
    issues.push({
      level: 'error',
      code: 'HUB_HOME_NOT_FOUND',
      message: `Hub 根目录不存在: ${paths.homeDir}`,
      hint: '请先运行 "ahub hub init" 初始化 Hub',
    });
    return { issues };
  }

  if (!(await isDirectory(paths.personalDir))) {
    issues.push({
      level: 'error',
      code: 'PERSONAL_HUB_NOT_FOUND',
      message: `Personal Hub 目录不存在: ${paths.personalDir}`,
      hint: '请运行 "ahub hub init" 或 "ahub hub restore" 恢复',
    });
  }

  if (!(await isDirectory(paths.companyDir))) {
    issues.push({
      level: 'warn',
      code: 'COMPANY_HUB_NOT_FOUND',
      message: `Company Hub 目录不存在: ${paths.companyDir}`,
      hint: '若需公司规范与技能，请挂载或创建 company hub 目录',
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
      message: `machine.local.yaml 缺失或格式错误: ${msg}`,
      hint: '请检查 .local/machine.local.yaml 或运行 "ahub hub restore"',
    });
    return { issues };
  }

  if (projectFilter && !machine.projects[projectFilter]) {
    issues.push({
      level: 'error',
      code: 'PROJECT_NOT_REGISTERED',
      project: projectFilter,
      message: `项目 "${projectFilter}" 未在 machine.local.yaml 中注册`,
      hint: '运行 "ahub project add <path>" 注册项目',
    });
  }

  const projectsToCheck = projectFilter
    ? machine.projects[projectFilter]
      ? { [projectFilter]: machine.projects[projectFilter] }
      : {}
    : machine.projects;

  for (const [name, binding] of Object.entries(projectsToCheck)) {
    if (!binding.path || !(await isDirectory(binding.path))) {
      issues.push({
        level: 'error',
        code: 'PROJECT_PATH_NOT_FOUND',
        project: name,
        message: `项目 "${name}" 路径不存在或不是目录: ${binding.path || '(空路径)'}`,
        hint: '请更新 machine.local.yaml 中对应项目的 path',
      });
    }
  }

  return { issues, machine };
}

/** 2. 检查已纳管项目的 AGENTS.md 规则漂移与托管块有效性 */
export async function checkRuleDrift(
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDirectory(binding.path))) {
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
    if (!binding.path || !(await isDirectory(binding.path))) {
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

const TARGET_SKILL_DIRS: Record<string, (name: string) => string> = {
  claude: (name) => path.join('.claude', 'skills', name),
  codex: (name) => path.join('.agents', 'skills', name),
  pi: (name) => path.join('.agents', 'skills', name),
  agy: (name) => path.join('.agents', 'skills', name),
  qoder: (name) => path.join('.qoder', 'skills', name),
  trae: (name) => path.join('.trae', 'skills', name),
};

/** 4. 检查 Skills 来源有效性与项目客户端分发软链/目录有效性 */
export async function checkSkillsJunctions(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDirectory(binding.path))) {
      continue;
    }

    let resolved: Awaited<ReturnType<typeof resolveProject>> | undefined;
    try {
      resolved = await resolveProject(homeDir, name);
    } catch {
      continue;
    }

    for (const skill of resolved.skills) {
      if (!(await isDirectory(skill.sourceDir))) {
        issues.push({
          level: 'error',
          code: 'SKILL_SOURCE_NOT_FOUND',
          project: name,
          message: `Skill "${skill.name}" 来源目录不存在: ${skill.sourceDir}`,
          hint: '检查 Hub skills/ 下是否存在对应技能目录',
        });
        continue;
      }

      for (const target of resolved.targets) {
        const getRelDir = TARGET_SKILL_DIRS[target];
        if (!getRelDir) {
          continue;
        }

        const relDir = getRelDir(skill.name);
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

interface SyncManifest {
  readonly fileCount?: number;
  readonly total_files?: number;
  readonly hashes?: Record<string, string>;
  readonly files?: Record<string, string>;
}

/** 5. 检查 pms-element-ui 源文档（examples/docs/zh-CN/*.md）变更情况 */
export async function checkPmsElementUiDocs(
  paths: HubPaths,
  projects: Record<string, ProjectBinding>,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const baseEntry = Object.entries(projects).find(
    ([name, b]) => name === 'pms-base-element' || b.path.includes('pms-base-element'),
  );
  if (!baseEntry) {
    return issues;
  }

  const [projName, binding] = baseEntry;
  const docsDir = path.join(binding.path, 'examples', 'docs', 'zh-CN');
  if (!(await isDirectory(docsDir))) {
    return issues;
  }

  let entries: string[] = [];
  try {
    entries = (await readdir(docsDir)).filter((f) => f.endsWith('.md'));
  } catch {
    return issues;
  }

  const locs = [
    path.join(paths.companyDir, 'skills', 'pms-element-ui', '.sync-manifest.json'),
    path.join(paths.stateDir, 'pms-element-ui.sync-manifest.json'),
    path.join(binding.path, '.sync-manifest.json'),
  ];

  let manifestText: string | undefined;
  for (const loc of locs) {
    manifestText = await readTextIfExists(loc);
    if (manifestText !== undefined) {
      break;
    }
  }

  if (manifestText === undefined) {
    issues.push({
      level: 'info',
      code: 'PMS_DOCS_NO_MANIFEST',
      project: projName,
      message: `检测到 pms-base-element 文档库（当前 ${entries.length} 篇 .md），暂无 .sync-manifest.json 记录`,
      hint: '可通过技能同步工具生成基线清单',
    });
    return issues;
  }

  try {
    const manifest = JSON.parse(manifestText) as SyncManifest;
    const hashMap = manifest.hashes ?? manifest.files;
    const expected =
      manifest.fileCount ??
      manifest.total_files ??
      (hashMap ? Object.keys(hashMap).length : undefined);
    if (expected !== undefined && expected !== entries.length) {
      issues.push({
        level: 'warn',
        code: 'PMS_DOCS_COUNT_DRIFT',
        project: projName,
        message: `pms-element-ui 源文档篇数发生变化: 现有 ${entries.length} 篇，清单记录 ${expected} 篇`,
        hint: '请重新提取 pms-element-ui 文档并更新技能清单',
      });
      return issues;
    }

    if (hashMap) {
      let changed = 0;
      for (const file of entries) {
        const expectedHash = hashMap[file];
        if (!expectedHash) {
          continue;
        }
        try {
          const rawBuf = await readFile(path.join(docsDir, file));
          const rawHash = createHash('sha256').update(rawBuf).digest('hex');
          if (expectedHash === rawHash) {
            continue;
          }
          const normalizedTextHash = sha256(stripBom(rawBuf.toString('utf8')));
          if (expectedHash !== normalizedTextHash) {
            changed += 1;
          }
        } catch {
          // 无法读取文档时跳过计数，避免误报
        }
      }
      if (changed > 0) {
        issues.push({
          level: 'warn',
          code: 'PMS_DOCS_CONTENT_DRIFT',
          project: projName,
          message: `pms-element-ui 检测到 ${changed} 篇文档内容发生变更`,
          hint: '建议同步刷新 pms-element-ui 技能内容',
        });
      }
    }
  } catch {
    issues.push({
      level: 'warn',
      code: 'PMS_MANIFEST_INVALID',
      project: projName,
      message: '.sync-manifest.json 格式解析失败',
    });
  }

  return issues;
}

/** 6. 检查 .local/pending/ 待审核经验卡数量 */
export async function checkPendingCards(paths: HubPaths): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  if (!(await isDirectory(paths.pendingDir))) {
    return issues;
  }

  try {
    const files = (await readdir(paths.pendingDir)).filter(
      (f) => f.endsWith('.yaml') || f.endsWith('.yml') || f.endsWith('.json'),
    );
    if (files.length > 0) {
      issues.push({
        level: 'info',
        code: 'PENDING_CARDS_AWAITING_REVIEW',
        message: `发现 ${files.length} 张待审核经验卡（位于 .local/pending/）`,
        hint: '运行 "ahub learn review" 审核并晋升至对应 Hub',
      });
    }
  } catch {
    // 忽略无法读取
  }

  return issues;
}

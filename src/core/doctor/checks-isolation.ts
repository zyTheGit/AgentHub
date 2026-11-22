import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import type { MachineConfig, ProjectBinding } from '../../schema/index.js';
import { type HubPaths, normalizeHubPath } from '../sot/home.js';
import { loadCustomTargets, loadHubManifest, loadMcpRegistry } from '../sot/loader.js';
import {
  type ResolvedProjectConfig,
  type ResolvedSkillRef,
  resolveProject,
  resolveSystem,
} from '../sot/resolver.js';
import { buildAgyProjectPluginId, createTargetRegistry } from '../sync/target-registry.js';
import type { DoctorIssue } from './checks.js';
import { getSkillEntryOrigin, isDir, isInsideDir, readJsonObj } from './checks-budget.js';

const PRIVATE_IP_RE =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/;
const ENV_EXEMPT_NAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SECRET_EXACT_NAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);
const SECRET_EXTS = new Set(['.pem', '.key', '.p12', '.pfx']);
const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', 'dist', '.vite']);

function extractMcpKeys(obj: Record<string, unknown> | undefined): string[] {
  if (!obj) {
    return [];
  }
  const servers = obj.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return [];
  }
  return Object.keys(servers as Record<string, unknown>);
}

async function collectMcpNamesInDir(mcpDir: string): Promise<Set<string>> {
  const names = new Set<string>();
  if (!(await isDir(mcpDir))) {
    return names;
  }
  const entries = (await readdir(mcpDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
      continue;
    }
    try {
      const reg = await loadMcpRegistry(path.join(mcpDir, entry.name));
      for (const key of Object.keys(reg.servers)) {
        names.add(key);
      }
    } catch {
      // ignore invalid yaml
    }
  }
  return names;
}

async function walkFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];
  if (!(await isDir(rootDir))) {
    return results;
  }
  const entries = (await readdir(rootDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (SKIP_SCAN_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full, predicate)));
    } else if (entry.isFile() && predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function isSecretFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (ENV_EXEMPT_NAMES.has(lower)) {
    return false;
  }
  if (SECRET_EXACT_NAMES.has(lower) || lower.startsWith('.env.')) {
    return true;
  }
  return SECRET_EXTS.has(path.extname(lower));
}

function validateSkillFrontmatter(
  raw: string,
  expectedDirName: string,
): { ok: boolean; reason?: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match || match[1] === undefined) {
    return { ok: false, reason: '缺少有效的 YAML frontmatter（--- ... ---）' };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch {
    return { ok: false, reason: 'YAML frontmatter 语法解析失败' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'frontmatter 必须为键值对象' };
  }
  const rec = parsed as Record<string, unknown>;
  const fmName = typeof rec.name === 'string' ? rec.name.trim() : '';
  const fmDesc = typeof rec.description === 'string' ? rec.description.trim() : '';
  if (fmName !== expectedDirName) {
    return {
      ok: false,
      reason: `frontmatter.name ("${fmName || '(空)'}") 与目录名 "${expectedDirName}" 不一致`,
    };
  }
  if (!fmDesc) {
    return { ok: false, reason: 'frontmatter.description 缺失或为空' };
  }
  return { ok: true };
}

function readDisabledAgyPlugins(agyConfig: Record<string, unknown> | undefined): Set<string> {
  const disabled = new Set<string>();
  if (!agyConfig) {
    return disabled;
  }
  if (Array.isArray(agyConfig.disabledPlugins)) {
    for (const item of agyConfig.disabledPlugins) {
      if (typeof item === 'string') {
        disabled.add(item);
      }
    }
  }
  if (
    agyConfig.plugins &&
    typeof agyConfig.plugins === 'object' &&
    !Array.isArray(agyConfig.plugins)
  ) {
    for (const [pid, cfg] of Object.entries(agyConfig.plugins as Record<string, unknown>)) {
      if (cfg && typeof cfg === 'object' && (cfg as Record<string, unknown>).enabled === false) {
        disabled.add(pid);
      }
    }
  }
  return disabled;
}

async function auditSkillFrontmatters(
  skills: readonly ResolvedSkillRef[],
  checked: Set<string>,
  issues: DoctorIssue[],
  projectName?: string,
): Promise<void> {
  for (const skill of skills) {
    const key = pathIdentityKey(skill.sourceDir);
    if (checked.has(key)) {
      continue;
    }
    checked.add(key);
    const skillMd = await readTextIfExists(path.join(skill.sourceDir, 'SKILL.md'));
    if (skillMd === undefined) {
      issues.push({
        level: 'warn',
        code: 'SKILL_FRONTMATTER_INVALID',
        ...(projectName ? { project: projectName } : {}),
        message: `Skill "${skill.name}" 缺少 SKILL.md 文件（AGY 将静默忽略）`,
        hint: `在 ${normalizeHubPath(skill.sourceDir)} 下创建含 name 与 description frontmatter 的 SKILL.md`,
      });
      continue;
    }
    const check = validateSkillFrontmatter(skillMd, path.basename(skill.sourceDir));
    if (!check.ok) {
      issues.push({
        level: 'warn',
        code: 'SKILL_FRONTMATTER_INVALID',
        ...(projectName ? { project: projectName } : {}),
        message: `Skill "${skill.name}" 的 SKILL.md frontmatter 不合规: ${check.reason}`,
        hint: '确保 frontmatter.name 与目录名严格一致且 description 非空',
      });
    }
  }
}

/** 10. 域隔离与安全合规审计（6 项审计码） */
export async function checkDomainIsolationAudit(
  homeDir: string,
  paths: HubPaths,
  machine: MachineConfig,
  projects: Record<string, ProjectBinding>,
  userHomeDir?: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const effectiveUserHome = path.resolve(userHomeDir ?? os.homedir());
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets, userHomeDir });

  const personalGlobalMcp = await loadMcpRegistry(
    path.join(paths.personalDir, 'global', 'mcp.yaml'),
  ).catch(() => ({ servers: {} }));
  const personalMcpPool = await collectMcpNamesInDir(path.join(paths.personalDir, 'mcp'));
  const companyMcpNames = await collectMcpNamesInDir(path.join(paths.companyDir, 'mcp'));
  const personalGlobalNames = new Set(Object.keys(personalGlobalMcp.servers));
  const companyExclusiveMcp = new Set(
    Array.from(companyMcpNames).filter((k) => !personalGlobalNames.has(k)),
  );
  const allKnownHubMcp = new Set([...personalGlobalNames, ...personalMcpPool, ...companyMcpNames]);

  // 1) GLOBAL_COMPANY_LEAK
  const globalSkillDirs = new Set<string>([
    path.join(effectiveUserHome, '.gemini', 'config', 'skills'),
    path.join(effectiveUserHome, '.qoder', 'skills'),
    path.join(effectiveUserHome, '.claude', 'skills'),
    path.join(effectiveUserHome, '.agents', 'skills'),
  ]);
  const globalMcpFiles = new Set<string>();
  const globalRuleFiles = new Set<string>();
  for (const desc of registry.listAll()) {
    if (desc.system.skillsDir) {
      globalSkillDirs.add(desc.system.skillsDir);
    }
    if (desc.system.mcp && desc.system.mcp.format !== 'toml_mcp_servers') {
      globalMcpFiles.add(desc.system.mcp.filePath);
    }
    if (desc.system.rules) {
      globalRuleFiles.add(desc.system.rules.filePath);
    }
  }

  for (const skillDir of globalSkillDirs) {
    if (!(await isDir(skillDir))) {
      continue;
    }
    for (const entryName of (await readdir(skillDir)).sort()) {
      const full = path.join(skillDir, entryName);
      const origin = await getSkillEntryOrigin(full);
      if (origin && isInsideDir(origin, paths.companyDir)) {
        issues.push({
          level: 'error',
          code: 'GLOBAL_COMPANY_LEAK',
          message: `系统级 Skill 目录发现 company 域链接泄漏: ${normalizeHubPath(full)} -> ${normalizeHubPath(origin)}`,
          hint: '立即移除该全局链接或运行 "ahub hub detach company" 清理公司域残留',
        });
      }
    }
  }

  for (const mcpFile of globalMcpFiles) {
    for (const key of extractMcpKeys(await readJsonObj(mcpFile))) {
      if (companyExclusiveMcp.has(key)) {
        issues.push({
          level: 'error',
          code: 'GLOBAL_COMPANY_LEAK',
          message: `系统级 MCP 配置 ${normalizeHubPath(mcpFile)} 泄漏了 company 专属 MCP 键 "${key}"`,
          hint: '请运行 "ahub sync --system" 或手动移除该键',
        });
      }
    }
  }

  for (const ruleFile of globalRuleFiles) {
    const content = await readTextIfExists(ruleFile);
    if (content && (content.includes('(company:') || content.includes(paths.companyDir))) {
      issues.push({
        level: 'error',
        code: 'GLOBAL_COMPANY_LEAK',
        message: `系统级规则文件 ${normalizeHubPath(ruleFile)} 疑似混入 company 域内容`,
        hint: '检查 personal/global/rules/ 并重新运行 "ahub sync --system --force"',
      });
    }
  }

  // 2) SKILL_SECRET_FILE
  for (const root of [
    path.join(paths.personalDir, 'skills'),
    path.join(paths.companyDir, 'skills'),
  ]) {
    for (const secretPath of await walkFiles(root, (_f, fname) => isSecretFileName(fname))) {
      issues.push({
        level: 'error',
        code: 'SKILL_SECRET_FILE',
        message: `Skill 目录包含禁止入库的敏感凭据文件: ${normalizeHubPath(secretPath)}`,
        hint: `请立即删除该凭据文件并改用 \${ENV_VAR} 环境变量注入`,
      });
    }
  }

  // 3) PERSONAL_HUB_TERM_AUDIT（基于内网 IP、company 专属 MCP 名及 hub.yaml 可选配置的 forbidden_terms）
  const personalManifest = await loadHubManifest(path.join(paths.personalDir, 'hub.yaml')).catch(
    () => undefined,
  );
  const companyManifest = await loadHubManifest(path.join(paths.companyDir, 'hub.yaml')).catch(
    () => undefined,
  );
  const configuredTerms = new Set<string>([
    ...(personalManifest?.forbidden_terms ?? []),
    ...(companyManifest?.forbidden_terms ?? []),
    ...companyExclusiveMcp,
  ]);
  for (const sub of ['global', 'profiles', 'skills', 'agents', 'overlays']) {
    const files = await walkFiles(
      path.join(paths.personalDir, sub),
      (_f, fname) => fname.endsWith('.md') || fname.endsWith('.yaml') || fname.endsWith('.yml'),
    );
    for (const filePath of files) {
      const content = await readTextIfExists(filePath);
      if (!content) {
        continue;
      }
      const hits: string[] = [];
      const ipMatch = PRIVATE_IP_RE.exec(content);
      if (ipMatch) {
        hits.push(`内网 IP (${ipMatch[0]})`);
      }
      for (const term of configuredTerms) {
        if (term && content.includes(term)) {
          hits.push(term);
        }
      }
      if (hits.length > 0) {
        issues.push({
          level: 'warn',
          code: 'PERSONAL_HUB_TERM_AUDIT',
          message: `personal Hub 文件 ${normalizeHubPath(path.relative(paths.personalDir, filePath))} 命中敏感特征: ${hits.join(', ')}`,
          hint: '个人库严禁混入内网 IP 或公司内部标识，请脱敏或移至 company Hub',
        });
      }
    }
  }

  // 4) SKILL_FRONTMATTER_INVALID + PROJECT_STALE_MCP_KEY + AGY_PLUGIN_DISABLED
  const checkedSkills = new Set<string>();
  try {
    await auditSkillFrontmatters((await resolveSystem(homeDir)).skills, checkedSkills, issues);
  } catch {
    // 已在 checkSystemProjection 报告
  }

  const agyConfig = await readJsonObj(
    path.join(effectiveUserHome, '.gemini', 'config', 'config.json'),
  );
  const disabledPlugins = readDisabledAgyPlugins(agyConfig);
  const globalTargets = Array.isArray(machine.targets) ? machine.targets : machine.targets.global;
  if (globalTargets.includes('agy') && disabledPlugins.has('agenthub-global')) {
    issues.push({
      level: 'warn',
      code: 'AGY_PLUGIN_DISABLED',
      message: 'AGY 系统级插件 "agenthub-global" 在本机 config.json 中处于禁用状态',
      hint: '请在 AGY 插件设置中启用 agenthub-global 以加载系统级规则',
    });
  }

  for (const [projName, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }
    let resolved: ResolvedProjectConfig;
    try {
      resolved = await resolveProject(homeDir, projName);
    } catch {
      continue;
    }

    await auditSkillFrontmatters(resolved.skills, checkedSkills, issues, projName);

    const expectedMcpKeys = new Set(
      Object.entries(resolved.mcpServers)
        .filter(([, cfg]) => cfg.enabled !== false)
        .map(([k]) => k),
    );
    for (const relPath of [
      '.mcp.json',
      '.qoder/settings.local.json',
      '.qoder/mcp.json',
      '.pi/settings.json',
      '.trae/mcp.json',
    ]) {
      for (const key of extractMcpKeys(await readJsonObj(path.join(binding.path, relPath)))) {
        if (allKnownHubMcp.has(key) && !expectedMcpKeys.has(key)) {
          issues.push({
            level: 'warn',
            code: 'PROJECT_STALE_MCP_KEY',
            project: projName,
            message: `项目 "${projName}" 的 ${relPath} 残留未授权/过期托管 MCP 键 "${key}"`,
            hint: `运行 "ahub sync ${projName} --prune-legacy" 清理残留 MCP 键`,
          });
        }
      }
    }

    if (resolved.targets.includes('agy')) {
      const pluginId = buildAgyProjectPluginId(resolved.hub, projName);
      const pluginMcpPath = path.join(
        binding.path,
        '.agents',
        'plugins',
        pluginId,
        'mcp_config.json',
      );
      const pluginMcp = await readJsonObj(pluginMcpPath);
      if (!pluginMcp) {
        continue;
      }
      for (const key of extractMcpKeys(pluginMcp)) {
        if (allKnownHubMcp.has(key) && !expectedMcpKeys.has(key)) {
          issues.push({
            level: 'warn',
            code: 'PROJECT_STALE_MCP_KEY',
            project: projName,
            message: `项目 "${projName}" 的 AGY 插件 ${pluginId} 残留过期 MCP 键 "${key}"`,
            hint: `运行 "ahub sync ${projName}" 刷新项目级 AGY 插件`,
          });
        }
      }
      if (disabledPlugins.has(pluginId)) {
        issues.push({
          level: 'warn',
          code: 'AGY_PLUGIN_DISABLED',
          project: projName,
          message: `项目 "${projName}" 的 AGY Workspace Plugin "${pluginId}" 当前处于禁用状态`,
          hint: '请在 AGY 中启用该 Workspace Plugin 并检查所需 variables 授权',
        });
      } else if (Array.isArray(pluginMcp.variables) && pluginMcp.variables.length > 0) {
        const pluginsCfg =
          agyConfig && typeof agyConfig.plugins === 'object' && agyConfig.plugins !== null
            ? (agyConfig.plugins as Record<string, unknown>)
            : undefined;
        if (!pluginsCfg || !(pluginId in pluginsCfg)) {
          issues.push({
            level: 'info',
            code: 'AGY_PLUGIN_DISABLED',
            project: projName,
            message: `AGY Workspace Plugin "${pluginId}" 声明了 ${pluginMcp.variables.length} 项 variables，尚未检测到本机启用记录`,
            hint: '请在 AGY 插件界面启用该 Workspace Plugin 并填写环境变量值',
          });
        }
      }
    }
  }

  return issues;
}

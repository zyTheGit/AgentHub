import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { McpServerConfig, SkillRef } from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getBuiltinRootDir } from './home.js';
import { assertPathInsideHubDir, loadMcpRegistry } from './loader.js';
import {
  normalizeSkillRef,
  type ResolvedAgentRef,
  type ResolvedSkillRef,
  type RuleSegment,
  toRuleSegment,
} from './rule-segment.js';

/** 统一资产池的根目录集合（Global Home 或 Repo-local `.agenthub/` 均可复用）。 */
export interface AssetPoolRoots {
  readonly rootDir: string;
  readonly rulesDir: string;
  readonly skillsDir: string;
  readonly agentsDir: string;
  readonly mcpPath: string;
}

export type AssetKind = 'rule' | 'skill' | 'agent' | 'mcp';

/** 声明但未命中任何池内资产的结构化审计项（供 #13 空匹配诊断消费）。 */
export interface UnmatchedAssetRef {
  readonly kind: AssetKind;
  readonly ref: string;
  readonly reason: 'no-match' | 'builtin-not-found';
}

/** 配置中的资产声明子集（与 BundleSpec 同构）。 */
export interface AssetPoolDeclaration {
  readonly rules?: readonly string[];
  readonly skills?: readonly SkillRef[];
  readonly agents?: readonly string[];
  readonly mcp?: readonly string[];
}

export interface AssetPoolOptions {
  /** 规则段所属 Layer，默认 `'global'`。 */
  readonly layer?: RuleSegment['layer'];
  /** 规则段来源标签（写入 `RuleSegment.source`），默认 `'config.yaml'`。 */
  readonly sourceLabel?: string;
}

/** 统一资产池解析结果与空匹配审计。 */
export interface AssetPoolResolution {
  readonly ruleSegments: RuleSegment[];
  readonly skills: ResolvedSkillRef[];
  readonly agents: ResolvedAgentRef[];
  readonly mcpServers: Record<string, McpServerConfig>;
  readonly unmatched: UnmatchedAssetRef[];
}

const BUILTIN_PREFIX = 'builtin:';
const SCOPED_PREFIX_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.*)$/;
const GLOB_CHARS_RE = /[*?]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//;

function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function hasGlob(ref: string): boolean {
  return GLOB_CHARS_RE.test(ref);
}

/** 将 glob 模式（`*` 单层、`**` 递归、`?` 单字符）转换为锚定正则。 */
export function globToRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      let j = i;
      while (pattern[j] === '*') {
        j += 1;
      }
      if (j - i >= 2 && pattern[j] === '/') {
        out += '(?:.*/)?';
        i = j + 1;
      } else if (j - i >= 2) {
        out += '.*';
        i = j;
      } else {
        out += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

/**
 * 校验并归一化单条资产引用：
 * - 拒绝绝对路径与 `..` 越界（ISOLATION_VIOLATION，退出码 1）；
 * - 仅 `skills` 允许 `builtin:<name>`；任何 `<hub>:<asset>` 跨库前缀均视为无效引用
 *   （CONFIG_VALIDATION_ERROR，退出码 2）。
 */
function normalizeAssetRef(rawRef: string, kind: AssetKind): string {
  const trimmed = rawRef.trim();
  if (trimmed === '') {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `${kind} 引用不能为空`, 2);
  }
  const slashRef = trimmed.replace(/\\/g, '/');
  if (path.posix.isAbsolute(slashRef) || WINDOWS_DRIVE_RE.test(slashRef)) {
    throw new AgentHubError('ISOLATION_VIOLATION', `资产引用不得为绝对路径: ${rawRef}`, 1, {
      hint: '请使用资产池目录内的相对路径（如 core/* 或 ts/strict.md）',
    });
  }
  const scoped = SCOPED_PREFIX_RE.exec(trimmed);
  if (scoped) {
    const prefix = scoped[1] ?? '';
    if (prefix !== 'builtin' || kind !== 'skill') {
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `无效的 ${kind} 引用 "${rawRef}"：已移除 <hub>:<asset> 跨库前缀解析`,
        2,
        {
          hint: '请改用资产池内相对路径（如 core/*、ts/strict.md）；技能可使用内置引用 builtin:<name>',
        },
      );
    }
  }
  const normalized = slashRef.replace(/^\.\//, '').replace(/\/+/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new AgentHubError('ISOLATION_VIOLATION', `资产引用路径溢出资产池目录: ${rawRef}`, 1, {
      hint: '禁止使用 ".." 访问资产池目录之外的文件',
    });
  }
  return normalized;
}

function parseBuiltinSkillName(rawRef: string): string {
  const name = rawRef.slice(BUILTIN_PREFIX.length).trim();
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `无效的内置技能引用 "${rawRef}"`, 2, {
      hint: '内置技能引用格式为 builtin:<name>，对应包内 skills/<name>/SKILL.md',
    });
  }
  if (hasGlob(name)) {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `内置技能引用不支持通配符 "${rawRef}"`, 2, {
      hint: '请显式列出 builtin:<name>，或使用本地 skills 池通配符',
    });
  }
  return name;
}

async function pathIsDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** 递归列出目录下匹配扩展名的文件相对路径（POSIX 斜杠，符号链接逃逸一律 fail-closed）。 */
async function listPoolFiles(dirPath: string, ext: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const full = path.join(current, entry.name);
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        await assertPathInsideHubDir(full, dirPath, `资产池条目 "${relPath}"`);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(full, relPath);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        out.push(relPath);
      }
    }
  }
  await walk(dirPath, '');
  return out.sort(compareStrings);
}

/** 递归发现包含 `SKILL.md` 的技能目录相对路径（支持子目录分组，符号链接逃逸 fail-closed）。 */
async function listPoolSkillDirs(skillsDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const full = path.join(current, entry.name);
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        await assertPathInsideHubDir(full, skillsDir, `技能池条目 "${relPath}"`);
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      if ((await readTextIfExists(path.join(full, 'SKILL.md'))) !== undefined) {
        out.push(relPath);
      }
      await walk(full, relPath);
    }
  }
  await walk(skillsDir, '');
  return out.sort(compareStrings);
}

function matchCandidates(
  ref: string,
  candidates: readonly string[],
  appendMdIfMissing: boolean,
): string[] {
  if (hasGlob(ref)) {
    const re = globToRegExp(ref);
    return candidates.filter((c) => re.test(c));
  }
  const exact = new Set<string>([ref]);
  if (appendMdIfMissing && !ref.toLowerCase().endsWith('.md')) {
    exact.add(`${ref}.md`);
  }
  return candidates.filter((c) => exact.has(c));
}

async function resolveRules(
  roots: AssetPoolRoots,
  declared: readonly string[] | undefined,
  layer: RuleSegment['layer'],
  sourceLabel: string,
  unmatched: UnmatchedAssetRef[],
): Promise<RuleSegment[]> {
  if (!declared || declared.length === 0) {
    return [];
  }
  const candidates = await listPoolFiles(roots.rulesDir, '.md');
  const segments: RuleSegment[] = [];
  const seenPaths = new Set<string>();

  for (const rawRef of declared) {
    const ref = normalizeAssetRef(rawRef, 'rule');
    const matched = matchCandidates(ref, candidates, true);
    if (matched.length === 0) {
      unmatched.push({ kind: 'rule', ref: rawRef, reason: 'no-match' });
      continue;
    }
    for (const relPath of matched) {
      const fullPath = path.join(roots.rulesDir, relPath);
      await assertPathInsideHubDir(fullPath, roots.rulesDir, `规则文件 "${relPath}"`);
      const pathKey = fullPath.replace(/\\/g, '/');
      if (seenPaths.has(pathKey)) {
        continue;
      }
      seenPaths.add(pathKey);
      const content = await readTextIfExists(fullPath);
      if (content === undefined || content.trim() === '') {
        continue;
      }
      segments.push(toRuleSegment(layer, sourceLabel, relPath, content, fullPath));
    }
  }
  return segments;
}

async function resolveSkills(
  roots: AssetPoolRoots,
  declared: readonly SkillRef[] | undefined,
  unmatched: UnmatchedAssetRef[],
): Promise<ResolvedSkillRef[]> {
  if (!declared || declared.length === 0) {
    return [];
  }
  const candidates = await listPoolSkillDirs(roots.skillsDir);
  const skillMap = new Map<string, ResolvedSkillRef>();

  for (const entry of declared) {
    const { path: rawRef, targets } = normalizeSkillRef(entry);
    const targetField = targets ? { targets } : {};
    const trimmed = rawRef.trim();
    if (trimmed.startsWith(BUILTIN_PREFIX)) {
      const name = parseBuiltinSkillName(trimmed);
      const builtinRoot = getBuiltinRootDir();
      const sourceDir = path.join(builtinRoot, 'skills', name);
      await assertPathInsideHubDir(sourceDir, builtinRoot, `内置 Skill "${name}"`);
      if (await pathIsDirectory(sourceDir)) {
        skillMap.set(name, { name, sourceHub: 'builtin', sourceDir, ...targetField });
      } else {
        unmatched.push({ kind: 'skill', ref: rawRef, reason: 'builtin-not-found' });
      }
      continue;
    }

    const ref = normalizeAssetRef(rawRef, 'skill');
    let matched = matchCandidates(ref, candidates, false);
    if (matched.length === 0 && !hasGlob(ref)) {
      const dirCandidate = path.join(roots.skillsDir, ref);
      await assertPathInsideHubDir(dirCandidate, roots.skillsDir, `Skill "${ref}"`);
      // 与 listPoolSkillDirs 保持一致：只有包含 SKILL.md 的目录才是合法技能。
      if (
        (await pathIsDirectory(dirCandidate)) &&
        (await readTextIfExists(path.join(dirCandidate, 'SKILL.md'))) !== undefined
      ) {
        matched = [ref];
      }
    }
    if (matched.length === 0) {
      unmatched.push({ kind: 'skill', ref: rawRef, reason: 'no-match' });
      continue;
    }
    for (const relPath of matched) {
      const sourceDir = path.join(roots.skillsDir, relPath);
      await assertPathInsideHubDir(sourceDir, roots.skillsDir, `Skill "${relPath}"`);
      const name = path.posix.basename(relPath);
      // 后声明覆盖先声明（同名技能以更靠后的声明为准）
      skillMap.set(name, { name, sourceHub: 'global', sourceDir, ...targetField });
    }
  }
  return Array.from(skillMap.values());
}

async function resolveAgents(
  roots: AssetPoolRoots,
  declared: readonly string[] | undefined,
  unmatched: UnmatchedAssetRef[],
): Promise<ResolvedAgentRef[]> {
  if (!declared || declared.length === 0) {
    return [];
  }
  const candidates = await listPoolFiles(roots.agentsDir, '.md');
  const agentMap = new Map<string, ResolvedAgentRef>();

  for (const rawRef of declared) {
    const ref = normalizeAssetRef(rawRef, 'agent');
    const matched = matchCandidates(ref, candidates, true);
    if (matched.length === 0) {
      unmatched.push({ kind: 'agent', ref: rawRef, reason: 'no-match' });
      continue;
    }
    for (const relPath of matched) {
      const sourcePath = path.join(roots.agentsDir, relPath);
      await assertPathInsideHubDir(sourcePath, roots.agentsDir, `Agent "${relPath}"`);
      const content = await readTextIfExists(sourcePath);
      if (content === undefined) {
        continue;
      }
      const name = relPath.replace(/\.md$/i, '');
      agentMap.set(name, {
        name,
        sourceHub: 'global',
        sourcePath,
        content: content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd(),
      });
    }
  }
  return Array.from(agentMap.values());
}

async function resolveMcpServers(
  roots: AssetPoolRoots,
  declared: readonly string[] | undefined,
  unmatched: UnmatchedAssetRef[],
): Promise<Record<string, McpServerConfig>> {
  const registry = await loadMcpRegistry(roots.mcpPath);
  const names = Object.keys(registry.servers).sort(compareStrings);
  const resolved: Record<string, McpServerConfig> = {};

  if (declared === undefined) {
    for (const name of names) {
      const cfg = registry.servers[name];
      if (cfg) {
        resolved[name] = cfg;
      }
    }
    return resolved;
  }

  for (const rawRef of declared) {
    const ref = normalizeAssetRef(rawRef, 'mcp');
    const matched = hasGlob(ref)
      ? names.filter((name) => globToRegExp(ref).test(name))
      : names.filter((name) => name === ref);
    if (matched.length === 0) {
      unmatched.push({ kind: 'mcp', ref: rawRef, reason: 'no-match' });
      continue;
    }
    for (const name of matched) {
      const cfg = registry.servers[name];
      if (cfg) {
        resolved[name] = cfg;
      }
    }
  }
  return resolved;
}

/**
 * 统一资产池解析入口：从 `<root>/rules/`、`<root>/skills/`、`<root>/agents/` 与 `mcp.yaml`
 * 解析声明中的精确名称、子目录相对路径与通配符（`*` / `dir/*` / `dir/**`）。
 *
 * 确定性规则：
 * - 单条通配符内匹配结果按相对路径字典序排序；
 * - 规则列表按声明顺序追加并按源文件去重（先声明优先）；
 * - 技能/Agent/MCP 同名时后声明覆盖先声明；
 * - 空匹配不抛错，仅记录到 `unmatched` 供上层诊断（#13 接入 doctor 告警）。
 */
export async function resolveAssetPool(
  roots: AssetPoolRoots,
  declaration: AssetPoolDeclaration,
  options: AssetPoolOptions = {},
): Promise<AssetPoolResolution> {
  const layer = options.layer ?? 'global';
  const sourceLabel = options.sourceLabel ?? 'config.yaml';
  const unmatched: UnmatchedAssetRef[] = [];

  const ruleSegments = await resolveRules(roots, declaration.rules, layer, sourceLabel, unmatched);
  const skills = await resolveSkills(roots, declaration.skills, unmatched);
  const agents = await resolveAgents(roots, declaration.agents, unmatched);
  const mcpServers = await resolveMcpServers(roots, declaration.mcp, unmatched);

  return { ruleSegments, skills, agents, mcpServers, unmatched };
}

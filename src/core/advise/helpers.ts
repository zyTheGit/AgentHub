import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind, OverlayConfig, TargetId } from '../../schema/index.js';
import {
  collectProfileRules,
  type DetectedStack,
  type HubPaths,
  hubDirOf,
  loadOverlayConfig,
  normalizeHubPath,
  type ProjectTechSignals,
  type ResolvedProjectConfig,
  type ResolvedSystemConfig,
  type RuleSegment,
  resolveProfileChain,
} from '../sot/index.js';
import { hasSourceHeaderSignature, type TargetRegistry } from '../sync/index.js';
import { stripManagedBlockPreservingLines } from './content-dedup.js';
import type {
  AdviseFinding,
  RecommendedProjectConfig,
  UnregisteredOverlayAdvice,
} from './types.js';

export function targetsEqual(a: readonly TargetId[], b: readonly TargetId[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) {
    return false;
  }
  for (const item of setA) {
    if (!setB.has(item)) {
      return false;
    }
  }
  return true;
}

export function emptyDetectedStack(reason: string): DetectedStack {
  return {
    hub: 'personal',
    profile: 'personal-dev',
    confidence: 'low',
    reason,
    gitExclude: false,
    signals: {
      markers: [],
      hasPython: false,
      hasTypeScript: false,
      hasNode: false,
      hasRust: false,
      hasTauri: false,
      hasJava: false,
      hasGo: false,
      hasFrontendWeb: false,
    },
  };
}

export function pickFallbackProfile(
  hub: HubKind,
  availableProfiles: Record<HubKind, ReadonlySet<string>>,
  preferred?: string,
): string {
  const pool = availableProfiles[hub];
  if (preferred && pool.has(preferred)) {
    return preferred;
  }
  if (pool.has('personal-dev')) {
    return 'personal-dev';
  }
  const first = Array.from(pool).sort()[0];
  return first ?? preferred ?? 'personal-dev';
}

export async function resolveSimulatedConfig(
  paths: HubPaths,
  projectName: string,
  projectPath: string,
  hub: HubKind,
  profile: string,
  targets: readonly TargetId[],
  gitExclude: boolean,
  system: ResolvedSystemConfig,
): Promise<ResolvedProjectConfig> {
  const profileChain = await resolveProfileChain(paths, hub, profile);
  const ruleSegments: RuleSegment[] = [];
  for (const node of profileChain) {
    if (node.key === 'personal:global') {
      continue;
    }
    const nodeHubDir = hubDirOf(paths, node.hub);
    ruleSegments.push(
      ...(await collectProfileRules(node.dir, 'profile', node.key, node.config.rules, nodeHubDir)),
    );
  }
  return {
    projectName,
    projectPath,
    hub,
    profile,
    targets: [...targets],
    gitExclude,
    skillLinkMode: system.skillLinkMode,
    ruleSegments,
    skills: [],
    deduplicatedSkills: [],
    agents: [],
    mcpServers: {},
    deduplicatedMcpServers: [],
    inheritedSystem: {
      declaredInExtends: false,
      strippedProfileKeys: [],
      systemRuleNames: system.ruleSegments.map((s) => s.name),
      systemSkillNames: system.skills.map((s) => s.name),
      systemMcpNames: Object.keys(system.mcpServers),
    },
  };
}

export async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function listSubdirs(rootDir: string): Promise<string[]> {
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** 扫描 personal 与 company Hub 下的所有有效 Profile ID。 */
export async function listAvailableProfiles(
  paths: HubPaths,
): Promise<Record<HubKind, Set<string>>> {
  const result: Record<HubKind, Set<string>> = {
    system: new Set<string>(),
    personal: new Set<string>(),
    company: new Set<string>(),
  };

  for (const [hub, hubDir] of [
    ['system', paths.systemDir],
    ['personal', paths.personalDir],
    ['company', paths.companyDir],
  ] as const) {
    const profilesRoot = path.join(hubDir, 'profiles');
    for (const dirName of await listSubdirs(profilesRoot)) {
      if (await fileExists(path.join(profilesRoot, dirName, 'profile.yaml'))) {
        result[hub].add(dirName);
      }
    }
  }

  return result;
}

/** 扫描 Hub overlays/ 目录中存在但尚未在 machine.local.yaml 注册的项目。 */
export async function listUnregisteredOverlays(
  paths: HubPaths,
  registeredNames: ReadonlySet<string>,
): Promise<UnregisteredOverlayAdvice[]> {
  const out: UnregisteredOverlayAdvice[] = [];

  for (const [hub, hubDir] of [
    ['personal', paths.personalDir],
    ['company', paths.companyDir],
  ] as const) {
    const overlaysRoot = path.join(hubDir, 'overlays');
    for (const dirName of await listSubdirs(overlaysRoot)) {
      if (registeredNames.has(dirName)) {
        continue;
      }
      const overlayYamlPath = path.join(overlaysRoot, dirName, 'overlay.yaml');
      if (!(await fileExists(overlayYamlPath))) {
        continue;
      }
      try {
        const cfg = await loadOverlayConfig(overlayYamlPath);
        if (registeredNames.has(cfg.name)) {
          continue;
        }
        out.push({
          name: cfg.name,
          hub,
          overlayPath: normalizeHubPath(path.join(overlaysRoot, dirName)),
          profile: cfg.profile,
          ...(cfg.targets ? { targets: [...cfg.targets] } : {}),
          ...(cfg.git_exclude !== undefined ? { gitExclude: cfg.git_exclude } : {}),
        });
      } catch {
        // 格式异常的 overlay.yaml 不阻塞整体预检
      }
    }
  }

  return out;
}

/** 读取项目目录内由人工编写（非 AgentHub 托管生成）的规则文档，剥离托管块且保留行号。 */
export async function collectHandwrittenProjectDocs(
  projectPath: string,
  registry: TargetRegistry,
  targetIds: readonly TargetId[],
): Promise<Array<{ label: string; content: string }>> {
  const docs: Array<{ label: string; content: string }> = [];

  const agentsRaw = await readTextIfExists(path.join(projectPath, 'AGENTS.md'));
  if (agentsRaw !== undefined) {
    const stripped = stripManagedBlockPreservingLines(agentsRaw);
    if (stripped.trim() !== '') {
      docs.push({ label: '手写 AGENTS.md', content: stripped });
    }
  }

  const claudeRaw = await readTextIfExists(path.join(projectPath, 'CLAUDE.md'));
  if (claudeRaw !== undefined) {
    const stripped = stripManagedBlockPreservingLines(claudeRaw).replace(
      /^[ \t]*@AGENTS\.md[ \t]*$/gm,
      '',
    );
    if (stripped.trim() !== '') {
      docs.push({ label: '手写 CLAUDE.md', content: stripped });
    }
  }

  const ruleDirs = new Set<string>(['.agents/rules', '.qoder/rules']);
  for (const desc of registry.resolveMany(targetIds)) {
    if (desc.project.rules.scopedDir) {
      ruleDirs.add(desc.project.rules.scopedDir);
    }
    for (const legacyDir of desc.project.rules.legacyRulesDirs ?? []) {
      ruleDirs.add(legacyDir);
    }
  }

  for (const relDir of Array.from(ruleDirs).sort()) {
    const absDir = path.join(projectPath, relDir);
    try {
      const entries = await readdir(absDir, { withFileTypes: true });
      for (const entry of entries
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const filePath = path.join(absDir, entry.name);
        if (await hasSourceHeaderSignature(filePath)) {
          continue;
        }
        const raw = await readTextIfExists(filePath);
        if (!raw || raw.trim() === '') {
          continue;
        }
        const isManagedModular = raw
          .split(/\r?\n/, 25)
          .some((line) => /^<!--\s*Source:\s*[^>]+-->$/.test(line.trim()));
        if (isManagedModular) {
          continue;
        }
        docs.push({ label: `手写 ${relDir}/${entry.name}`, content: raw });
      }
    } catch {
      // 目录不存在时跳过
    }
  }

  return docs;
}

interface TechRuleCheckSpec {
  readonly pattern: RegExp;
  readonly techLabel: string;
  readonly matches: (signals: ProjectTechSignals) => boolean;
}

const TECH_RULE_CHECKS: readonly TechRuleCheckSpec[] = [
  {
    pattern: /\b(python|pytest|uv)\b|python-uv/i,
    techLabel: 'Python (pyproject.toml / *.py)',
    matches: (s) => s.hasPython,
  },
  {
    pattern: /ts-node|typescript|\bbiome\b|\bvitest\b/i,
    techLabel: 'TypeScript / Node.js',
    matches: (s) => s.hasTypeScript || s.hasNode,
  },
  {
    pattern: /rust-tauri|\brust\b|\btauri\b/i,
    techLabel: 'Rust / Tauri',
    matches: (s) => s.hasRust || s.hasTauri,
  },
  {
    pattern: /java|springboot|spring-boot|\bmaven\b|\bmybatis\b/i,
    techLabel: 'Java / Maven',
    matches: (s) => s.hasJava,
  },
  {
    pattern: /\bgolang\b|\bgo-mod\b/i,
    techLabel: 'Go',
    matches: (s) => s.hasGo,
  },
  {
    pattern: /\bvue\b|\breact\b|\bnextjs\b|\bfrontend\b/i,
    techLabel: '前端 Web',
    matches: (s) => s.hasFrontendWeb,
  },
];

/** 检查 Always-On 规则中是否存在明显与本项目真实技术栈无关的语言规范。 */
export function findIrrelevantAlwaysOnRules(
  segments: readonly RuleSegment[],
  signals: ProjectTechSignals,
): AdviseFinding[] {
  const findings: AdviseFinding[] = [];

  for (const seg of segments) {
    if (seg.layer !== 'profile' || seg.activation === 'scoped') {
      continue;
    }
    const firstHeading = /^#\s+(.+)$/m.exec(seg.content)?.[1] ?? '';
    const probe = `${seg.name} ${firstHeading}`;

    for (const spec of TECH_RULE_CHECKS) {
      if (spec.pattern.test(probe) && !spec.matches(signals)) {
        findings.push({
          severity: 'suggest',
          code: 'IRRELEVANT_ALWAYS_ON_RULE',
          message: `常驻规则 "${seg.name}"（来自 ${seg.source}）面向 ${spec.techLabel}，但当前项目未检测到相关技术栈特征`,
          suggestion: `建议为 "${seg.name}" 添加 YAML frontmatter（activation: scoped + globs），或切换更贴合的 Profile`,
        });
        break;
      }
    }
  }

  return findings;
}

/** 生成可直接粘贴进 machine.local.yaml 的项目绑定 YAML 片段。 */
export function buildSuggestedBindingYaml(
  projectName: string,
  rec: RecommendedProjectConfig,
  projectPath: string,
): string {
  return stringifyYaml({
    projects: {
      [projectName]: {
        hub: rec.hub,
        path: normalizeHubPath(projectPath),
        profile: rec.profile,
        targets: [...rec.targets],
        git_exclude: rec.gitExclude,
      },
    },
  }).trimEnd();
}

/** 生成推荐的 overlay.yaml 片段。 */
export function buildSuggestedOverlayYaml(
  projectName: string,
  rec: RecommendedProjectConfig,
  existingExtraMcp: readonly string[],
): string {
  const doc: OverlayConfig = {
    name: projectName,
    hub: rec.hub,
    profile: rec.profile,
    targets: [...rec.targets],
    ...(rec.extraSkills?.length ? { extra_skills: [...rec.extraSkills] } : {}),
    ...(existingExtraMcp.length ? { extra_mcp: [...existingExtraMcp] } : {}),
    git_exclude: rec.gitExclude,
  };
  return stringifyYaml(doc).trimEnd();
}

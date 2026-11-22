import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { pathIdentityKey } from '../../infra/fsutil.js';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import type {
  ResolvedAgentRef,
  ResolvedProjectConfig,
  ResolvedSystemConfig,
  RuleSegment,
} from '../sot/resolver.js';
import { createTargetRegistry, type TargetRegistry } from './target-registry.js';
import type { ProjectedFile, SyncNotice } from './types.js';

export interface ProjectProjectionPlan {
  readonly files: ProjectedFile[];
  readonly notices: SyncNotice[];
  readonly alwaysOnBody: string;
}

function sanitizeRuleFileName(seq: number, rawName: string, ext = '.md'): string {
  const prefix = String(seq).padStart(2, '0');
  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  const base = rawName
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const safeBase = base === '' ? 'rule' : base;
  return `${prefix}-${safeBase}${cleanExt}`;
}

function buildAgentsMarkdownBody(
  resolved: ResolvedProjectConfig,
  alwaysSegments: readonly RuleSegment[],
): string {
  const lines: string[] = [
    `# AgentHub Managed Rules (${resolved.projectName})`,
    '',
    `- Hub: \`${resolved.hub}\``,
    `- Profile: \`${resolved.profile}\``,
  ];

  if (resolved.skills.length > 0) {
    lines.push(`- Skills: ${resolved.skills.map((s) => `\`${s.name}\``).join(', ')}`);
  }

  for (const seg of alwaysSegments) {
    lines.push('');
    lines.push(`## [${seg.layer}] ${seg.name} (${seg.source})`);
    lines.push('');
    lines.push(seg.content);
  }

  return lines.join('\n');
}

/** 构造系统级（Layer 0 / User Scope）规则正文。 */
export function buildSystemRulesMarkdownBody(system: ResolvedSystemConfig): string {
  const lines: string[] = [
    '# AgentHub System Rules (Layer 0)',
    '',
    `- Hub: \`${system.hub}\``,
    '- Scope: `system`',
  ];

  if (system.skills.length > 0) {
    lines.push(`- Skills: ${system.skills.map((s) => `\`${s.name}\``).join(', ')}`);
  }

  lines.push(
    '',
    '## 层级冲突裁决（System vs Project）',
    '- **不可覆盖红线（System 优先）**：凭据/内网信息禁明文硬编码、禁止擅自 `git commit/push`、高危/破坏性操作前须确认，在任何项目中均不可被降级。',
    '- **可覆盖约定（Project 优先）**：除上述红线外，语言、编码风格、换行、目录结构、构建与测试规范若与当前项目级 `AGENTS.md` / `overlay.md` / 条件规则冲突，一律以**项目级规则**为准。',
  );

  for (const seg of system.ruleSegments) {
    lines.push('');
    lines.push(`## [${seg.layer}] ${seg.name} (${seg.source})`);
    lines.push('');
    lines.push(seg.content);
  }

  return lines.join('\n');
}

/** 构造 AGY 系统级独占插件的 `plugin.json` 内容。 */
export function buildAgyGlobalPluginManifest(pluginId = 'agenthub-global'): string {
  return `${JSON.stringify(
    {
      name: pluginId,
      description: 'AgentHub Layer 0 System Rules (managed by ahub)',
    },
    null,
    2,
  )}\n`;
}

function formatRuleFileContent(seg: RuleSegment): string {
  const marker = `<!-- Source: ${seg.layer}:${seg.source}/${seg.name} -->`;
  const raw = seg.rawContent ?? seg.content;
  const fmMatch = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(raw);
  if (fmMatch) {
    const fm = fmMatch[0].trimEnd();
    const rest = raw.slice(fmMatch[0].length).replace(/^\n+/, '');
    return `${fm}\n\n${marker}\n\n${rest}\n`;
  }
  return `${marker}\n\n${seg.content}\n`;
}

function buildTraeProjectRulesBody(
  resolved: ResolvedProjectConfig,
  ruleFileNames: string[],
): string {
  const lines: string[] = [
    `# Project Rules (${resolved.projectName})`,
    '',
    'See `AGENTS.md` for the unified project specification.',
  ];

  if (ruleFileNames.length > 0) {
    lines.push('', '## Modular Rules');
    for (const fileName of ruleFileNames) {
      lines.push(`- \`.trae/rules/${fileName}\``);
    }
  }

  if (resolved.skills.length > 0) {
    lines.push('', '## Available Skills');
    for (const skill of resolved.skills) {
      lines.push(`- \`${skill.name}\``);
    }
  }

  return lines.join('\n');
}

/** 判定 Agent 源文件 YAML frontmatter 是否显式声明 `subagent:` 字段（AGY Phase 1 条件直通）。 */
export function hasSubagentFrontmatter(content: string): boolean {
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match || match[1] === undefined) {
    return false;
  }
  try {
    const parsed: unknown = parseYaml(match[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.hasOwn(parsed as Record<string, unknown>, 'subagent');
    }
  } catch {
    // 容错回退到行首键名匹配
  }
  return /^[ \t]*subagent[ \t]*:/m.test(match[1]);
}

function pushUniqueFile(
  out: ProjectedFile[],
  seenPaths: Set<string>,
  file: ProjectedFile,
): boolean {
  const key = pathIdentityKey(file.filePath);
  if (seenPaths.has(key)) {
    return false;
  }
  seenPaths.add(key);
  out.push(file);
  return true;
}

function pushModularRules(
  out: ProjectedFile[],
  seenPaths: Set<string>,
  projectPath: string,
  target: TargetId,
  relDir: string,
  segments: readonly RuleSegment[],
  ext = '.md',
): string[] {
  const fileNames: string[] = [];
  const cleanDir = relDir.replaceAll('\\', '/').replace(/\/+$/, '');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const fileName = sanitizeRuleFileName(i + 1, seg.name, ext);
    const relativePath = `${cleanDir}/${fileName}`;
    fileNames.push(fileName);
    pushUniqueFile(out, seenPaths, {
      filePath: path.join(projectPath, relativePath),
      relativePath,
      strategy: 'overwrite',
      content: formatRuleFileContent(seg),
      target,
      kind: 'rule',
    });
  }
  return fileNames;
}

function pushProjectAgents(
  out: ProjectedFile[],
  seenPaths: Set<string>,
  notices: SyncNotice[],
  projectPath: string,
  target: TargetId,
  agents: readonly ResolvedAgentRef[],
  relDir: string,
  mode: 'direct' | 'conditional-subagent',
  reservedNames?: readonly string[],
): void {
  const cleanDir = relDir.replaceAll('\\', '/').replace(/\/+$/, '');
  const reservedSet = new Set((reservedNames ?? []).map((n) => n.toLowerCase()));

  for (const agent of agents) {
    const baseName = agent.name.replace(/\.md$/i, '');
    if (reservedSet.has(baseName.toLowerCase())) {
      notices.push({
        level: 'warn',
        code: 'AGENT_RESERVED_NAME',
        message: `跳过 ${target} Agent "${agent.name}"：与内置保留 Agent 名称冲突`,
        filePath: agent.sourcePath,
      });
      continue;
    }

    if (mode === 'conditional-subagent' && !hasSubagentFrontmatter(agent.content)) {
      notices.push({
        level: 'info',
        code: 'AGY_AGENT_SKIPPED',
        message: `跳过 ${target} Agent "${agent.name}"：源文件 frontmatter 未显式包含 subagent:（Phase 1 条件直通）`,
        filePath: agent.sourcePath,
      });
      continue;
    }

    const fileName = agent.name.endsWith('.md') ? agent.name : `${agent.name}.md`;
    const relativePath = `${cleanDir}/${fileName}`;
    pushUniqueFile(out, seenPaths, {
      filePath: path.join(projectPath, relativePath),
      relativePath,
      strategy: 'overwrite',
      content: `${agent.content}\n`,
      target,
      kind: 'agent',
    });
  }
}

/**
 * 基于统一 TargetRegistry 生成项目级规则与 Agent 投影计划：
 * - Always-On 单槽位：原生读 AGENTS.md 的客户端仅写入 `<project>/AGENTS.md` 托管块；
 * - 模块化 rules/ 目录仅写入 `activation === 'scoped'` 的条件规则；
 * - AGY 项目级 Agents 实现 Phase 1 条件直通（含 `subagent:` frontmatter 时投影，否则跳过记 info）。
 */
export function planProjectProjections(
  resolved: ResolvedProjectConfig,
  registry: TargetRegistry,
): ProjectProjectionPlan {
  const files: ProjectedFile[] = [];
  const notices: SyncNotice[] = [];
  const seenPaths = new Set<string>();
  const descriptors = registry.resolveMany(resolved.targets);

  const alwaysSegments = resolved.ruleSegments.filter((s) => s.activation !== 'scoped');
  const scopedSegments = resolved.ruleSegments.filter((s) => s.activation === 'scoped');
  const alwaysOnBody = buildAgentsMarkdownBody(resolved, alwaysSegments);

  // 1. 共享主规则文件 AGENTS.md（Always-On 单槽位托管块）
  pushUniqueFile(files, seenPaths, {
    filePath: path.join(resolved.projectPath, 'AGENTS.md'),
    relativePath: 'AGENTS.md',
    strategy: 'managed-block',
    content: alwaysOnBody,
    target: 'shared',
    kind: 'rule',
  });

  // 2. 按 TargetRegistry 声明式能力遍历各端投影
  for (const desc of descriptors) {
    const { rules, agents } = desc.project;

    if (rules.thinShellFile) {
      pushUniqueFile(files, seenPaths, {
        filePath: path.join(resolved.projectPath, rules.thinShellFile),
        relativePath: rules.thinShellFile,
        strategy: 'managed-block',
        content: '@AGENTS.md',
        target: desc.id,
        kind: 'rule',
      });
    }

    switch (rules.alwaysOnMode) {
      case 'agents-md-only': {
        if (rules.scopedDir && scopedSegments.length > 0) {
          pushModularRules(
            files,
            seenPaths,
            resolved.projectPath,
            desc.id,
            rules.scopedDir,
            scopedSegments,
            rules.scopedExt ?? '.md',
          );
        }
        break;
      }

      case 'single-file': {
        if (rules.singleFile) {
          pushUniqueFile(files, seenPaths, {
            filePath: path.join(resolved.projectPath, rules.singleFile),
            relativePath: rules.singleFile,
            strategy: 'managed-block',
            content: alwaysOnBody,
            target: desc.id,
            kind: 'rule',
          });
        }
        if (rules.scopedDir && scopedSegments.length > 0) {
          pushModularRules(
            files,
            seenPaths,
            resolved.projectPath,
            desc.id,
            rules.scopedDir,
            scopedSegments,
            rules.scopedExt ?? '.md',
          );
        }
        break;
      }

      case 'trae-modular': {
        const ruleFileNames = rules.scopedDir
          ? pushModularRules(
              files,
              seenPaths,
              resolved.projectPath,
              desc.id,
              rules.scopedDir,
              resolved.ruleSegments,
              rules.scopedExt ?? '.md',
            )
          : [];
        if (rules.singleFile) {
          pushUniqueFile(files, seenPaths, {
            filePath: path.join(resolved.projectPath, rules.singleFile),
            relativePath: rules.singleFile,
            strategy: 'managed-block',
            content: buildTraeProjectRulesBody(resolved, ruleFileNames),
            target: desc.id,
            kind: 'rule',
          });
        }
        break;
      }

      case 'modular': {
        if (rules.scopedDir) {
          pushModularRules(
            files,
            seenPaths,
            resolved.projectPath,
            desc.id,
            rules.scopedDir,
            resolved.ruleSegments,
            rules.scopedExt ?? '.md',
          );
        }
        break;
      }
    }

    if (agents && resolved.agents.length > 0) {
      pushProjectAgents(
        files,
        seenPaths,
        notices,
        resolved.projectPath,
        desc.id,
        resolved.agents,
        agents.dir,
        agents.mode,
        agents.reservedNames,
      );
    }
  }

  return { files, notices, alwaysOnBody };
}

/**
 * 根据项目配置生成各目标端规则与角色投影文件清单（向后兼容便捷入口）。
 */
export function buildProjectFiles(
  resolved: ResolvedProjectConfig,
  customTargets?: Record<string, CustomTargetDefinition>,
): ProjectedFile[] {
  const registry = createTargetRegistry({ customTargets });
  return planProjectProjections(resolved, registry).files;
}

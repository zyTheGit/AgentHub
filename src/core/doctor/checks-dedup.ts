import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { ProjectBinding, TargetId } from '../../schema/index.js';
import { loadCustomTargets } from '../sot/loader.js';
import { resolveProject, resolveSystem } from '../sot/resolver.js';
import {
  createTargetRegistry,
  hasSourceHeaderSignature,
  type TargetRegistry,
} from '../sync/index.js';
import type { DoctorIssue } from './checks.js';
import { isDir } from './checks-budget.js';
import {
  DEFAULT_DUPLICATE_THRESHOLD,
  detectDuplicateSections,
  extractMarkdownSections,
  stripManagedBlockPreservingLines,
  type TextSection,
} from './content-dedup.js';

async function collectHandwrittenProjectDocs(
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

/**
 * 跨层与跨文件 3-gram 相似度重复提示词检测（System / Profile / Overlay / 手写文档）。
 */
export async function checkDuplicateRuleContent(
  homeDir: string,
  projects: Record<string, ProjectBinding>,
  userHomeDir?: string,
  opts: { readonly threshold?: number; readonly maxHitsPerProject?: number } = {},
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({
    customTargets: customTargets.targets,
    userHomeDir,
  });

  const systemSections: TextSection[] = [];
  try {
    const sys = await resolveSystem(homeDir);
    for (const seg of sys.ruleSegments) {
      systemSections.push(
        ...extractMarkdownSections(seg.rawContent ?? seg.content, 'system', `[System] ${seg.name}`),
      );
    }
  } catch {
    // 系统级解析失败由 checkSystemProjection 暴露
  }

  for (const [name, binding] of Object.entries(projects)) {
    if (!binding.path || !(await isDir(binding.path))) {
      continue;
    }

    const projectSections: TextSection[] = [...systemSections];
    let effectiveTargets: readonly TargetId[] = binding.targets;

    try {
      const resolved = await resolveProject(homeDir, name);
      effectiveTargets = resolved.targets;
      for (const seg of resolved.ruleSegments) {
        const bucket = seg.layer === 'overlay' ? 'overlay' : 'profile';
        const label =
          bucket === 'overlay' ? '[Overlay] overlay.md' : `[Profile:${seg.source}] ${seg.name}`;
        projectSections.push(
          ...extractMarkdownSections(seg.rawContent ?? seg.content, bucket, label),
        );
      }
    } catch {
      // 项目解析失败时仍检查手写文档与系统级之间的重复
    }

    const handwrittenDocs = await collectHandwrittenProjectDocs(
      binding.path,
      registry,
      effectiveTargets,
    );
    for (const doc of handwrittenDocs) {
      projectSections.push(...extractMarkdownSections(doc.content, 'handwritten', doc.label));
    }

    const hits = detectDuplicateSections(projectSections, {
      threshold: opts.threshold ?? DEFAULT_DUPLICATE_THRESHOLD,
      maxHits: opts.maxHitsPerProject ?? 20,
    });

    for (const hit of hits) {
      issues.push({
        level: 'warn',
        code: 'DUPLICATE_RULE_CONTENT',
        project: name,
        message: `疑似重复提示词（相似度 ${(hit.similarity * 100).toFixed(0)}%）：${hit.leftSource} (${hit.leftLines}) ↔ ${hit.rightSource} (${hit.rightLines})`,
        hint: hit.recommendation,
      });
    }
  }

  return issues;
}

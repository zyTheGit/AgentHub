import { stringify as stringifyYaml } from 'yaml';
import type { TargetId } from '../../schema/index.js';
import type { RuleSegment } from '../sot/resolver.js';

function formatPassthroughRuleContent(seg: RuleSegment): string {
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

function buildTranspiledFrontmatter(
  effectiveTarget: string,
  seg: RuleSegment,
): Record<string, unknown> | undefined {
  const { globs, description, manual } = seg.trigger;
  const hasGlobs = Boolean(globs && globs.length > 0);
  const joinedGlobs = hasGlobs ? globs?.join(', ') : undefined;

  switch (effectiveTarget) {
    case 'cursor':
      return {
        ...(description !== undefined ? { description } : {}),
        ...(joinedGlobs !== undefined ? { globs: joinedGlobs } : {}),
        alwaysApply: false,
      };

    case 'copilot':
      return hasGlobs && globs ? { applyTo: globs.join(',') } : {};

    case 'windsurf':
      return {
        trigger: hasGlobs ? 'glob' : manual ? 'manual' : 'glob',
        ...(joinedGlobs !== undefined ? { globs: joinedGlobs } : {}),
      };

    case 'claude':
    case 'cline':
      return hasGlobs && globs ? { paths: [...globs] } : {};

    default:
      return undefined;
  }
}

/**
 * 将 SoT 条件规则（globs / description / manual）转译为目标客户端原生 frontmatter 格式。
 */
export function formatScopedRuleContent(
  targetId: TargetId,
  seg: RuleSegment,
  extendsFrom?: TargetId,
): string {
  const effectiveTarget = extendsFrom ?? targetId;
  const frontmatter = buildTranspiledFrontmatter(effectiveTarget, seg);
  if (frontmatter === undefined) {
    return formatPassthroughRuleContent(seg);
  }

  const marker = `<!-- Source: ${seg.layer}:${seg.source}/${seg.name} -->`;
  const keys = Object.keys(frontmatter);
  if (keys.length === 0) {
    return `${marker}\n\n${seg.content}\n`;
  }

  const yamlBlock = stringifyYaml(frontmatter).trimEnd();
  return `---\n${yamlBlock}\n---\n\n${marker}\n\n${seg.content}\n`;
}

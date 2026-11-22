import { trigramJaccard } from '../learn/scoring.js';
import { extractManagedBlock, normalizeLf } from '../markers.js';
import type { DuplicateSectionHit, RuleBucket, TextSection } from './types.js';

export const DEFAULT_DUPLICATE_THRESHOLD = 0.62;
const DEFAULT_MAX_DUPLICATES = 20;
const MIN_EFFECTIVE_CHARS = 24;
const SPLIT_BLOCK_CHAR_THRESHOLD = 160;

const BUCKET_PRIORITY: Readonly<Record<RuleBucket, number>> = {
  system: 0,
  profile: 1,
  overlay: 2,
  handwritten: 3,
};

/**
 * 剥离 `<!-- BEGIN AGENTHUB -->...<!-- END AGENTHUB -->` 托管块正文但保留精确换行符数，
 * 确保后续手写段落保持原始行号且绝不把托管块自身误判为重复。
 */
export function stripManagedBlockPreservingLines(content: string): string {
  const normalized = normalizeLf(content);
  const block = extractManagedBlock(normalized);
  if (!block.found) {
    return normalized;
  }
  const managedSlice = normalized.slice(
    block.before.length,
    normalized.length - block.after.length,
  );
  return `${block.before}${managedSlice.replace(/[^\n]/g, '')}${block.after}`;
}

function stripFrontmatterPreservingLines(text: string): string {
  const normalized = normalizeLf(text);
  const fmMatch = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!fmMatch) {
    return normalized;
  }
  const matched = fmMatch[0];
  return `${matched.replace(/[^\n]/g, '')}${normalized.slice(matched.length)}`;
}

function stripHtmlCommentsPreservingLines(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
}

function effectiveCharCount(text: string): number {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    .replace(/[`*_~>\s]/g, '').length;
}

function makePreview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= 80 ? oneLine : `${oneLine.slice(0, 77)}...`;
}

function buildSection(
  bucket: RuleBucket,
  sourceLabel: string,
  heading: string,
  lines: readonly string[],
  startIdx: number,
  endIdx: number,
): TextSection | undefined {
  let lo = startIdx;
  let hi = endIdx;
  while (lo <= hi && (lines[lo] ?? '').trim() === '') {
    lo += 1;
  }
  while (hi >= lo && (lines[hi] ?? '').trim() === '') {
    hi -= 1;
  }
  if (lo > hi) {
    return undefined;
  }
  const rawSlice = lines
    .slice(lo, hi + 1)
    .join('\n')
    .trim();
  if (effectiveCharCount(rawSlice) < MIN_EFFECTIVE_CHARS) {
    return undefined;
  }
  return {
    bucket,
    sourceLabel,
    heading,
    lineStart: lo + 1,
    lineEnd: hi + 1,
    text: rawSlice,
    preview: makePreview(rawSlice),
  };
}

function splitSubBlocks(
  bucket: RuleBucket,
  sourceLabel: string,
  heading: string,
  lines: readonly string[],
  rangeStart: number,
  rangeEnd: number,
): TextSection[] {
  const whole = buildSection(bucket, sourceLabel, heading, lines, rangeStart, rangeEnd);
  if (!whole) {
    return [];
  }

  const bulletStarts: number[] = [];
  let inFence = false;
  for (let i = rangeStart; i <= rangeEnd; i += 1) {
    const line = lines[i] ?? '';
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^(?:[-*+]\s+|\d+\.\s+)/.test(line)) {
      bulletStarts.push(i);
    }
  }

  const results: TextSection[] = [];
  if (
    bulletStarts.length >= 2 ||
    (whole.text.length > SPLIT_BLOCK_CHAR_THRESHOLD && bulletStarts.length >= 1)
  ) {
    for (let b = 0; b < bulletStarts.length; b += 1) {
      const s = bulletStarts[b];
      if (s === undefined) {
        continue;
      }
      const next = bulletStarts[b + 1];
      const e = next !== undefined ? next - 1 : rangeEnd;
      const itemSec = buildSection(bucket, sourceLabel, heading, lines, s, e);
      if (itemSec) {
        results.push(itemSec);
      }
    }
    if (results.length > 0) {
      return results;
    }
  }

  if (whole.text.length > SPLIT_BLOCK_CHAR_THRESHOLD) {
    let paraStart = rangeStart;
    let fence = false;
    for (let i = rangeStart; i <= rangeEnd; i += 1) {
      const line = lines[i] ?? '';
      if (/^[ \t]*```/.test(line)) {
        fence = !fence;
      }
      if (!fence && line.trim() === '') {
        const para = buildSection(bucket, sourceLabel, heading, lines, paraStart, i - 1);
        if (para) {
          results.push(para);
        }
        paraStart = i + 1;
      }
    }
    const tail = buildSection(bucket, sourceLabel, heading, lines, paraStart, rangeEnd);
    if (tail) {
      results.push(tail);
    }
    if (results.length > 0) {
      return results;
    }
  }

  return [whole];
}

/**
 * 将 Markdown 文档按标题/条目切分为带行号和来源标签的段落列表（剥离 frontmatter 与注释）。
 */
export function extractMarkdownSections(
  text: string,
  bucket: RuleBucket,
  sourceLabel: string,
): TextSection[] {
  const cleaned = stripHtmlCommentsPreservingLines(stripFrontmatterPreservingLines(text));
  const lines = cleaned.split('\n');

  const blocks: Array<{ heading: string; start: number; end: number }> = [];
  let currentHeading = '(正文)';
  let bodyStart = 0;
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
      if (headingMatch?.[2]) {
        if (i - 1 >= bodyStart) {
          blocks.push({ heading: currentHeading, start: bodyStart, end: i - 1 });
        }
        currentHeading = headingMatch[2].trim();
        bodyStart = i + 1;
      }
    }
  }

  if (lines.length - 1 >= bodyStart) {
    blocks.push({ heading: currentHeading, start: bodyStart, end: lines.length - 1 });
  }

  const sections: TextSection[] = [];
  for (const blk of blocks) {
    sections.push(...splitSubBlocks(bucket, sourceLabel, blk.heading, lines, blk.start, blk.end));
  }
  return sections;
}

function buildDuplicateRecommendation(left: TextSection, right: TextSection): string {
  if (left.bucket === 'system' && right.bucket === 'handwritten') {
    return `保留系统级规则 ${left.sourceLabel}，建议删减 ${right.sourceLabel} 第 ${right.lineStart}-${right.lineEnd} 行重复表述`;
  }
  if (left.bucket === 'system' && (right.bucket === 'profile' || right.bucket === 'overlay')) {
    return `系统级 ${left.sourceLabel} 已覆盖该约束，建议从 ${right.sourceLabel} 第 ${right.lineStart}-${right.lineEnd} 行移除重复内容`;
  }
  if (left.bucket === 'profile' && right.bucket === 'overlay') {
    return `Profile 规则 ${left.sourceLabel} 已定义，建议精简 ${right.sourceLabel} 第 ${right.lineStart}-${right.lineEnd} 行避免叠床架屋`;
  }
  if (left.bucket === 'profile' && right.bucket === 'handwritten') {
    return `Profile 规则 ${left.sourceLabel} 已纳管，建议精简 ${right.sourceLabel} 第 ${right.lineStart}-${right.lineEnd} 行`;
  }
  return `建议对比保留权威层 ${left.sourceLabel}，裁剪 ${right.sourceLabel} 第 ${right.lineStart}-${right.lineEnd} 行重复段落`;
}

/**
 * 跨层比对段落 3-gram Jaccard 相似度：仅跨不同 bucket 比对，按 (leftSource, rightSource) 取最高分降序返回。
 */
export function detectDuplicateSections(
  sections: readonly TextSection[],
  opts: { readonly threshold?: number; readonly maxHits?: number } = {},
): DuplicateSectionHit[] {
  const threshold = opts.threshold ?? DEFAULT_DUPLICATE_THRESHOLD;
  const maxHits = opts.maxHits ?? DEFAULT_MAX_DUPLICATES;

  const bestByPair = new Map<string, DuplicateSectionHit>();
  for (let i = 0; i < sections.length; i += 1) {
    const a = sections[i];
    if (!a) {
      continue;
    }
    for (let j = i + 1; j < sections.length; j += 1) {
      const b = sections[j];
      if (!b || a.bucket === b.bucket || a.sourceLabel === b.sourceLabel) {
        continue;
      }
      const similarity = Math.round(trigramJaccard(a.text, b.text) * 1000) / 1000;
      if (similarity < threshold) {
        continue;
      }

      const [left, right] =
        BUCKET_PRIORITY[a.bucket] <= BUCKET_PRIORITY[b.bucket] ? [a, b] : [b, a];
      const pairKey = `${left.sourceLabel}::${right.sourceLabel}`;
      const existing = bestByPair.get(pairKey);
      if (existing && existing.similarity >= similarity) {
        continue;
      }

      bestByPair.set(pairKey, {
        similarity,
        leftBucket: left.bucket,
        leftSource: left.sourceLabel,
        leftHeading: left.heading,
        leftLines: `L${left.lineStart}-L${left.lineEnd}`,
        leftPreview: left.preview,
        rightBucket: right.bucket,
        rightSource: right.sourceLabel,
        rightHeading: right.heading,
        rightLines: `L${right.lineStart}-L${right.lineEnd}`,
        rightPreview: right.preview,
        recommendation: buildDuplicateRecommendation(left, right),
      });
    }
  }

  return Array.from(bestByPair.values())
    .sort((x, y) => y.similarity - x.similarity)
    .slice(0, maxHits);
}

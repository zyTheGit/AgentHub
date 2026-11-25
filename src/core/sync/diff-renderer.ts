import { normalizeLf, readTextIfExists } from '../../infra/fsutil.js';
import type { PreparedWrite } from './sync-helpers.js';

export interface FileDiffEntry {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly status: 'added' | 'modified' | 'deleted';
  readonly unifiedDiff: string;
}

export interface ComputeUnifiedDiffOptions {
  readonly existed?: boolean;
  readonly deleted?: boolean;
  readonly contextLines?: number;
}

export interface ExtraDiffPair {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly existed: boolean;
  readonly deleted?: boolean;
}

interface DiffOp {
  readonly type: 'equal' | 'delete' | 'insert';
  readonly line: string;
}

function splitLines(text: string): string[] {
  const normalized = normalizeLf(text);
  if (normalized === '') {
    return [];
  }
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** 计算两段行数组的最简编辑序列（跳过公共前后缀后对中间段做 LCS DP）。 */
function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    ops.push({ type: 'equal', line: oldLines[i] ?? '' });
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);
  const m = midOld.length;
  const n = midNew.length;

  if (m === 0 && n > 0) {
    for (const line of midNew) {
      ops.push({ type: 'insert', line });
    }
  } else if (n === 0 && m > 0) {
    for (const line of midOld) {
      ops.push({ type: 'delete', line });
    }
  } else if (m > 0 && n > 0) {
    // 若中间段过大则退化为整块替换以保证 O(N) 性能
    if (m * n > 2_000_000) {
      for (const line of midOld) {
        ops.push({ type: 'delete', line });
      }
      for (const line of midNew) {
        ops.push({ type: 'insert', line });
      }
    } else {
      const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
      for (let i = m - 1; i >= 0; i -= 1) {
        const row = dp[i];
        const nextRow = dp[i + 1];
        if (!row || !nextRow) {
          continue;
        }
        for (let j = n - 1; j >= 0; j -= 1) {
          if (midOld[i] === midNew[j]) {
            row[j] = (nextRow[j + 1] ?? 0) + 1;
          } else {
            row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midOld[i] === midNew[j]) {
          ops.push({ type: 'equal', line: midOld[i] ?? '' });
          i += 1;
          j += 1;
        } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
          ops.push({ type: 'delete', line: midOld[i] ?? '' });
          i += 1;
        } else {
          ops.push({ type: 'insert', line: midNew[j] ?? '' });
          j += 1;
        }
      }
      while (i < m) {
        ops.push({ type: 'delete', line: midOld[i] ?? '' });
        i += 1;
      }
      while (j < n) {
        ops.push({ type: 'insert', line: midNew[j] ?? '' });
        j += 1;
      }
    }
  }

  for (let i = oldLines.length - suffixLen; i < oldLines.length; i += 1) {
    ops.push({ type: 'equal', line: oldLines[i] ?? '' });
  }
  return ops;
}

/** 在内存中生成标准 Unified Diff 文本。 */
export function computeUnifiedDiff(
  displayPath: string,
  beforeText: string,
  afterText: string,
  opts: ComputeUnifiedDiffOptions = {},
): string {
  const existed = opts.existed ?? true;
  const deleted = opts.deleted ?? false;
  const contextLines = opts.contextLines ?? 3;
  const cleanPath = displayPath.replaceAll('\\', '/');

  const oldLines = existed ? splitLines(beforeText) : [];
  const newLines = deleted ? [] : splitLines(afterText);
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.type !== 'equal') {
      changeIndices.push(idx);
    }
  }

  const fromLabel = existed ? `a/${cleanPath}` : '/dev/null';
  const toLabel = deleted ? '/dev/null' : `b/${cleanPath}`;

  if (changeIndices.length === 0) {
    return '';
  }

  // 合并相邻或重叠上下文的 hunk 区间
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  // 预计算每个 op 对应的旧/新行号（1-based）
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let oLine = 1;
  let nLine = 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineAt.push(oLine);
    newLineAt.push(nLine);
    const op = ops[i];
    if (op?.type === 'equal') {
      oLine += 1;
      nLine += 1;
    } else if (op?.type === 'delete') {
      oLine += 1;
    } else {
      nLine += 1;
    }
  }

  const out: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let i = range.start; i <= range.end; i += 1) {
      const op = ops[i];
      if (!op) {
        continue;
      }
      if (op.type === 'equal') {
        oldCount += 1;
        newCount += 1;
        hunkBody.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount += 1;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkBody.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : (oldLineAt[range.start] ?? 1);
    const newStart = newCount === 0 ? 0 : (newLineAt[range.start] ?? 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...hunkBody);
  }

  return `${out.join('\n')}\n`;
}

/** 为 TTY 输出着色 Unified Diff（非 TTY 或 NO_COLOR 时原样返回）。 */
export function renderUnifiedDiffColored(unifiedDiff: string): string {
  const isColorSupported = Boolean(
    process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb',
  );
  if (!isColorSupported || !unifiedDiff) {
    return unifiedDiff;
  }
  return unifiedDiff
    .split('\n')
    .map((line) => {
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        return `\u001B[1m${line}\u001B[0m`;
      }
      if (line.startsWith('@@ ')) {
        return `\u001B[36m${line}\u001B[0m`;
      }
      if (line.startsWith('+')) {
        return `\u001B[32m${line}\u001B[0m`;
      }
      if (line.startsWith('-')) {
        return `\u001B[31m${line}\u001B[0m`;
      }
      return line;
    })
    .join('\n');
}

/** 收集所有待写入或待删除文件的内存 Unified Diff 预览。 */
export async function collectPlannedDiffs(
  prepared: readonly PreparedWrite[],
  extraPairs: readonly ExtraDiffPair[] = [],
): Promise<FileDiffEntry[]> {
  const diffs: FileDiffEntry[] = [];

  for (const item of prepared) {
    if (!item.changed) {
      continue;
    }
    const existing = await readTextIfExists(item.filePath);
    const existed = existing !== undefined;
    const displayPath = item.relativePath ?? item.filePath;
    const unifiedDiff = computeUnifiedDiff(displayPath, existing ?? '', item.nextContent, {
      existed,
    });
    if (unifiedDiff) {
      diffs.push({
        filePath: item.filePath,
        ...(item.relativePath ? { relativePath: item.relativePath } : {}),
        status: existed ? 'modified' : 'added',
        unifiedDiff,
      });
    }
  }

  for (const extra of extraPairs) {
    const displayPath = extra.relativePath ?? extra.filePath;
    const unifiedDiff = computeUnifiedDiff(displayPath, extra.beforeText, extra.afterText, {
      existed: extra.existed,
      deleted: extra.deleted,
    });
    if (unifiedDiff) {
      diffs.push({
        filePath: extra.filePath,
        ...(extra.relativePath ? { relativePath: extra.relativePath } : {}),
        status: extra.deleted ? 'deleted' : extra.existed ? 'modified' : 'added',
        unifiedDiff,
      });
    }
  }

  return diffs;
}

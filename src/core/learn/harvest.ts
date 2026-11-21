/**
 * 多源会话日志收割器（融合 EvoKit harvest adapters）。
 * 增量扫描本机 claude / codex / pi / agy / qoder / trae 日志，
 * 经 redactText() 强制脱敏后落盘至 .local/state/harvested/。
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { getHubPaths } from '../sot/home.js';
import {
  ALL_HARVEST_SOURCES,
  defaultSourceRoot,
  extractJsonlEvents,
  type HarvestSourceId,
  matchSourceFile,
  type RawExtractedEvent,
  readSourceFile,
  toIsoTimestamp,
  walkSourceFiles,
} from './harvest-adapters.js';
import { redactText } from './redact.js';

export type { HarvestSourceId } from './harvest-adapters.js';

export interface HarvestOptions {
  readonly sinceDays?: number;
  readonly sources?: readonly string[];
  readonly dryRun?: boolean;
  readonly sourceRoots?: Readonly<Partial<Record<string, string>>>;
  readonly now?: Date;
}

export interface HarvestedEvent {
  readonly id: string;
  readonly source: HarvestSourceId;
  readonly kind: 'session' | 'memory-card';
  readonly sessionId: string;
  readonly cwd?: string;
  readonly project: string;
  readonly ts: string;
  readonly text: string;
  readonly file: string;
  readonly line: number;
}

export interface SourceHarvestSummary {
  readonly events: number;
  readonly files: number;
  readonly skipped: number;
}

export interface HarvestReport {
  readonly harvestedCount: number;
  readonly skippedCount: number;
  readonly redactedCount: number;
  readonly filesScanned: number;
  readonly filesWritten: readonly string[];
  readonly sources: Readonly<Record<string, SourceHarvestSummary>>;
  readonly dryRun: boolean;
}

interface CursorEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly harvestedAt: string;
}

type CursorMap = Record<string, CursorEntry>;

const MAX_EVENT_TEXT = 4096;
const MS_PER_DAY = 86_400_000;

function truncateText(text: string): string {
  return text.length > MAX_EVENT_TEXT ? text.slice(0, MAX_EVENT_TEXT) : text;
}

function makeEventId(source: string, file: string, line: number, text: string): string {
  return createHash('sha256')
    .update(`${source}|${file}|${line}|${text.slice(0, 128)}`)
    .digest('hex')
    .slice(0, 16);
}

async function loadCursors(cursorPath: string): Promise<CursorMap> {
  const raw = await readTextIfExists(cursorPath);
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as CursorMap;
    }
  } catch {
    // 游标文件损坏时按空游标重扫
  }
  return {};
}

/**
 * 增量收割多源会话日志，强制脱敏后落盘至 .local/state/harvested/。
 */
export async function harvestSessions(
  homeDir: string,
  opts: HarvestOptions = {},
): Promise<HarvestReport> {
  const paths = getHubPaths(homeDir);
  const now = opts.now ?? new Date();
  const dryRun = Boolean(opts.dryRun);
  const sinceCutoffMs =
    opts.sinceDays !== undefined && Number.isFinite(opts.sinceDays)
      ? now.getTime() - opts.sinceDays * MS_PER_DAY
      : undefined;

  const selectedSources = (
    opts.sources && opts.sources.length > 0 ? opts.sources : ALL_HARVEST_SOURCES
  ).filter((s): s is HarvestSourceId => (ALL_HARVEST_SOURCES as readonly string[]).includes(s));

  const cursorPath = path.join(paths.stateDir, 'harvest-cursors.json');
  const harvestedDir = path.join(paths.stateDir, 'harvested');
  const cursors = await loadCursors(cursorPath);

  let totalHarvested = 0;
  let totalSkipped = 0;
  let totalRedacted = 0;
  let totalFilesScanned = 0;
  const filesWritten: string[] = [];
  const sourceStats: Record<string, SourceHarvestSummary> = {};

  for (const source of selectedSources) {
    const rootDir = opts.sourceRoots?.[source] ?? defaultSourceRoot(source);
    const files = await walkSourceFiles(rootDir, (p) => matchSourceFile(source, p, rootDir));

    let sourceEventsCount = 0;
    let sourceFilesCount = 0;
    let sourceSkippedCount = 0;
    const batchEvents: HarvestedEvent[] = [];

    for (const filePath of files) {
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(filePath);
      } catch {
        sourceSkippedCount += 1;
        continue;
      }

      if (sinceCutoffMs !== undefined && stat.mtimeMs < sinceCutoffMs) {
        sourceSkippedCount += 1;
        continue;
      }

      const prevCursor = cursors[filePath];
      if (prevCursor && prevCursor.mtimeMs === stat.mtimeMs && prevCursor.size === stat.size) {
        sourceSkippedCount += 1;
        continue;
      }

      totalFilesScanned += 1;
      sourceFilesCount += 1;

      const content = await readSourceFile(filePath);
      if (content === null) {
        sourceSkippedCount += 1;
        continue;
      }

      let extractedList: RawExtractedEvent[];
      if (filePath.endsWith('.md')) {
        extractedList = [
          {
            kind: 'memory-card',
            sessionId: '',
            project: path.basename(rootDir),
            ts: toIsoTimestamp(stat.mtimeMs, stat.mtimeMs),
            text: content,
            line: 0,
          },
        ];
      } else {
        const parsed = extractJsonlEvents(source, content, filePath, stat.mtimeMs, rootDir);
        sourceSkippedCount += parsed.skippedLines;
        extractedList = parsed.events;
      }

      for (const item of extractedList) {
        const redacted = redactText(truncateText(item.text));
        totalRedacted += redacted.redactedCount;
        if (redacted.text.trim() === '') {
          continue;
        }
        batchEvents.push({
          id: makeEventId(source, filePath, item.line, redacted.text),
          source,
          kind: item.kind,
          sessionId: item.sessionId,
          cwd: item.cwd,
          project: item.project,
          ts: item.ts,
          text: redacted.text,
          file: filePath,
          line: item.line,
        });
      }

      if (!dryRun) {
        cursors[filePath] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          harvestedAt: now.toISOString(),
        };
      }
    }

    if (batchEvents.length > 0) {
      sourceEventsCount = batchEvents.length;
      totalHarvested += batchEvents.length;
      const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '-');
      const outPath = path.join(harvestedDir, `${stamp}-${source}.json`);
      if (!dryRun) {
        await ensureDir(harvestedDir);
        await writeTextAtomic(outPath, `${JSON.stringify(batchEvents, null, 2)}\n`);
      }
      filesWritten.push(outPath.replace(/\\/g, '/'));
    }

    totalSkipped += sourceSkippedCount;
    sourceStats[source] = {
      events: sourceEventsCount,
      files: sourceFilesCount,
      skipped: sourceSkippedCount,
    };
  }

  if (!dryRun) {
    await ensureDir(paths.stateDir);
    await writeTextAtomic(cursorPath, `${JSON.stringify(cursors, null, 2)}\n`);
  }

  return {
    harvestedCount: totalHarvested,
    skippedCount: totalSkipped,
    redactedCount: totalRedacted,
    filesScanned: totalFilesScanned,
    filesWritten,
    sources: sourceStats,
    dryRun,
  };
}

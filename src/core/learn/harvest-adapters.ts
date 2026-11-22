/**
 * 多源会话日志适配器：解析 claude / codex / pi / agy / qoder / qoder-cn / trae 原始日志为待脱敏文本片段。
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readTextIfExists } from '../../infra/fsutil.js';

export type HarvestSourceId = 'claude' | 'codex' | 'pi' | 'agy' | 'qoder' | 'qoder-cn' | 'trae';

export const ALL_HARVEST_SOURCES: readonly HarvestSourceId[] = [
  'claude',
  'codex',
  'pi',
  'agy',
  'qoder',
  'qoder-cn',
  'trae',
];

export interface RawExtractedEvent {
  readonly kind: 'session' | 'memory-card';
  readonly sessionId: string;
  readonly cwd?: string;
  readonly project: string;
  readonly ts: string;
  readonly text: string;
  readonly line: number;
}

export function defaultSourceRoot(source: HarvestSourceId): string {
  const home = os.homedir();
  switch (source) {
    case 'claude':
      return path.join(home, '.claude', 'projects');
    case 'codex':
      return path.join(home, '.codex', 'sessions');
    case 'pi':
      return path.join(home, '.pi');
    case 'agy':
      return path.join(home, '.gemini', 'antigravity-cli', 'brain');
    case 'qoder':
      return path.join(home, '.qoder');
    case 'qoder-cn':
      return path.join(home, '.qoder-cn');
    case 'trae':
      return path.join(home, '.trae');
  }
}

export function matchSourceFile(
  source: HarvestSourceId,
  filePath: string,
  rootDir: string,
): boolean {
  const name = path.basename(filePath);
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  switch (source) {
    case 'claude':
      return name.endsWith('.jsonl') && !rel.includes('subagents');
    case 'codex':
      return /^rollout-.*\.jsonl(?:\.zst)?$/.test(name);
    case 'pi':
      return name.endsWith('.jsonl');
    case 'agy':
      return name === 'transcript.jsonl';
    case 'qoder':
    case 'qoder-cn':
      return name.endsWith('.md') || name.endsWith('.jsonl');
    case 'trae':
      return /^session_memory_.*\.jsonl$/.test(name) || name.endsWith('.md');
  }
}

export async function walkSourceFiles(
  dir: string,
  predicate: (filePath: string) => boolean,
): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkSourceFiles(full, predicate)));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

export async function readSourceFile(filePath: string): Promise<string | null> {
  if (filePath.endsWith('.zst')) {
    const zstdFn = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer })
      .zstdDecompressSync;
    if (typeof zstdFn !== 'function') {
      return null;
    }
    try {
      const raw = await fs.readFile(filePath);
      return zstdFn(raw).toString('utf8');
    } catch {
      return null;
    }
  }
  return (await readTextIfExists(filePath)) ?? null;
}

export function toIsoTimestamp(value: unknown, fallbackMs: number): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === 'object' && 'text' in block) {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string' && text.length > 0) {
          parts.push(text);
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

function parseJsonlLineObject(
  source: HarvestSourceId,
  obj: Record<string, unknown>,
  filePath: string,
  line: number,
  mtimeMs: number,
  baseProject: string,
): RawExtractedEvent | null {
  const cwd = typeof obj.cwd === 'string' ? obj.cwd : undefined;

  if (source === 'claude') {
    if (obj.isMeta || (obj.type !== 'user' && obj.type !== 'assistant')) {
      return null;
    }
    const msg = obj.message as Record<string, unknown> | undefined;
    const text = extractTextContent(msg?.content);
    if (!text) {
      return null;
    }
    return {
      kind: 'session',
      sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : '',
      cwd,
      project: cwd ? path.basename(cwd) : baseProject,
      ts: toIsoTimestamp(obj.timestamp, mtimeMs),
      text,
      line,
    };
  }

  if (source === 'codex') {
    const payload =
      obj.payload && typeof obj.payload === 'object'
        ? (obj.payload as Record<string, unknown>)
        : obj;
    if (payload.type !== 'message' || (payload.role !== 'user' && payload.role !== 'assistant')) {
      return null;
    }
    const text = extractTextContent(payload.content);
    if (!text) {
      return null;
    }
    return {
      kind: 'session',
      sessionId:
        typeof obj.sessionId === 'string'
          ? obj.sessionId
          : typeof payload.sessionId === 'string'
            ? payload.sessionId
            : '',
      cwd,
      project: cwd ? path.basename(cwd) : baseProject,
      ts: toIsoTimestamp(obj.timestamp ?? payload.timestamp, mtimeMs),
      text,
      line,
    };
  }

  if (source === 'trae' && path.basename(filePath).startsWith('session_memory_')) {
    const parts: string[] = [];
    for (const key of ['intent', 'actions', 'outcome', 'learned'] as const) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim() !== '') {
        parts.push(`${key}: ${val}`);
      } else if (Array.isArray(val) && val.length > 0) {
        parts.push(`${key}: ${val.join('; ')}`);
      }
    }
    if (parts.length === 0) {
      return null;
    }
    return {
      kind: 'memory-card',
      sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : '',
      cwd,
      project: typeof obj.project === 'string' ? obj.project : baseProject,
      ts: toIsoTimestamp(obj.timestamp, mtimeMs),
      text: parts.join('\n'),
      line,
    };
  }

  const role =
    typeof obj.role === 'string'
      ? obj.role
      : obj.message && typeof obj.message === 'object'
        ? String((obj.message as Record<string, unknown>).role ?? '')
        : typeof obj.type === 'string'
          ? obj.type
          : '';
  const allowedRoles = new Set(['', 'user', 'assistant', 'USER_INPUT', 'PLANNER_RESPONSE']);
  if (!allowedRoles.has(role)) {
    return null;
  }

  const contentField =
    obj.content !== undefined
      ? obj.content
      : obj.message && typeof obj.message === 'object'
        ? (obj.message as Record<string, unknown>).content
        : undefined;
  const text =
    extractTextContent(contentField) ||
    (typeof obj.text === 'string' ? obj.text : '') ||
    (typeof obj.prompt === 'string' ? obj.prompt : '');
  if (!text) {
    return null;
  }

  return {
    kind: 'session',
    sessionId:
      typeof obj.sessionId === 'string'
        ? obj.sessionId
        : typeof obj.session_id === 'string'
          ? obj.session_id
          : '',
    cwd,
    project: typeof obj.project === 'string' ? obj.project : cwd ? path.basename(cwd) : baseProject,
    ts: toIsoTimestamp(obj.timestamp ?? obj.created_at ?? obj.ts, mtimeMs),
    text,
    line,
  };
}

export function extractJsonlEvents(
  source: HarvestSourceId,
  content: string,
  filePath: string,
  mtimeMs: number,
  rootDir: string,
): { events: RawExtractedEvent[]; skippedLines: number } {
  const events: RawExtractedEvent[] = [];
  let skippedLines = 0;
  const lines = content.split(/\r?\n/);
  const baseProject = path.basename(rootDir);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? '';
    if (raw === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      skippedLines += 1;
      continue;
    }
    if (!parsed || typeof parsed !== 'object') {
      continue;
    }
    const item = parseJsonlLineObject(
      source,
      parsed as Record<string, unknown>,
      filePath,
      i + 1,
      mtimeMs,
      baseProject,
    );
    if (item) {
      events.push(item);
    }
  }

  return { events, skippedLines };
}

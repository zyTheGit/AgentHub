/**
 * 托管标记块（Managed Block）处理与指纹校验
 */
import { createHash } from 'node:crypto';
import { AgentHubError, EXIT_CODES } from './errors.js';

export const MARKER_START = '<!-- BEGIN AGENTHUB -->';
export const MARKER_END = '<!-- END AGENTHUB -->';

/** 将字符串中的换行符全部归一化为 LF */
export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 计算字符串经 LF 归一化后的 SHA-256 十六进制哈希 */
export function sha256(text: string): string {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

export interface ManagedBlock {
  /** MARKER_START 之前的内容 */
  readonly before: string;
  /** 托管块正文（不含 marker，首尾换行已规整） */
  readonly body: string;
  /** MARKER_END 之后的内容 */
  readonly after: string;
  /** 是否存在完整的托管块 */
  readonly found: boolean;
  /** 托管块正文的 sha256 指纹 */
  readonly hash: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function markerRegExp(marker: string): RegExp {
  return new RegExp(`^[ \\t]*${escapeRegExp(marker)}[ \\t]*$`, 'gm');
}

/**
 * 提取文本中的托管标记块
 */
export function extractManagedBlock(
  content: string,
  startMarker: string = MARKER_START,
  endMarker: string = MARKER_END,
): ManagedBlock {
  const startMatch = markerRegExp(startMarker).exec(content);
  if (!startMatch) {
    return {
      before: content,
      body: '',
      after: '',
      found: false,
      hash: '',
    };
  }

  const insideStart = startMatch.index + startMatch[0].length;
  const endRe = markerRegExp(endMarker);
  endRe.lastIndex = insideStart;
  const endMatch = endRe.exec(content);
  if (!endMatch) {
    return {
      before: content,
      body: '',
      after: '',
      found: false,
      hash: '',
    };
  }

  const rawBody = content.slice(insideStart, endMatch.index);
  const cleanedBody = rawBody.replace(/^\r?\n/, '').replace(/\r?\n$/, '');

  return {
    before: content.slice(0, startMatch.index),
    body: cleanedBody,
    after: content.slice(endMatch.index + endMatch[0].length),
    found: true,
    hash: sha256(cleanedBody),
  };
}

export interface UpsertManagedBlockOptions {
  /** 强制覆盖，不校验指纹冲突 */
  readonly force?: boolean;
  /** 预期的当前托管块哈希；若提供且与现有块哈希不符，抛出 CONFLICT 错误 */
  readonly expectedHash?: string;
  /** 自定义起始标记 */
  readonly startMarker?: string;
  /** 自定义结束标记 */
  readonly endMarker?: string;
}

/**
 * 更新或追加托管标记块
 * 若已有托管块且指定了 expectedHash，如果现有内容与 expectedHash 不一致且未加 force，
 * 判定为用户手动修改冲突，抛出 AgentHubError('CONFLICT', ..., 3)
 */
export function upsertManagedBlock(
  existing: string,
  body: string,
  opts: UpsertManagedBlockOptions = {},
): string {
  const startMarker = opts.startMarker ?? MARKER_START;
  const endMarker = opts.endMarker ?? MARKER_END;

  // 正文自身不能包含标记字面量，防止破坏边界
  if (body.includes(startMarker) || body.includes(endMarker)) {
    throw new AgentHubError(
      'CONFLICT',
      `Body cannot contain marker literals '${startMarker}' or '${endMarker}'`,
      EXIT_CODES.CONFLICT,
    );
  }

  const block = extractManagedBlock(existing, startMarker, endMarker);
  const trimmedBody = body.replace(/^\r?\n+/, '').replace(/\r?\n+$/, '');

  if (block.found) {
    if (!opts.force && opts.expectedHash !== undefined) {
      if (block.hash !== opts.expectedHash) {
        throw new AgentHubError(
          'CONFLICT',
          `Managed block was modified manually (expected ${opts.expectedHash}, found ${block.hash})`,
          EXIT_CODES.CONFLICT,
          {
            hint: 'Resolve the conflict manually or use --force to overwrite',
            details: { expected: opts.expectedHash, actual: block.hash },
          },
        );
      }
    }

    const formattedBlock =
      trimmedBody === ''
        ? `${startMarker}\n${endMarker}`
        : `${startMarker}\n${trimmedBody}\n${endMarker}`;

    return `${block.before}${formattedBlock}${block.after}`;
  }

  // 未找到现有块：追加到文件末尾
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
  const formattedBlock =
    trimmedBody === ''
      ? `${startMarker}\n${endMarker}\n`
      : `${startMarker}\n${trimmedBody}\n${endMarker}\n`;

  return `${prefix}${formattedBlock}`;
}

export interface RemoveManagedBlockResult {
  readonly content: string;
  readonly removed: boolean;
  readonly isEmpty: boolean;
}

/**
 * 精准移除文本中的托管标记块，保留块外所有用户手写内容
 */
export function removeManagedBlock(
  existing: string,
  startMarker: string = MARKER_START,
  endMarker: string = MARKER_END,
): RemoveManagedBlockResult {
  const block = extractManagedBlock(existing, startMarker, endMarker);
  if (!block.found) {
    return { content: existing, removed: false, isEmpty: existing.trim() === '' };
  }

  const before = block.before.replace(/\r?\n+$/, '');
  const after = block.after.replace(/^\r?\n+/, '');
  let merged = '';
  if (before && after) {
    merged = `${before}\n\n${after}`;
  } else if (before) {
    merged = `${before}\n`;
  } else if (after) {
    merged = after.endsWith('\n') ? after : `${after}\n`;
  }

  return {
    content: merged,
    removed: true,
    isEmpty: merged.trim() === '',
  };
}

/**
 * 文件系统底层工具函数
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 剥离 UTF-8 BOM（U+FEFF） */
export function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

/** 换行符统一归一化为 LF */
export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 递归确保目录存在（等同于 mkdir -p） */
export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * 读取文本文件内容；若文件不存在返回 undefined，存在则返回已剥除 BOM 的 UTF-8 字符串
 */
export async function readTextIfExists(filePath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return stripBom(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/**
 * 原子化写入文件（UTF-8 + LF），采用同目录临时文件 + rename 策略
 */
export async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);

  const normalized = normalizeLf(content);
  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;

  try {
    await fs.writeFile(tmpPath, normalized, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    // Windows 下目标若已存在可能抛 EPERM 或 EEXIST，先尝试删除目标再重试 rename
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EEXIST') {
      try {
        await fs.unlink(filePath);
        await fs.rename(tmpPath, filePath);
        return;
      } catch {
        // 重试失败，继续抛出原错误
      }
    }
    throw err;
  } finally {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

/**
 * 路径标识键：将路径归一化为统一比较键（Windows 下统一小写且正斜杠化）
 */
export function pathIdentityKey(p: string): string {
  const resolved = path.resolve(p).replaceAll('\\', '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 检查路径是否存在且为目录
 */
export async function isDir(dirPath: string): Promise<boolean> {
  try {
    const s = await fs.stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 计算文件的 SHA-256 哈希（经 LF 换行归一化），文件不存在返回 null
 */
export async function fileHash(filePath: string): Promise<string | null> {
  const text = await readTextIfExists(filePath);
  if (text === undefined) {
    return null;
  }
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

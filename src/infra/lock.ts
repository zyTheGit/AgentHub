/**
 * 基于目录的事务排他锁（非等待 + 过期清理）
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import { ensureDir } from './fsutil.js';

export const DEFAULT_LOCK_STALE_MS = 5 * 60 * 1000;

export interface DirLockOptions {
  /** 锁过期毫秒数，默认 5 分钟 */
  readonly staleMs?: number;
}

interface LockMeta {
  readonly pid: number;
  readonly createdAt: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function tryAcquire(lockDir: string): Promise<boolean> {
  try {
    await fs.mkdir(lockDir);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  }
}

async function readMeta(metaFile: string): Promise<LockMeta | null> {
  try {
    const raw = await fs.readFile(metaFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockMeta>;
    if (typeof parsed.pid === 'number' && typeof parsed.createdAt === 'number') {
      return { pid: parsed.pid, createdAt: parsed.createdAt };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 在 lockDir 锁保护下执行 fn。非等待锁：若已被占用且未过期，立即抛出 AgentHubError('CONFLICT', ..., 3)
 */
export async function withDirLock<T>(
  lockDir: string,
  fn: () => Promise<T> | T,
  opts: DirLockOptions = {},
): Promise<T> {
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const metaFile = path.join(lockDir, 'lock.json');
  await ensureDir(path.dirname(lockDir));

  let acquired = await tryAcquire(lockDir);

  if (!acquired) {
    // 检查是否为过期陈旧锁
    let isStale = false;
    const meta = await readMeta(metaFile);
    const now = Date.now();

    if (meta) {
      const age = now - meta.createdAt;
      if (age > staleMs && !isProcessAlive(meta.pid)) {
        isStale = true;
      }
    } else {
      try {
        const stat = await fs.stat(lockDir);
        if (now - stat.mtimeMs > staleMs) {
          isStale = true;
        }
      } catch {
        isStale = true;
      }
    }

    if (isStale) {
      try {
        await fs.rm(lockDir, { recursive: true, force: true });
        acquired = await tryAcquire(lockDir);
      } catch {
        acquired = false;
      }
    }
  }

  if (!acquired) {
    throw new AgentHubError(
      'CONFLICT',
      `Failed to acquire directory lock: ${lockDir} is held by another active process`,
      EXIT_CODES.CONFLICT,
      {
        hint: `Wait for the running command to finish or delete the lock directory if orphaned: ${lockDir}`,
      },
    );
  }

  // 记录持有者元数据
  try {
    const meta: LockMeta = {
      pid: process.pid,
      createdAt: Date.now(),
    };
    await fs.writeFile(metaFile, JSON.stringify(meta, null, 2), 'utf8');
  } catch {
    // 元数据写入失败不阻断持锁执行
  }

  try {
    return await fn();
  } finally {
    try {
      await fs.rm(lockDir, { recursive: true, force: true });
    } catch {
      // 忽略锁清理失败
    }
  }
}

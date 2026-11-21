import { promises as fs } from 'node:fs';
import { readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { removeManagedBlock } from '../markers.js';

const CODEX_START = '# BEGIN AGENTHUB';
const CODEX_END = '# END AGENTHUB';

export interface FileCleanAccumulator {
  readonly cleanedFiles: string[];
  readonly removedFiles: string[];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function safeUnlink(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function safeRemoveDir(dirPath: string): Promise<boolean> {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export async function removeDirIfEmpty(dirPath: string): Promise<void> {
  try {
    const entries = await fs.readdir(dirPath);
    if (entries.length === 0) {
      await fs.rmdir(dirPath);
    }
  } catch {
    // 忽略不存在或非空目录
  }
}

/** 从含 AGENTHUB HTML 注释托管块的文件中精准剥离托管块；文件变空则删除。 */
export async function cleanManagedFile(
  filePath: string,
  report: FileCleanAccumulator,
  dryRun = false,
): Promise<void> {
  const existing = await readTextIfExists(filePath);
  if (existing === undefined) {
    return;
  }
  const res = removeManagedBlock(existing);
  if (!res.removed) {
    return;
  }
  if (res.isEmpty) {
    if (dryRun || (await safeUnlink(filePath))) {
      report.removedFiles.push(filePath);
    }
  } else {
    if (!dryRun) {
      await writeTextAtomic(filePath, res.content);
    }
    report.cleanedFiles.push(filePath);
  }
}

/** 从 Codex TOML 等 `# BEGIN/END AGENTHUB` 托管块文件中精准剥离托管块；文件变空则删除。 */
export async function cleanTomlManagedFile(
  filePath: string,
  report: FileCleanAccumulator,
  dryRun = false,
): Promise<boolean> {
  const existing = await readTextIfExists(filePath);
  if (existing === undefined) {
    return false;
  }
  const res = removeManagedBlock(existing, CODEX_START, CODEX_END);
  if (!res.removed) {
    return false;
  }
  if (res.isEmpty) {
    if (dryRun || (await safeUnlink(filePath))) {
      report.removedFiles.push(filePath);
    }
    return true;
  }
  if (!dryRun) {
    await writeTextAtomic(filePath, res.content);
  }
  report.cleanedFiles.push(filePath);
  return true;
}

/** 从 JSON MCP 配置文件中仅删除受管 server 键，保留其余配置；若文件变空则删除。 */
export async function cleanJsonMcpFile(
  filePath: string,
  serverNames: readonly string[],
  rootKey: string,
  report: FileCleanAccumulator,
  dryRun = false,
): Promise<boolean> {
  if (serverNames.length === 0) {
    return false;
  }
  const raw = await readTextIfExists(filePath);
  if (raw === undefined || raw.trim() === '') {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) {
    return false;
  }

  const root: Record<string, unknown> = { ...parsed };
  const currentMap = root[rootKey];
  if (!isPlainObject(currentMap)) {
    return false;
  }

  const nextServers: Record<string, unknown> = { ...currentMap };
  let removedAny = false;
  for (const name of serverNames) {
    if (Object.hasOwn(nextServers, name)) {
      delete nextServers[name];
      removedAny = true;
    }
  }
  if (!removedAny) {
    return false;
  }

  if (Object.keys(nextServers).length === 0) {
    delete root[rootKey];
  } else {
    root[rootKey] = nextServers;
  }

  if (Object.keys(root).length === 0) {
    if (dryRun || (await safeUnlink(filePath))) {
      report.removedFiles.push(filePath);
    }
  } else {
    if (!dryRun) {
      await writeTextAtomic(filePath, `${JSON.stringify(root, null, 2)}\n`);
    }
    report.cleanedFiles.push(filePath);
  }
  return true;
}

import { unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import { getConfigRoot } from '../env.js';

/** Hub 核心目录与本机状态路径集合。 */
export interface HubPaths {
  readonly homeDir: string;
  readonly personalDir: string;
  readonly companyDir: string;
  readonly systemDir: string;
  readonly localDir: string;
  readonly machineConfigPath: string;
  readonly pendingDir: string;
  readonly stateDir: string;
}

interface BootstrapConfig {
  home?: string;
}

/** 将路径规范化为正斜杠绝对路径。 */
export function normalizeHubPath(targetPath: string): string {
  return path.resolve(targetPath).replace(/\\/g, '/');
}

/**
 * 解析 AgentHub 根目录，优先级：
 * explicitHome > process.env.AGENT_HUB_HOME > ~/.config/agent-hub/bootstrap.json > ~/.config/agent-hub
 */
export async function resolveHubHome(explicitHome?: string): Promise<string> {
  const trimmedExplicit = explicitHome?.trim();
  if (trimmedExplicit) {
    return normalizeHubPath(trimmedExplicit);
  }

  const envHome = process.env.AGENT_HUB_HOME?.trim();
  if (envHome) {
    return normalizeHubPath(envHome);
  }

  const configRoot = getConfigRoot();
  const bootstrapPath = path.join(configRoot, 'bootstrap.json');
  const rawBootstrap = await readTextIfExists(bootstrapPath);
  if (rawBootstrap) {
    try {
      const parsed = JSON.parse(rawBootstrap) as BootstrapConfig;
      const bootstrapHome = parsed.home?.trim();
      if (bootstrapHome) {
        return normalizeHubPath(bootstrapHome);
      }
    } catch {
      // bootstrap.json 损坏时回退默认配置目录，由上层 init/restore 修复
    }
  }

  return normalizeHubPath(configRoot);
}

/** 将自定义 Hub 根目录写入 ~/.config/agent-hub/bootstrap.json。 */
export async function saveBootstrapHome(homeDir: string): Promise<string> {
  const configRoot = getConfigRoot();
  await ensureDir(configRoot);
  const bootstrapPath = path.join(configRoot, 'bootstrap.json');
  const normalized = normalizeHubPath(homeDir);
  const content = `${JSON.stringify({ home: normalized }, null, 2)}\n`;
  await writeTextAtomic(bootstrapPath, content);
  return bootstrapPath;
}

/** 若 ~/.config/agent-hub/bootstrap.json 指向当前 homeDir，则安全移除该引导文件。 */
export async function removeBootstrapHomeIfMatches(
  homeDir: string,
  opts: { readonly dryRun?: boolean } = {},
): Promise<boolean> {
  const bootstrapPath = path.join(getConfigRoot(), 'bootstrap.json');
  const rawBootstrap = await readTextIfExists(bootstrapPath);
  if (!rawBootstrap) {
    return false;
  }

  let parsed: BootstrapConfig;
  try {
    parsed = JSON.parse(rawBootstrap) as BootstrapConfig;
  } catch {
    return false;
  }

  const bootstrapHome = parsed.home?.trim();
  if (!bootstrapHome) {
    return false;
  }

  if (pathIdentityKey(bootstrapHome) !== pathIdentityKey(normalizeHubPath(homeDir))) {
    return false;
  }

  if (!opts.dryRun) {
    try {
      await unlink(bootstrapPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }
  return true;
}

/** 根据 Hub 根目录派生双库与本机状态路径。 */
export function getHubPaths(homeDir: string): HubPaths {
  const resolved = normalizeHubPath(homeDir);
  const localDir = normalizeHubPath(path.join(resolved, '.local'));
  return {
    homeDir: resolved,
    personalDir: normalizeHubPath(path.join(resolved, 'personal')),
    companyDir: normalizeHubPath(path.join(resolved, 'company')),
    systemDir: normalizeHubPath(path.join(resolved, 'system')),
    localDir,
    machineConfigPath: normalizeHubPath(path.join(localDir, 'machine.local.yaml')),
    pendingDir: normalizeHubPath(path.join(localDir, 'pending')),
    stateDir: normalizeHubPath(path.join(localDir, 'state')),
  };
}

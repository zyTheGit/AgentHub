import { existsSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import { type HubId, HubIdSchema } from '../../schema/index.js';
import { getConfigRoot } from '../env.js';

/** 扁平中心库（Global Home）根目录、统一资产池与本机状态路径集合。 */
export interface HubPaths {
  readonly homeDir: string;
  readonly configPath: string;
  readonly rulesDir: string;
  readonly skillsDir: string;
  readonly agentsDir: string;
  readonly mcpPath: string;
  readonly profilesDir: string;
  readonly projectsDir: string;
  readonly localDir: string;
  readonly machineConfigPath: string;
  readonly stateDir: string;
  /** @deprecated 旧版多 Hub 布局路径，仅过渡期兼容（#12 移除）。 */
  readonly systemDir: string;
  /** @deprecated 旧版命名配置库布局路径，仅过渡期兼容（#12 移除）。 */
  readonly hubsDir: string;
}

interface BootstrapConfig {
  home?: string;
}

/** 随 CLI 包分发的内置资产虚拟命名空间标识。 */
export const BUILTIN_HUB_ID = 'builtin' as const;

let cachedBuiltinRootDir: string | undefined;

/**
 * 解析随 `@zythegit/agent-hub` 发布的内置资产根目录（包含 `skills/` 目录的包根）。
 * 同时兼容打包态（`dist/ahub.js`）与源码开发/测试态（`src/core/sot/home.ts`）。
 */
export function getBuiltinRootDir(): string {
  if (cachedBuiltinRootDir !== undefined) {
    return cachedBuiltinRootDir;
  }
  let cursor = path.dirname(fileURLToPath(import.meta.url));
  let pkgFallback: string | undefined;
  for (let depth = 0; depth < 6; depth++) {
    const hasPkg = existsSync(path.join(cursor, 'package.json'));
    const hasSkills = existsSync(path.join(cursor, 'skills'));
    if (hasPkg && hasSkills) {
      cachedBuiltinRootDir = normalizeHubPath(cursor);
      return cachedBuiltinRootDir;
    }
    if (hasPkg && pkgFallback === undefined) {
      pkgFallback = cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  cachedBuiltinRootDir = normalizeHubPath(
    pkgFallback ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  );
  return cachedBuiltinRootDir;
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

/** 根据中心库根目录派生扁平中心库路径集合。 */
export function getHubPaths(homeDir: string): HubPaths {
  const resolved = normalizeHubPath(homeDir);
  const localDir = normalizeHubPath(path.join(resolved, '.local'));
  return {
    homeDir: resolved,
    configPath: normalizeHubPath(path.join(resolved, 'config.yaml')),
    rulesDir: normalizeHubPath(path.join(resolved, 'rules')),
    skillsDir: normalizeHubPath(path.join(resolved, 'skills')),
    agentsDir: normalizeHubPath(path.join(resolved, 'agents')),
    mcpPath: normalizeHubPath(path.join(resolved, 'mcp.yaml')),
    profilesDir: normalizeHubPath(path.join(resolved, 'profiles')),
    projectsDir: normalizeHubPath(path.join(resolved, 'projects')),
    localDir,
    machineConfigPath: normalizeHubPath(path.join(localDir, 'machine.yaml')),
    stateDir: normalizeHubPath(path.join(localDir, 'state')),
    systemDir: normalizeHubPath(path.join(resolved, 'system')),
    hubsDir: normalizeHubPath(path.join(resolved, 'hubs')),
  };
}

/** @deprecated 旧版命名配置库路径解析，仅过渡期兼容（#12 移除）。 */
export function getNamedHubDir(paths: HubPaths, hubId: HubId): string {
  return normalizeHubPath(path.join(paths.hubsDir, hubId));
}

/** @deprecated 旧版命名配置库发现，仅过渡期兼容（#12 移除）。 */
export async function discoverHubIds(paths: HubPaths): Promise<HubId[]> {
  const ids = new Set<HubId>();
  try {
    const entries = await readdir(paths.hubsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && HubIdSchema.safeParse(entry.name).success) {
        ids.add(entry.name);
      }
    }
  } catch {
    // hubs/ 目录尚未创建时跳过
  }

  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}

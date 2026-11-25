import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, writeTextAtomic } from '../../infra/fsutil.js';
import type {
  CustomTargetDefinition,
  HubId,
  McpServerConfig,
  TargetId,
} from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  buildAgyWorkspacePlugin,
  CODEX_MCP_END,
  CODEX_MCP_START,
  filterEnabledServers,
  filterServersForTarget,
  mergeCodexTomlFile,
  mergeJsonMcpFile,
} from './mcp-formats.js';
import {
  buildAgyProjectPluginId,
  createTargetRegistry,
  type ProjectMcpDescriptor,
  resolveProjectMcpRelPath,
  type TargetRegistry,
} from './target-registry.js';
import type { AgyPluginVariableGuide, ProjectedFile, SyncNotice } from './types.js';

export {
  CODEX_MCP_END,
  CODEX_MCP_START,
  type RemoveManagedJsonKeysOptions,
  type RemoveManagedJsonKeysResult,
  removeManagedJsonKeys,
} from './mcp-formats.js';

export interface ProjectMcpOptions {
  readonly dryRun?: boolean;
  readonly globalOnly?: boolean;
  readonly userHomeDir?: string;
  readonly customTargets?: Record<string, CustomTargetDefinition>;
  readonly registry?: TargetRegistry;
  readonly hub?: HubId;
  readonly isolated?: boolean;
  readonly projectName?: string;
  readonly gitExclude?: boolean;
  readonly staleKeysByFile?: ReadonlyMap<string, readonly string[]>;
}

export interface McpProjectionPlan {
  readonly files: ProjectedFile[];
  readonly notices: SyncNotice[];
  readonly agyPluginGuides: AgyPluginVariableGuide[];
}

function isInsideRoot(candidatePath: string, rootDir: string): boolean {
  const rootKey = pathIdentityKey(rootDir).replace(/\/+$/, '');
  const candKey = pathIdentityKey(candidatePath).replace(/\/+$/, '');
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

function assertIsolatedProjectWriteBoundary(
  filePath: string,
  projectPath: string,
  isolated: boolean | undefined,
  label: string,
): void {
  if (!isolated) {
    return;
  }
  if (!isInsideRoot(filePath, projectPath)) {
    throw new AgentHubError(
      'ISOLATION_VIOLATION',
      `域隔离阻断：受控隔离项目禁止向项目目录外写入 ${label} (${filePath} 不在 ${projectPath} 内)`,
      EXIT_CODES.ERROR,
    );
  }
}

/** 规划系统级（User/System Scope）MCP 投影，按规范化 filePath 去重合并。 */
export async function planSystemMcpProjections(
  servers: Record<string, McpServerConfig>,
  targets: readonly TargetId[],
  registry: TargetRegistry,
  opts: { readonly staleKeysByFile?: ReadonlyMap<string, readonly string[]> } = {},
): Promise<McpProjectionPlan> {
  const enabledServers = filterEnabledServers(servers);
  if (enabledServers.length === 0) {
    return { files: [], notices: [], agyPluginGuides: [] };
  }

  const files: ProjectedFile[] = [];
  const notices: SyncNotice[] = [];
  const seenFiles = new Set<string>();

  for (const desc of registry.resolveMany(targets)) {
    const mcp = desc.system.mcp;
    if (!mcp) {
      continue;
    }
    const key = pathIdentityKey(mcp.filePath);
    if (seenFiles.has(key)) {
      continue;
    }
    seenFiles.add(key);

    const filtered = filterServersForTarget(
      enabledServers,
      desc.id,
      Boolean(mcp.rejectSse),
      notices,
    );
    if (filtered.length === 0) {
      continue;
    }

    if (mcp.strategy === 'managed-block' || mcp.format === 'toml_mcp_servers') {
      const content = await mergeCodexTomlFile(mcp.filePath, filtered);
      files.push({
        filePath: mcp.filePath,
        strategy: 'overwrite',
        content,
        target: desc.id,
        kind: 'mcp',
        startMarker: CODEX_MCP_START,
        endMarker: CODEX_MCP_END,
      });
    } else {
      const staleKeys = opts.staleKeysByFile?.get(`${key}::${mcp.rootKey}`);
      const content = await mergeJsonMcpFile(mcp.filePath, filtered, mcp.rootKey, {
        stripType: mcp.stripType,
        staleKeysToRemove: staleKeys,
      });
      files.push({
        filePath: mcp.filePath,
        strategy: 'overwrite',
        content,
        target: desc.id,
        kind: 'mcp',
        managedJson: {
          rootKey: mcp.rootKey,
          keys: filtered.map(([name]) => name),
          preserveFileWhenEmpty: true,
        },
      });
    }
  }

  return { files, notices, agyPluginGuides: [] };
}

/**
 * 规划项目级 MCP 投影：
 * - 彻底切断越界写盘漏洞：绝不写入用户全局 MCP 配置，受控隔离项目严禁越界写盘；
 * - AGY 投影至独占 Workspace Plugin（`.agents/plugins/agenthub-proj-<slug>-<hash6>/`）；
 * - Qoder 按 `git_exclude` 路由 `.qoder/settings.local.json` / `.mcp.json` 并按规范化路径去重合并。
 */
export async function planProjectMcpProjections(
  servers: Record<string, McpServerConfig>,
  projectPath: string,
  targets: readonly TargetId[],
  registry: TargetRegistry,
  opts: {
    readonly hub: HubId;
    readonly isolated?: boolean;
    readonly projectName: string;
    readonly gitExclude: boolean;
    readonly staleKeysByFile?: ReadonlyMap<string, readonly string[]>;
  },
): Promise<McpProjectionPlan> {
  const enabledServers = filterEnabledServers(servers);
  if (enabledServers.length === 0) {
    return { files: [], notices: [], agyPluginGuides: [] };
  }

  const files: ProjectedFile[] = [];
  const notices: SyncNotice[] = [];
  const agyPluginGuides: AgyPluginVariableGuide[] = [];
  const seenFileKeys = new Set<string>();
  const seenPluginDirs = new Set<string>();

  type NonPluginMcp = Exclude<ProjectMcpDescriptor, { strategy: 'workspace-plugin' }>;
  const nonPluginTargets: Array<{ target: TargetId; relPath: string; mcp: NonPluginMcp }> = [];

  for (const desc of registry.resolveMany(targets)) {
    const mcp = desc.project.mcp;
    if (!mcp) {
      continue;
    }

    if (mcp.strategy === 'workspace-plugin') {
      const pluginId = buildAgyProjectPluginId(opts.hub, opts.projectName);
      const pluginAbsDir = path.join(projectPath, mcp.pluginsDir, pluginId);
      const pluginKey = pathIdentityKey(pluginAbsDir);
      if (seenPluginDirs.has(pluginKey)) {
        continue;
      }
      seenPluginDirs.add(pluginKey);

      assertIsolatedProjectWriteBoundary(
        pluginAbsDir,
        projectPath,
        opts.isolated,
        'AGY Workspace Plugin',
      );
      const built = buildAgyWorkspacePlugin(
        enabledServers,
        projectPath,
        opts.hub,
        opts.projectName,
        mcp.pluginsDir,
        desc.id,
        notices,
      );
      for (const f of built.files) {
        assertIsolatedProjectWriteBoundary(
          f.filePath,
          projectPath,
          opts.isolated,
          'AGY Workspace Plugin',
        );
        files.push(f);
      }
      if (built.guide) {
        agyPluginGuides.push(built.guide);
      }
      continue;
    }

    const relPath = resolveProjectMcpRelPath(mcp, opts.gitExclude);
    nonPluginTargets.push({ target: desc.id, relPath, mcp });
  }

  // 输出前按规范化 filePath 去重合并（防止 claude + qoder 双写 .mcp.json）
  for (const item of nonPluginTargets) {
    const filePath = path.resolve(projectPath, item.relPath);
    const key = pathIdentityKey(filePath);
    if (seenFileKeys.has(key)) {
      continue;
    }
    seenFileKeys.add(key);

    assertIsolatedProjectWriteBoundary(
      filePath,
      projectPath,
      opts.isolated,
      `MCP 配置 (${item.relPath})`,
    );

    if (item.mcp.strategy === 'managed-block' || item.mcp.format === 'toml_mcp_servers') {
      const content = await mergeCodexTomlFile(filePath, enabledServers);
      files.push({
        filePath,
        relativePath: item.relPath,
        strategy: 'overwrite',
        content,
        target: item.target,
        kind: 'mcp',
        startMarker: CODEX_MCP_START,
        endMarker: CODEX_MCP_END,
      });
    } else {
      const staleKeys = opts.staleKeysByFile?.get(`${key}::${item.mcp.rootKey}`);
      const content = await mergeJsonMcpFile(filePath, enabledServers, item.mcp.rootKey, {
        staleKeysToRemove: staleKeys,
      });
      files.push({
        filePath,
        relativePath: item.relPath,
        strategy: 'overwrite',
        content,
        target: item.target,
        kind: 'mcp',
        managedJson: {
          rootKey: item.mcp.rootKey,
          keys: enabledServers.map(([name]) => name),
          preserveFileWhenEmpty: false,
        },
      });
    }
  }

  return { files, notices, agyPluginGuides };
}

/**
 * 按多端矩阵投影 MCP 配置（保留 `${ENV_VAR}` 占位符，非破坏性合并已有键）。
 * 统一经 TargetRegistry 路由；项目级绝不写入 `~/.gemini/config/mcp_config.json`。
 */
export async function projectMcpConfigs(
  servers: Record<string, McpServerConfig>,
  projectPath: string,
  targets: TargetId[],
  opts: ProjectMcpOptions = {},
): Promise<ProjectedFile[]> {
  const registry =
    opts.registry ??
    createTargetRegistry({
      customTargets: opts.customTargets,
      userHomeDir: opts.userHomeDir ?? os.homedir(),
    });

  const plan = opts.globalOnly
    ? await planSystemMcpProjections(servers, targets, registry, {
        staleKeysByFile: opts.staleKeysByFile,
      })
    : await planProjectMcpProjections(servers, projectPath, targets, registry, {
        hub: opts.hub ?? 'default',
    isolated: opts.isolated,
        projectName: opts.projectName ?? path.basename(projectPath),
        gitExclude: opts.gitExclude ?? false,
        staleKeysByFile: opts.staleKeysByFile,
      });

  if (!opts.dryRun) {
    for (const file of plan.files) {
      await writeTextAtomic(file.filePath, file.content);
    }
  }

  return plan.files;
}

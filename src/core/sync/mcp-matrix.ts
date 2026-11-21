import os from 'node:os';
import path from 'node:path';
import { readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type { CustomTargetDefinition, McpServerConfig, TargetId } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { upsertManagedBlock } from '../markers.js';
import type { ProjectedFile } from './types.js';

export interface ProjectMcpOptions {
  readonly dryRun?: boolean;
  readonly globalOnly?: boolean;
  readonly userHomeDir?: string;
  readonly customTargets?: Record<string, CustomTargetDefinition>;
}

interface JsonMcpEntry {
  readonly type?: string;
  readonly command?: string;
  readonly args?: string[];
  readonly url?: string;
  readonly env?: Record<string, string>;
}

const CODEX_START = '# BEGIN AGENTHUB';
const CODEX_END = '# END AGENTHUB';

function filterEnabledServers(
  servers: Record<string, McpServerConfig>,
): Array<[string, McpServerConfig]> {
  return Object.entries(servers)
    .filter(([, cfg]) => cfg.enabled !== false)
    .sort(([a], [b]) => a.localeCompare(b));
}

function toJsonMcpEntry(cfg: McpServerConfig): JsonMcpEntry {
  const entry: Record<string, unknown> = {};
  if (cfg.transport) {
    entry.type = cfg.transport;
  }
  if (cfg.command) {
    entry.command = cfg.command;
  }
  if (cfg.args && cfg.args.length > 0) {
    entry.args = [...cfg.args];
  }
  if (cfg.url) {
    entry.url = cfg.url;
  }
  if (cfg.env && Object.keys(cfg.env).length > 0) {
    entry.env = { ...cfg.env };
  }
  return entry as JsonMcpEntry;
}

async function mergeJsonMcpFile(
  filePath: string,
  servers: Array<[string, McpServerConfig]>,
  rootKey = 'mcpServers',
): Promise<string> {
  const raw = await readTextIfExists(filePath);
  let root: Record<string, unknown> = {};

  if (raw !== undefined && raw.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = { ...(parsed as Record<string, unknown>) };
      } else {
        throw new Error('Top-level JSON value must be an object');
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new AgentHubError(
        'CONFIG_PARSE_ERROR',
        `MCP JSON 解析失败 (${filePath}): ${reason}`,
        EXIT_CODES.USAGE,
      );
    }
  }

  const currentMap = root[rootKey];
  const existingServers =
    currentMap && typeof currentMap === 'object' && !Array.isArray(currentMap)
      ? { ...(currentMap as Record<string, unknown>) }
      : {};

  for (const [name, cfg] of servers) {
    existingServers[name] = toJsonMcpEntry(cfg);
  }

  const nextRoot = {
    ...root,
    [rootKey]: existingServers,
  };

  return `${JSON.stringify(nextRoot, null, 2)}\n`;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function serializeCodexTomlBody(servers: Array<[string, McpServerConfig]>): string {
  if (servers.length === 0) {
    return '';
  }

  const blocks: string[] = [];
  for (const [name, cfg] of servers) {
    const lines: string[] = [`[mcp_servers.${formatTomlKey(name)}]`];
    if (cfg.command) {
      lines.push(`command = ${JSON.stringify(cfg.command)}`);
    }
    if (cfg.args && cfg.args.length > 0) {
      const argsList = cfg.args.map((arg) => JSON.stringify(arg)).join(', ');
      lines.push(`args = [${argsList}]`);
    }
    if (cfg.url) {
      lines.push(`url = ${JSON.stringify(cfg.url)}`);
    }
    if (cfg.env && Object.keys(cfg.env).length > 0) {
      const envEntries = Object.entries(cfg.env)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${formatTomlKey(k)} = ${JSON.stringify(v)}`)
        .join(', ');
      lines.push(`env = { ${envEntries} }`);
    }
    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n');
}

async function mergeCodexTomlFile(
  filePath: string,
  servers: Array<[string, McpServerConfig]>,
): Promise<string> {
  const existing = (await readTextIfExists(filePath)) ?? '';
  const body = serializeCodexTomlBody(servers);
  return upsertManagedBlock(existing, body, {
    startMarker: CODEX_START,
    endMarker: CODEX_END,
    force: true,
  });
}

/**
 * 按多端矩阵投影 MCP 配置（保留 ${ENV_VAR} 占位符，非破坏性合并已有键）。
 * - claude: .mcp.json (mcpServers)
 * - codex: .codex/config.toml (mcp_servers 托管块)
 * - pi: .pi/settings.json (mcpServers)
 * - agy: 全局 ~/.gemini/config/mcp_config.json (mcpServers)
 * - qoder: .qoder/mcp.json (mcpServers)
 * - trae: .trae/mcp.json (mcpServers)
 */
export async function projectMcpConfigs(
  servers: Record<string, McpServerConfig>,
  projectPath: string,
  targets: TargetId[],
  opts: ProjectMcpOptions = {},
): Promise<ProjectedFile[]> {
  const enabledServers = filterEnabledServers(servers);
  if (enabledServers.length === 0) {
    return [];
  }

  const targetSet = new Set<TargetId>(targets);
  const projected: ProjectedFile[] = [];
  const userHome = opts.userHomeDir ?? os.homedir();

  if (!opts.globalOnly) {
    const jsonProjectTargets: Array<{ target: TargetId; relPath: string }> = [
      { target: 'claude', relPath: '.mcp.json' },
      { target: 'pi', relPath: '.pi/settings.json' },
      { target: 'qoder', relPath: '.qoder/mcp.json' },
      { target: 'trae', relPath: '.trae/mcp.json' },
    ];

    for (const item of jsonProjectTargets) {
      if (!targetSet.has(item.target)) {
        continue;
      }
      const filePath = path.join(projectPath, item.relPath);
      const content = await mergeJsonMcpFile(filePath, enabledServers);
      projected.push({
        filePath,
        relativePath: item.relPath,
        strategy: 'overwrite',
        content,
        target: item.target,
      });
    }

    if (targetSet.has('codex')) {
      const relPath = '.codex/config.toml';
      const filePath = path.join(projectPath, relPath);
      const content = await mergeCodexTomlFile(filePath, enabledServers);
      projected.push({
        filePath,
        relativePath: relPath,
        strategy: 'overwrite',
        content,
        target: 'codex',
      });
    }
  }

  if (targetSet.has('agy')) {
    const filePath = path.join(userHome, '.gemini', 'config', 'mcp_config.json');
    const content = await mergeJsonMcpFile(filePath, enabledServers);
    projected.push({
      filePath,
      strategy: 'overwrite',
      content,
      target: 'agy',
    });
  }

  if (opts.customTargets) {
    for (const [targetName, def] of Object.entries(opts.customTargets)) {
      if (!targetSet.has(targetName) || !def.mcp) {
        continue;
      }
      const rawPath = def.mcp.path;
      const isHomePath = rawPath.startsWith('~/') || rawPath.startsWith('~\\');
      if (opts.globalOnly && !isHomePath) {
        continue;
      }
      const filePath = isHomePath
        ? path.join(userHome, rawPath.slice(2))
        : path.isAbsolute(rawPath)
          ? rawPath
          : path.join(projectPath, rawPath);
      const relativePath =
        !isHomePath && !path.isAbsolute(rawPath) ? rawPath.replaceAll('\\', '/') : undefined;
      const content =
        def.mcp.format === 'toml_mcp_servers'
          ? await mergeCodexTomlFile(filePath, enabledServers)
          : await mergeJsonMcpFile(filePath, enabledServers, def.mcp.root_key);
      projected.push({
        filePath,
        ...(relativePath ? { relativePath } : {}),
        strategy: 'overwrite',
        content,
        target: targetName,
      });
    }
  }

  if (!opts.dryRun) {
    for (const file of projected) {
      await writeTextAtomic(file.filePath, file.content);
    }
  }

  return projected;
}

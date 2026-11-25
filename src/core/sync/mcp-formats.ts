import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { runProcess } from '../../infra/shell.js';
import type { HubId, McpServerConfig, TargetId } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import { upsertManagedBlock } from '../markers.js';
import { buildAgyProjectPluginId } from './target-registry.js';
import type {
  AgyPluginVariableGuide,
  AgyPluginVariableSpec,
  ProjectedFile,
  SyncNotice,
} from './types.js';

export const CODEX_MCP_START = '# BEGIN AGENTHUB';
export const CODEX_MCP_END = '# END AGENTHUB';

const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SENSITIVE_NAME_RE = /(PASS|PASSWORD|SECRET|TOKEN|KEY|AUTH|CREDENTIAL|PWD|PRIVATE)/i;

export interface RemoveManagedJsonKeysOptions {
  readonly preserveFileWhenEmpty?: boolean;
  readonly projectPath?: string;
  readonly dryRun?: boolean;
}

export interface RemoveManagedJsonKeysResult {
  readonly action: 'none' | 'updated' | 'removed';
  readonly removedKeys: string[];
}

interface JsonMcpEntry {
  readonly type?: string;
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: Record<string, string>;
  readonly headers?: Record<string, string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function filterEnabledServers(
  servers: Record<string, McpServerConfig>,
): Array<[string, McpServerConfig]> {
  return Object.entries(servers)
    .filter(([, cfg]) => cfg.enabled !== false)
    .sort(([a], [b]) => a.localeCompare(b));
}

function extractPlaceholders(raw: string): string[] {
  const found: string[] = [];
  ENV_PLACEHOLDER_RE.lastIndex = 0;
  for (let m = ENV_PLACEHOLDER_RE.exec(raw); m !== null; m = ENV_PLACEHOLDER_RE.exec(raw)) {
    if (m[1]) {
      found.push(m[1]);
    }
  }
  return found;
}

function toJsonMcpEntry(cfg: McpServerConfig, stripType = false): JsonMcpEntry {
  const entry: Record<string, unknown> = {};
  if (!stripType && cfg.transport) {
    entry.type = cfg.transport;
  }
  if (cfg.command) {
    entry.command = cfg.command;
  }
  if (cfg.args && cfg.args.length > 0) {
    entry.args = [...cfg.args];
  }
  if (cfg.cwd) {
    entry.cwd = cfg.cwd;
  }
  if (cfg.url) {
    entry.url = cfg.url;
  }
  if (cfg.env && Object.keys(cfg.env).length > 0) {
    entry.env = { ...cfg.env };
  }
  if (cfg.headers && Object.keys(cfg.headers).length > 0) {
    entry.headers = { ...cfg.headers };
  }
  return entry as JsonMcpEntry;
}

export function filterServersForTarget(
  servers: Array<[string, McpServerConfig]>,
  targetId: string,
  rejectSse: boolean,
  notices: SyncNotice[],
): Array<[string, McpServerConfig]> {
  if (!rejectSse) {
    return servers;
  }
  const kept: Array<[string, McpServerConfig]> = [];
  for (const [name, cfg] of servers) {
    if (cfg.transport === 'sse') {
      notices.push({
        level: 'warn',
        code: 'MCP_SSE_UNSUPPORTED',
        message: `跳过 ${targetId} MCP server "${name}"：Antigravity 不支持 legacy SSE 传输，请改用 Streamable HTTP 或 mcp-remote stdio 桥接`,
      });
      continue;
    }
    kept.push([name, cfg]);
  }
  return kept;
}

function parseJsonObjectOrThrow(
  raw: string | undefined,
  filePath: string,
): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      return { ...parsed };
    }
    throw new Error('Top-level JSON value must be an object');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AgentHubError(
      'CONFIG_PARSE_ERROR',
      `MCP JSON 解析失败 (${filePath}): ${reason}`,
      EXIT_CODES.USAGE,
    );
  }
}

export async function mergeJsonMcpFile(
  filePath: string,
  servers: Array<[string, McpServerConfig]>,
  rootKey = 'mcpServers',
  opts: { readonly stripType?: boolean; readonly staleKeysToRemove?: readonly string[] } = {},
): Promise<string> {
  const raw = await readTextIfExists(filePath);
  const root = parseJsonObjectOrThrow(raw, filePath);

  const currentMap = root[rootKey];
  const existingServers: Record<string, unknown> = isPlainObject(currentMap)
    ? { ...currentMap }
    : {};

  for (const staleKey of opts.staleKeysToRemove ?? []) {
    delete existingServers[staleKey];
  }
  for (const [name, cfg] of servers) {
    existingServers[name] = toJsonMcpEntry(cfg, Boolean(opts.stripType));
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
    if (cfg.cwd) {
      lines.push(`cwd = ${JSON.stringify(cfg.cwd)}`);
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

export async function mergeCodexTomlFile(
  filePath: string,
  servers: Array<[string, McpServerConfig]>,
): Promise<string> {
  const existing = (await readTextIfExists(filePath)) ?? '';
  const body = serializeCodexTomlBody(servers);
  return upsertManagedBlock(existing, body, {
    startMarker: CODEX_MCP_START,
    endMarker: CODEX_MCP_END,
    force: true,
  });
}

/**
 * 构造 AGY 项目级独占 Workspace Plugin（`.agents/plugins/agenthub-proj-<slug>-<hash6>/`）：
 * - 剥离 `type` 键、相对 `cwd` 转项目绝对路径、`sse` 告警跳过；
 * - 方案 A：`stdio` 同名透传 `FOO: "${FOO}"` 自动剥离由进程继承；
 *   非同名 `${VAR}` 与 HTTP header 占位符生成 `variables` 声明（严禁展开 `process.env` 写明文）。
 */
export function buildAgyWorkspacePlugin(
  servers: Array<[string, McpServerConfig]>,
  projectPath: string,
  hub: HubId,
  projectName: string,
  pluginsDirRel: string,
  targetId: TargetId,
  notices: SyncNotice[],
): { files: ProjectedFile[]; guide?: AgyPluginVariableGuide } {
  const validServers = filterServersForTarget(servers, targetId, true, notices);
  if (validServers.length === 0) {
    return { files: [] };
  }

  const pluginId = buildAgyProjectPluginId(hub, projectName);
  const cleanPluginsDir = pluginsDirRel.replaceAll('\\', '/').replace(/\/+$/, '');
  const pluginRelDir = `${cleanPluginsDir}/${pluginId}`;
  const pluginAbsDir = path.join(projectPath, pluginRelDir);

  const mcpServersObj: Record<string, JsonMcpEntry> = {};
  const variableMap = new Map<string, AgyPluginVariableSpec>();

  const recordVariable = (
    varName: string,
    envVar: string,
    serverName: string,
    sensitiveHint: boolean,
  ): void => {
    const existing = variableMap.get(varName);
    const sensitive =
      Boolean(existing?.sensitive) || sensitiveHint || SENSITIVE_NAME_RE.test(varName);
    if (!existing) {
      variableMap.set(varName, {
        name: varName,
        envVar,
        serverName,
        sensitive,
        description: `MCP server "${serverName}" variable for ${envVar}`,
      });
    } else if (sensitive && !existing.sensitive) {
      variableMap.set(varName, { ...existing, sensitive: true });
    }
  };

  for (const [serverName, cfg] of validServers) {
    const entry: Record<string, unknown> = {};
    if (cfg.command) {
      entry.command = cfg.command;
    }
    if (cfg.args && cfg.args.length > 0) {
      entry.args = [...cfg.args];
      for (const arg of cfg.args) {
        for (const varName of extractPlaceholders(arg)) {
          recordVariable(varName, 'args', serverName, false);
        }
      }
    }
    if (cfg.cwd) {
      entry.cwd = path.isAbsolute(cfg.cwd) ? cfg.cwd : path.resolve(projectPath, cfg.cwd);
    }
    if (cfg.url) {
      entry.url = cfg.url;
      for (const varName of extractPlaceholders(cfg.url)) {
        recordVariable(varName, 'url', serverName, false);
      }
    }

    const isStdio = cfg.command !== undefined || cfg.transport === 'stdio';
    if (cfg.env && Object.keys(cfg.env).length > 0) {
      const nextEnv: Record<string, string> = {};
      for (const [envKey, envVal] of Object.entries(cfg.env).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        if (isStdio && envVal.trim() === `\${${envKey}}`) {
          continue;
        }
        nextEnv[envKey] = envVal;
        for (const varName of extractPlaceholders(envVal)) {
          recordVariable(varName, envKey, serverName, SENSITIVE_NAME_RE.test(envKey));
        }
      }
      if (Object.keys(nextEnv).length > 0) {
        entry.env = nextEnv;
      }
    }

    if (cfg.headers && Object.keys(cfg.headers).length > 0) {
      const nextHeaders: Record<string, string> = {};
      for (const [headerKey, headerVal] of Object.entries(cfg.headers).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        nextHeaders[headerKey] = headerVal;
        for (const varName of extractPlaceholders(headerVal)) {
          recordVariable(
            varName,
            `header:${headerKey}`,
            serverName,
            SENSITIVE_NAME_RE.test(headerKey),
          );
        }
      }
      entry.headers = nextHeaders;
    }

    mcpServersObj[serverName] = entry as JsonMcpEntry;
  }

  const variables = Array.from(variableMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  const mcpPayload: Record<string, unknown> = { mcpServers: mcpServersObj };
  if (variables.length > 0) {
    mcpPayload.variables = variables.map((v) => ({
      name: v.name,
      description: v.description,
      sensitive: v.sensitive,
    }));
  }

  const pluginJsonRel = `${pluginRelDir}/plugin.json`;
  const mcpConfigRel = `${pluginRelDir}/mcp_config.json`;
  const mcpConfigAbs = path.join(projectPath, mcpConfigRel);

  const files: ProjectedFile[] = [
    {
      filePath: path.join(projectPath, pluginJsonRel),
      relativePath: pluginJsonRel,
      strategy: 'overwrite',
      content: `${JSON.stringify(
        {
          name: pluginId,
          description: `AgentHub Project MCP Plugin (${projectName})`,
        },
        null,
        2,
      )}\n`,
      target: targetId,
      kind: 'plugin-manifest',
      pluginDir: pluginAbsDir,
    },
    {
      filePath: mcpConfigAbs,
      relativePath: mcpConfigRel,
      strategy: 'overwrite',
      content: `${JSON.stringify(mcpPayload, null, 2)}\n`,
      target: targetId,
      kind: 'mcp',
      pluginDir: pluginAbsDir,
    },
  ];

  const guide: AgyPluginVariableGuide | undefined =
    variables.length > 0
      ? {
          pluginId,
          pluginDir: pluginAbsDir,
          mcpConfigPath: mcpConfigAbs,
          variables,
        }
      : undefined;

  return { files, ...(guide ? { guide } : {}) };
}

export async function isFileTrackedByGit(projectPath: string, filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(path.join(projectPath, '.git'));
    if (!st.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const rel = path.relative(projectPath, filePath).replaceAll('\\', '/');
  if (!rel || rel.startsWith('..')) {
    return false;
  }
  const res = await runProcess('git', ['ls-files', '--error-unmatch', '--', rel], {
    cwd: projectPath,
  });
  return res.code === 0;
}

/**
 * 安全删除共享 JSON 文件中的已移除托管键（`json-merge-managed`）：
 * - 绝不删除非托管 server 键或其他顶层字段；
 * - 宿主共享文件（`preserveFileWhenEmpty: true`）或 Git 已跟踪文件绝不删除整文件。
 */
export async function removeManagedJsonKeys(
  filePath: string,
  rootKey: string,
  keysToRemove: readonly string[],
  opts: RemoveManagedJsonKeysOptions = {},
): Promise<RemoveManagedJsonKeysResult> {
  if (keysToRemove.length === 0) {
    return { action: 'none', removedKeys: [] };
  }
  const raw = await readTextIfExists(filePath);
  if (raw === undefined || raw.trim() === '') {
    return { action: 'none', removedKeys: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { action: 'none', removedKeys: [] };
  }
  if (!isPlainObject(parsed)) {
    return { action: 'none', removedKeys: [] };
  }

  const root: Record<string, unknown> = { ...parsed };
  const currentMap = root[rootKey];
  if (!isPlainObject(currentMap)) {
    return { action: 'none', removedKeys: [] };
  }

  const nextServers: Record<string, unknown> = { ...currentMap };
  const removedKeys: string[] = [];
  for (const key of keysToRemove) {
    if (Object.hasOwn(nextServers, key)) {
      delete nextServers[key];
      removedKeys.push(key);
    }
  }
  if (removedKeys.length === 0) {
    return { action: 'none', removedKeys: [] };
  }

  if (Object.keys(nextServers).length === 0) {
    delete root[rootKey];
  } else {
    root[rootKey] = nextServers;
  }

  const isEmptyRoot = Object.keys(root).length === 0;
  const shouldKeepFile =
    Boolean(opts.preserveFileWhenEmpty) ||
    (isEmptyRoot && opts.projectPath !== undefined
      ? await isFileTrackedByGit(opts.projectPath, filePath)
      : false);

  if (isEmptyRoot && !shouldKeepFile) {
    if (!opts.dryRun) {
      await fs.unlink(filePath).catch(() => {});
    }
    return { action: 'removed', removedKeys };
  }

  if (!opts.dryRun) {
    await writeTextAtomic(filePath, `${JSON.stringify(root, null, 2)}\n`);
  }
  return { action: 'updated', removedKeys };
}

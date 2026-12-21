import {
  copyFile,
  lstat,
  mkdtemp,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import { runProcess } from '../../infra/shell.js';
import {
  DEFAULT_TARGETS,
  type MachineConfig,
  MachineConfigSchema,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  getHubPaths,
  type HubPaths,
  normalizeHubPath,
  resolveHubHome,
  saveBootstrapHome,
} from './home.js';
import { assertPathInsideHubDir, loadYamlWithSchema } from './loader.js';

export interface GlobalInitOptions {
  readonly home?: string;
  readonly force?: boolean;
  readonly targets?: TargetId[];
  readonly repo?: string;
  readonly branch?: string;
}

export interface GlobalInitResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly createdFiles: string[];
  readonly updatedFiles: string[];
  readonly bootstrapPath: string;
  readonly source: 'skeleton' | 'repo';
  readonly branch?: string;
}

const FLAT_CONFIG_YAML = [
  'version: 1',
  'description: Layer 0 global baseline',
  'rules:',
  '  - core/*',
  '# Add builtin:agent-hub-workflow to sync the official workflow skill with CLI upgrades',
  'skills: []',
  'agents: []',
  'mcp: []',
  '',
].join('\n');

const CORE_HABITS_MD = [
  '# Core Habits (Global Baseline)',
  '',
  '- Read target files before editing; keep changes focused and minimal.',
  '- Use UTF-8 (no BOM) and LF line endings for text files.',
  '- Never execute destructive git commands without explicit confirmation.',
  '',
].join('\n');

const DEFAULT_PROFILE_YAML = [
  'version: 1',
  'id: default',
  'description: Default stack template',
  'rules: []',
  'skills: []',
  'agents: []',
  'mcp: []',
  '',
].join('\n');

const FLAT_README_MD = [
  '# AgentHub Global Home',
  '',
  'Flat configuration hub for cross-project rules, skills, subagents, and MCP registries.',
  '',
  '## Layout',
  '',
  '- **`config.yaml`**: Layer 0 global baseline applied to user-level client configs.',
  '- **`rules/`**: Unified rules pool (supports subdirectories such as `core/`, `ts/`).',
  '- **`skills/`**: Unified skills pool (`<skill-name>/SKILL.md`).',
  '- **`agents/`**: Unified subagent pool (`*.md`).',
  '- **`mcp.yaml`**: Unified MCP server registry.',
  '- **`profiles/<id>.yaml`**: Single-file stack templates.',
  '- **`projects/<name>.yaml`**: Single-file per-project overrides (supports `inline_rules`).',
  '- **`.local/`**: Machine-local runtime state (`machine.yaml`, manifests, snapshots). Do not commit to Git.',
  '',
  '## Common Commands',
  '',
  '- `ahub sync` — Sync global baseline and all registered projects',
  '- `ahub sync --system` — Sync the global baseline only',
  '- `ahub project add <path>` — Register a project',
  '- `ahub doctor` — Run health, budget, dedup, and security checks',
  '- `ahub restore` — Rebuild machine-local `.local/machine.yaml` from the flat Global Home config',
  '- `ahub detach <project>` — Detach project projections',
  '',
].join('\n');

async function writeTracked(
  filePath: string,
  content: string,
  force: boolean,
  createdFiles: string[],
  updatedFiles: string[],
): Promise<void> {
  const existing = await readTextIfExists(filePath);
  if (existing !== undefined && !force) {
    return;
  }
  await writeTextAtomic(filePath, content);
  if (existing === undefined) {
    createdFiles.push(normalizeHubPath(filePath));
  } else {
    updatedFiles.push(normalizeHubPath(filePath));
  }
}

function buildDefaultMachine(targets?: readonly TargetId[]): MachineConfig {
  return {
    version: 1,
    global_targets: targets?.length ? [...targets] : [...DEFAULT_TARGETS],
    skill_link_mode: 'junction',
    projects: {},
  };
}

async function ensureTargetIsDirectoryOrMissing(
  homeDir: string,
): Promise<'missing' | 'empty' | 'non-empty'> {
  try {
    const info = await stat(homeDir);
    if (!info.isDirectory()) {
      throw new AgentHubError(
        'TARGET_NOT_DIRECTORY',
        `目标路径已存在但不是目录: ${homeDir}`,
        EXIT_CODES.USAGE,
        { hint: '请传入一个目录路径，或改用 -H <dir> 指定新的 Global Home 位置' },
      );
    }
    const entries = await readdir(homeDir);
    return entries.length > 0 ? 'non-empty' : 'empty';
  } catch (err) {
    if (err instanceof AgentHubError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'missing';
    }
    throw err;
  }
}

async function initFlatSkeleton(
  homeDir: string,
  paths: HubPaths,
  options: GlobalInitOptions,
): Promise<GlobalInitResult> {
  const force = Boolean(options.force);
  await ensureTargetIsDirectoryOrMissing(homeDir);

  const dirsToCreate = [
    paths.rulesDir,
    path.join(paths.rulesDir, 'core'),
    paths.skillsDir,
    paths.agentsDir,
    paths.profilesDir,
    paths.projectsDir,
    paths.localDir,
    paths.stateDir,
  ];
  for (const dir of dirsToCreate) {
    await ensureDir(dir);
  }

  const createdFiles: string[] = [];
  const updatedFiles: string[] = [];
  const machineContent = stringifyYaml(buildDefaultMachine(options.targets));

  await writeTracked(paths.configPath, FLAT_CONFIG_YAML, force, createdFiles, updatedFiles);
  await writeTracked(
    path.join(paths.profilesDir, 'default.yaml'),
    DEFAULT_PROFILE_YAML,
    force,
    createdFiles,
    updatedFiles,
  );
  await writeTracked(
    path.join(paths.rulesDir, 'core', '00-core-habits.md'),
    CORE_HABITS_MD,
    force,
    createdFiles,
    updatedFiles,
  );
  await writeTracked(
    paths.mcpPath,
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
    updatedFiles,
  );
  await writeTracked(
    path.join(paths.homeDir, 'README.md'),
    FLAT_README_MD,
    force,
    createdFiles,
    updatedFiles,
  );
  await writeTracked(paths.machineConfigPath, machineContent, force, createdFiles, updatedFiles);

  const bootstrapPath = await saveBootstrapHome(paths.homeDir);
  return {
    homeDir: paths.homeDir,
    paths,
    createdFiles,
    updatedFiles,
    bootstrapPath,
    source: 'skeleton',
  };
}

/** 契约 #9 的安全写入：仓库内 machine.yaml 缺失则新建，存在则校验并规范化补齐默认值。 */
async function ensureMachineConfigInDir(
  dir: string,
  targets?: readonly TargetId[],
): Promise<{ status: 'created' | 'updated'; filePath: string }> {
  const paths = getHubPaths(dir);
  await ensureDir(paths.localDir);
  await ensureDir(paths.stateDir);
  const raw = await readTextIfExists(paths.machineConfigPath);

  if (raw === undefined) {
    const machine = buildDefaultMachine(targets);
    await writeTextAtomic(paths.machineConfigPath, stringifyYaml(machine));
    return { status: 'created', filePath: paths.machineConfigPath };
  }

  let parsed: MachineConfig;
  try {
    parsed = await loadYamlWithSchema(paths.machineConfigPath, MachineConfigSchema, 'machine.yaml');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AgentHubError(
      'MACHINE_CONFIG_INVALID',
      `仓库内 .local/machine.yaml 校验失败: ${reason}`,
      EXIT_CODES.USAGE,
      {
        hint: '请修正或删除仓库内的 .local/machine.yaml（本机私有状态文件不应入库）后重试',
      },
    );
  }

  const normalized: MachineConfig = {
    version: 1,
    global_targets:
      parsed.global_targets.length > 0
        ? [...parsed.global_targets]
        : targets?.length
          ? [...targets]
          : [...DEFAULT_TARGETS],
    skill_link_mode: parsed.skill_link_mode,
    projects: parsed.projects,
  };
  await writeTextAtomic(paths.machineConfigPath, stringifyYaml(normalized));
  return { status: 'updated', filePath: paths.machineConfigPath };
}

function redactGitOutput(text: string): string {
  return text
    .replace(/\b(https?:\/\/)[^/@\s]+@/gi, '$1***@')
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
    .slice(0, 3)
    .join(' | ')
    .slice(0, 500);
}

/**
 * Fail-Closed 符号链接边界校验：确认链接目标（词法解析 + 真实路径）严格位于中心库根目录内。
 * 用于从远程配置仓库初始化 Global Home 时，拒绝把指向库外的符号链接复制进本地。
 */
export async function assertSymlinkInsideHub(
  linkPath: string,
  linkTarget: string,
  hubRoot: string,
): Promise<void> {
  const resolvedTarget = path.resolve(path.dirname(linkPath), linkTarget);
  try {
    await assertPathInsideHubDir(
      resolvedTarget,
      hubRoot,
      `符号链接 "${path.relative(hubRoot, linkPath)}" 的目标`,
    );
  } catch (err) {
    if (err instanceof AgentHubError && err.code === 'ISOLATION_VIOLATION') {
      throw new AgentHubError(
        'ISOLATION_VIOLATION',
        `符号链接 "${linkTarget}" 的目标越界，拒绝写入 Global Home`,
        EXIT_CODES.ERROR,
        { hint: '请移除指向中心库外部的符号链接，或将其改为库内相对路径' },
      );
    }
    throw err;
  }
}

async function copyDirMerge(
  srcDir: string,
  destDir: string,
  hubRoot: string = srcDir,
): Promise<void> {
  await ensureDir(destDir);
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(destDir, entry.name);
    const info = await lstat(from);
    if (info.isDirectory()) {
      await copyDirMerge(from, to, hubRoot);
    } else if (info.isSymbolicLink()) {
      const linkTarget = await readlink(from);
      // 越界链接 fail-closed：AgentHubError 向外传播，不写入任何链接。
      await assertSymlinkInsideHub(from, linkTarget, hubRoot);
      try {
        await symlink(linkTarget, to);
      } catch {
        // 无法创建符号链接时跳过该条目，避免阻断初始化
      }
    } else if (info.isFile()) {
      await ensureDir(path.dirname(to));
      await copyFile(from, to);
    }
  }
}

async function initFromRepo(
  homeDir: string,
  paths: HubPaths,
  options: GlobalInitOptions,
): Promise<GlobalInitResult> {
  const force = Boolean(options.force);
  const repo = options.repo?.trim() ?? '';
  const branch = options.branch?.trim() || undefined;
  if (!repo) {
    throw new AgentHubError('INVALID_REPO_URL', '--repo 不能为空', EXIT_CODES.USAGE, {
      hint: '请传入有效的 Git 仓库地址（HTTPS、SSH 或本地路径）',
    });
  }
  if (branch === undefined && options.branch !== undefined) {
    throw new AgentHubError('INVALID_BRANCH_NAME', '--branch 不能为空', EXIT_CODES.USAGE, {
      hint: '请传入有效的分支名称，或省略 --branch 使用默认分支',
    });
  }

  const targetState = await ensureTargetIsDirectoryOrMissing(homeDir);
  if (targetState === 'non-empty' && !force) {
    throw new AgentHubError(
      'TARGET_NOT_EMPTY',
      `目标目录非空，已安全中止初始化: ${homeDir}`,
      EXIT_CODES.CONFLICT,
      {
        hint: '请先清空目标目录或改用空目录；如需覆盖同名文件可追加 --force（不会删除目录内其他文件）',
      },
    );
  }

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-clone-'));
  const cloneDir = path.join(tempRoot, 'repo');
  const createdFiles: string[] = [];
  const updatedFiles: string[] = [];

  try {
    const args = ['clone', '--depth', '1'];
    if (branch) {
      args.push('--branch', branch, '--single-branch');
    }
    args.push('--', repo, cloneDir);
    const result = await runProcess('git', args);
    if (result.code !== 0) {
      const detail = redactGitOutput(result.stderr || result.stdout) || `git 退出码 ${result.code}`;
      throw new AgentHubError(
        'REPO_CLONE_FAILED',
        `拉取远程配置仓库失败${branch ? `（分支 ${branch}）` : ''}: ${detail}`,
        EXIT_CODES.ERROR,
        {
          hint: '请检查仓库地址、分支名称与网络/Git 环境后重试；目标目录未被修改',
        },
      );
    }

    const machineResult = await ensureMachineConfigInDir(cloneDir, options.targets);

    await ensureDir(path.dirname(homeDir));
    if (targetState === 'missing') {
      try {
        await rename(cloneDir, homeDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
          throw err;
        }
        await copyDirMerge(cloneDir, homeDir);
      }
    } else {
      await copyDirMerge(cloneDir, homeDir);
    }

    const machineTarget = paths.machineConfigPath;
    if (machineResult.status === 'created') {
      createdFiles.push(machineTarget);
    } else {
      updatedFiles.push(machineTarget);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  const bootstrapPath = await saveBootstrapHome(paths.homeDir);
  return {
    homeDir: paths.homeDir,
    paths,
    createdFiles,
    updatedFiles,
    bootstrapPath,
    source: 'repo',
    ...(branch ? { branch } : {}),
  };
}

/**
 * 初始化扁平 Global Home：
 * - 默认生成扁平骨架（config.yaml、rules/、skills/、agents/、mcp.yaml、profiles/、projects/、.local/machine.yaml）；
 * - 指定 `repo` 时从 Git 仓库（可选分支）拉取配置库，校验/补齐 `.local/machine.yaml` 并写入 `bootstrap.json`。
 *   目标目录非空且未传 `force` 时安全阻断；`force` 仅覆盖同名文件，不删除目录内其他文件。
 */
export async function initGlobalHome(options: GlobalInitOptions = {}): Promise<GlobalInitResult> {
  if (options.branch !== undefined && options.repo === undefined) {
    throw new AgentHubError(
      'INVALID_OPTIONS',
      '--branch 仅在配合 --repo 使用时有效',
      EXIT_CODES.USAGE,
      { hint: '请补充 --repo <url>，或移除 --branch 参数' },
    );
  }

  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const paths = getHubPaths(homeDir);

  if (options.repo !== undefined) {
    return initFromRepo(paths.homeDir, paths, options);
  }
  return initFlatSkeleton(paths.homeDir, paths, options);
}

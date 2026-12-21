import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type HubId,
  type MachineConfig,
  type ProjectBinding,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { type GlobalInitOptions, type GlobalInitResult, initGlobalHome } from './global-init.js';
import {
  getHubPaths,
  type HubPaths,
  normalizeHubPath,
  resolveHubHome,
  saveBootstrapHome,
} from './home.js';
import { collectMissingMcpEnvVars, type MissingMcpEnvVar } from './hub-detach.js';
import {
  readLegacyMachineCompat,
  serializeMachineWithLegacyHubs,
} from './legacy-machine-compat.js';
import {
  discoverHubs,
  loadMachineConfig,
  loadOverlayConfig,
  loadProjectOverride,
} from './loader.js';

export {
  type AgyPluginCleanupReminder,
  collectMissingMcpEnvVars,
  type DetachedHubProject,
  type DetachHubOptions,
  type DetachHubResult,
  detachNamedHub,
  type MissingMcpEnvVar,
} from './hub-detach.js';

export type InitHubOptions = GlobalInitOptions;

export interface HubInitResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly createdFiles: string[];
  readonly bootstrapPath: string;
}

export interface InitRepoLocalOptions {
  readonly dir?: string;
  readonly force?: boolean;
  readonly targets?: TargetId[];
}

export interface RepoLocalInitResult {
  readonly projectDir: string;
  readonly configDir: string;
  readonly createdFiles: string[];
}

export interface RestoreHubOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface HubRestoreResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly hasSystemDir: boolean;
  readonly discoveredHubs: Array<{ id: HubId; dir: string; isolated: boolean }>;
  readonly projectCount: number;
  readonly missingProjectPaths: Array<{ name: string; path: string }>;
  readonly missingEnvVars: MissingMcpEnvVar[];
  readonly bootstrapPath: string;
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function writeIfMissingOrForce(
  filePath: string,
  content: string,
  force: boolean,
  createdFiles: string[],
): Promise<void> {
  if (!force) {
    const existing = await readTextIfExists(filePath);
    if (existing !== undefined) {
      return;
    }
  }
  await writeTextAtomic(filePath, content);
  createdFiles.push(normalizeHubPath(filePath));
}

/** 在目标项目初始化单仓自包含 `.agenthub/` 骨架（`ahub init` 默认模式）。 */
export async function initRepoLocal(
  options: InitRepoLocalOptions = {},
): Promise<RepoLocalInitResult> {
  const projectDir = normalizeHubPath(options.dir ?? process.cwd());
  const force = Boolean(options.force);
  const targets = options.targets?.length
    ? [...options.targets]
    : ['agy', 'claude', 'cursor', 'codex'];
  const configDir = normalizeHubPath(path.join(projectDir, '.agenthub'));

  await ensureDir(path.join(configDir, 'rules'));
  await ensureDir(path.join(configDir, 'skills'));
  await ensureDir(path.join(configDir, 'agents'));

  const createdFiles: string[] = [];
  await writeIfMissingOrForce(
    path.join(configDir, 'config.yaml'),
    stringifyYaml({
      version: 1,
      targets,
      rules: ['00-project.md'],
      skills: [],
      agents: [],
      mcp: [],
      settings: {
        permissions: {
          allow: [],
        },
      },
      ignore: [],
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(configDir, 'rules', '00-project.md'),
    [
      '# Project Rules',
      '',
      '- Describe project architecture, build/test commands, and conventions here.',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(configDir, 'mcp.yaml'),
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
  );

  return { projectDir, configDir, createdFiles };
}

/**
 * 过渡期旧版多 Hub 骨架初始化（`system/`、`hubs/default/` 与 `.local/machine.yaml`），
 * 仅供尚未迁移的旧命令与旧测试夹具沿用；CLI `ahub init --global` 使用 `initHub`/扁平骨架。
 * 待 #12 移除多 Hub 命令后删除。
 */
export async function initLegacyHub(options: InitHubOptions = {}): Promise<HubInitResult> {
  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const force = Boolean(options.force);
  const paths = getHubPaths(homeDir);
  const defaultHubDir = path.join(paths.hubsDir, 'default');
  const globalTargets = options.targets?.length ? [...options.targets] : [...DEFAULT_TARGETS];

  const dirsToCreate = [
    path.join(paths.systemDir, 'rules'),
    path.join(paths.systemDir, 'skills'),
    path.join(paths.systemDir, 'agents'),
    path.join(defaultHubDir, 'profiles', 'default', 'rules'),
    path.join(defaultHubDir, 'skills'),
    path.join(defaultHubDir, 'agents'),
    path.join(defaultHubDir, 'mcp'),
    path.join(defaultHubDir, 'overlays'),
    paths.localDir,
    paths.stateDir,
  ];
  for (const dir of dirsToCreate) {
    await ensureDir(dir);
  }

  const createdFiles: string[] = [];

  await writeIfMissingOrForce(
    path.join(paths.systemDir, 'config.yaml'),
    [
      'version: 1',
      'description: Layer 0 system-wide baseline',
      'rules:',
      '  - 00-core-habits.md',
      '# 可添加 builtin:agent-hub-workflow 随 CLI 升级自动同步官方工作流技能',
      'skills: []',
      'agents: []',
      'mcp: []',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.systemDir, 'rules', '00-core-habits.md'),
    [
      '# Core Habits (Layer 0)',
      '',
      '- Read target files before editing; keep changes focused and minimal.',
      '- Use UTF-8 (no BOM) and LF line endings for text files.',
      '- Never execute destructive git commands without explicit confirmation.',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.systemDir, 'mcp.yaml'),
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(defaultHubDir, 'hub.yaml'),
    stringifyYaml({
      version: 1,
      id: 'default',
      description: 'Default named configuration hub',
      isolated: false,
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(defaultHubDir, 'profiles', 'default', 'profile.yaml'),
    stringifyYaml({
      version: 1,
      id: 'default',
      description: 'Default baseline profile',
      extends: [],
      rules: [],
      skills: [],
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.homeDir, 'README.md'),
    [
      '# AgentHub Global Home',
      '',
      'Central configuration hub for cross-project rules, skills, subagents, and MCP registries.',
      '',
      '## Layout (v1.0)',
      '',
      '- **`system/`**: Layer 0 global baseline applied to user-level client configs.',
      '- **`hubs/<id>/`**: Named configuration hubs (e.g. `default`, `personal`, `work`, `oss`). Set `isolated: true` in `hub.yaml` for strict domain isolation.',
      '- **`.local/`**: Machine-local runtime state (`machine.yaml`, manifests, snapshots). Do not commit to Git.',
      '',
      '## Common Commands',
      '',
      '- `ahub sync` — Sync system baseline and all registered projects',
      '- `ahub sync --system` — Sync Layer 0 system baseline only',
      '- `ahub project add <path>` — Register a project',
      '- `ahub doctor` — Run health, budget, dedup, and isolation checks',
      '- `ahub detach <project>` / `ahub detach --hub <id>` — Detach project or hub projections',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  const defaultMachine: MachineConfig = {
    version: 1,
    global_targets: globalTargets,
    skill_link_mode: 'junction',
    projects: {},
  };

  await writeIfMissingOrForce(
    paths.machineConfigPath,
    stringifyYaml(defaultMachine),
    force,
    createdFiles,
  );

  const bootstrapPath = await saveBootstrapHome(paths.homeDir);
  return { homeDir: paths.homeDir, paths, createdFiles, bootstrapPath };
}

/**
 * 初始化扁平 Global Home（默认生成扁平骨架；传入 `repo` 时从远程 Git 仓库拉取）。
 * 与 `ahub init --global` CLI 行为一致。
 */
export async function initHub(options: InitHubOptions = {}): Promise<GlobalInitResult> {
  return initGlobalHome(options);
}

async function scanHubOverlays(
  hubDir: string,
  hubId: HubId,
  isolated: boolean,
  projects: Record<string, ProjectBinding>,
  projectHubs: Record<string, string>,
): Promise<void> {
  const overlaysDir = path.join(hubDir, 'overlays');
  if (!(await dirExists(overlaysDir))) {
    return;
  }
  const entries = await readdir(overlaysDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const overlayYamlPath = path.join(overlaysDir, entry.name, 'overlay.yaml');
    const text = await readTextIfExists(overlayYamlPath);
    if (!text) {
      continue;
    }
    const overlay = await loadOverlayConfig(overlayYamlPath);
    const projName = overlay.name ?? entry.name;
    if (!projects[projName]) {
      projects[projName] = {
        path: '',
        profile: overlay.profile,
        targets: overlay.targets ?? [...DEFAULT_TARGETS],
        git_exclude: overlay.git_exclude ?? isolated,
      };
      projectHubs[projName] = hubId;
    }
  }
}

/**
 * 新机克隆 Global Home 仓库后重建 `.local/machine.yaml`（自动发现旧版 `hubs/<id>/` 覆盖层）。
 */
export async function restoreHub(options: RestoreHubOptions = {}): Promise<HubRestoreResult> {
  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const paths = getHubPaths(homeDir);

  const existingText = await readTextIfExists(paths.machineConfigPath);
  const existingMachine = existingText
    ? await loadMachineConfig(paths.machineConfigPath)
    : undefined;
  const legacyCompat = existingText
    ? await readLegacyMachineCompat(paths.machineConfigPath)
    : { projectHubs: {} };

  const hasSystemDir = await dirExists(paths.systemDir);
  const hasFlatHome =
    (await dirExists(paths.profilesDir)) ||
    (await dirExists(paths.projectsDir)) ||
    (await readTextIfExists(paths.configPath)) !== undefined;
  const hubMap = await discoverHubs(paths);

  if (!hasSystemDir && hubMap.size === 0 && !hasFlatHome) {
    throw new AgentHubError(
      'HUB_NOT_FOUND',
      `还原失败：${paths.homeDir} 下未找到 config.yaml、profiles/、projects/（或旧版 system/、hubs/）`,
      2,
    );
  }

  await ensureDir(paths.localDir);
  await ensureDir(paths.stateDir);

  const mergedProjects: Record<string, ProjectBinding> = {
    ...(existingMachine?.projects ?? {}),
  };
  const projectHubs: Record<string, string> = { ...legacyCompat.projectHubs };

  for (const hub of hubMap.values()) {
    await scanHubOverlays(hub.dir, hub.id, hub.manifest.isolated, mergedProjects, projectHubs);
  }

  // 扁平中心库：扫描 projects/<name>.yaml 重建本机项目绑定（无 hub 字段，path 待新机回填）
  try {
    const projectEntries = (await readdir(paths.projectsDir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    for (const entry of projectEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.yaml')) {
        continue;
      }
      const projName = entry.name.slice(0, -'.yaml'.length);
      if (mergedProjects[projName]) {
        continue;
      }
      const override = await loadProjectOverride(paths.homeDir, projName);
      mergedProjects[override.name ?? projName] = {
        path: '',
        profile: override.profile ?? 'default',
        targets: override.targets
          ? [...override.targets]
          : existingMachine?.global_targets.length
            ? [...existingMachine.global_targets]
            : [...DEFAULT_TARGETS],
        git_exclude: override.git_exclude ?? false,
      };
    }
  } catch {
    // projects/ 目录缺失时跳过扁平项目发现
  }

  const missingProjectPaths: Array<{ name: string; path: string }> = [];
  for (const [name, binding] of Object.entries(mergedProjects)) {
    if (!binding.path || !(await dirExists(binding.path))) {
      missingProjectPaths.push({ name, path: binding.path });
    }
  }

  const rebuilt: MachineConfig = {
    version: 1,
    global_targets: existingMachine?.global_targets ?? [...DEFAULT_TARGETS],
    skill_link_mode: existingMachine?.skill_link_mode ?? 'junction',
    projects: mergedProjects,
  };

  await writeTextAtomic(
    paths.machineConfigPath,
    serializeMachineWithLegacyHubs(rebuilt, projectHubs),
  );
  const bootstrapPath = await saveBootstrapHome(paths.homeDir);
  const missingEnvVars = await collectMissingMcpEnvVars(paths.homeDir, options.env ?? process.env);

  const discoveredHubs = Array.from(hubMap.values()).map((h) => ({
    id: h.id,
    dir: h.dir,
    isolated: h.manifest.isolated,
  }));

  return {
    homeDir: paths.homeDir,
    paths,
    hasSystemDir,
    discoveredHubs,
    projectCount: Object.keys(mergedProjects).length,
    missingProjectPaths,
    missingEnvVars,
    bootstrapPath,
  };
}

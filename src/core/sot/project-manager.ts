import { rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type ProjectBinding,
  ProjectOverrideSchema,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths, normalizeHubPath } from './home.js';
import { loadMachineConfig } from './loader.js';

export interface AddProjectOptions {
  readonly path: string;
  readonly name?: string;
  readonly profile?: string;
  readonly targets?: TargetId[];
  readonly gitExclude?: boolean;
}

export interface AddProjectResult {
  readonly name: string;
  readonly binding: ProjectBinding;
  /** 扁平单项目补丁文件路径 `<home>/projects/<name>.yaml`。 */
  readonly projectFile: string;
  /** 首次纳管时是否新生成了项目补丁模版。 */
  readonly projectFileCreated: boolean;
}

export interface ProjectListItem {
  readonly name: string;
  readonly path: string;
  readonly profile: string;
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
  readonly pathExists: boolean;
}

export interface RemoveProjectOptions {
  readonly purgeOverlay?: boolean;
}

export interface RemovedProjectInfo {
  readonly name: string;
  readonly binding: ProjectBinding;
  readonly fingerprintRemoved?: boolean;
  /** `projects/<name>.yaml` 是否存在。 */
  readonly projectFileExisted?: boolean;
  /** 是否随 `--purge-overlay` 清理了 `projects/<name>.yaml`。 */
  readonly projectFilePurged?: boolean;
}

async function assertDirectoryExists(dirPath: string): Promise<void> {
  try {
    const info = await stat(dirPath);
    if (!info.isDirectory()) {
      throw new AgentHubError('CONFIG_VALIDATION_ERROR', `目标路径不是目录: ${dirPath}`, 2);
    }
  } catch (err) {
    if (err instanceof AgentHubError) {
      throw err;
    }
    throw new AgentHubError('CONFIG_NOT_FOUND', `项目目录不存在: ${dirPath}`, 2);
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function assertSafeProjectName(name: string): void {
  if (name.trim() === '' || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `无效的项目名称 "${name}"：不得包含路径分隔符或越界路径`,
      2,
    );
  }
}

function assertProfileName(profile: string): void {
  if (
    profile.trim() === '' ||
    profile.includes('/') ||
    profile.includes('\\') ||
    profile.includes('..')
  ) {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `无效的 Profile 名称 "${profile}"`, 2, {
      hint: '请使用 profiles/<id>.yaml 的单文件 Profile 名称（如 ts-cli）',
    });
  }
}

function buildProjectTemplate(
  projectName: string,
  profile: string,
  gitExclude: boolean | undefined,
): string {
  const lines = ['version: 1', `name: ${projectName}`, `profile: ${profile}`];
  if (gitExclude === true) {
    lines.push('git_exclude: true');
  }
  lines.push(
    '# 在此追加项目私有覆盖（rules / skills / agents / mcp / settings / ignore）：',
    'inline_rules: |',
    `  # ${projectName} 项目覆盖规则`,
    '  <!-- 仅记录本项目特有事实（端口、环境变量、模块边界），严格控制 <= 60 行 -->',
    '',
  );
  return lines.join('\n');
}

async function assertFlatProfileExists(profilesDir: string, profile: string): Promise<void> {
  const profilePath = path.join(profilesDir, `${profile}.yaml`);
  if ((await readTextIfExists(profilePath)) === undefined) {
    throw new AgentHubError('PROFILE_NOT_FOUND', `未找到 Profile 配置文件: ${profilePath}`, 2, {
      hint: `请先在 ${profilesDir} 下创建 ${profile}.yaml（或通过 --profile 指定已有 Profile）`,
    });
  }
}

/** 纳管项目：生成 `<home>/projects/<name>.yaml` 单文件补丁模版并写入 `.local/machine.yaml`（无 hub 字段）。 */
export async function addProject(
  homeDir: string,
  opts: AddProjectOptions,
): Promise<AddProjectResult> {
  const normalizedPath = normalizeHubPath(opts.path);
  await assertDirectoryExists(normalizedPath);

  const projectName = opts.name?.trim() || path.basename(normalizedPath);
  assertSafeProjectName(projectName);
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);

  if (machine.projects[projectName]) {
    throw new AgentHubError(
      'PROJECT_ALREADY_EXISTS',
      `项目名称 "${projectName}" 已注册在 machine.yaml 中`,
      2,
    );
  }

  const targetKey = pathIdentityKey(normalizedPath);
  for (const [existingName, existingBinding] of Object.entries(machine.projects)) {
    if (existingBinding.path && pathIdentityKey(existingBinding.path) === targetKey) {
      throw new AgentHubError(
        'PROJECT_ALREADY_EXISTS',
        `项目路径 "${normalizedPath}" 已被 "${existingName}" 纳管`,
        2,
      );
    }
  }

  const projectFile = path.join(paths.projectsDir, `${projectName}.yaml`);
  const existingOverrideText = await readTextIfExists(projectFile);
  let existingProfile: string | undefined;
  if (existingOverrideText !== undefined) {
    const parsed = ProjectOverrideSchema.safeParse(parseYaml(existingOverrideText) ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new AgentHubError(
        'CONFIG_VALIDATION_ERROR',
        `项目补丁校验失败 (${projectFile}): ${issue}`,
        2,
      );
    }
    existingProfile = parsed.data.profile;
  }

  if (existingProfile && opts.profile?.trim() && existingProfile !== opts.profile.trim()) {
    throw new AgentHubError(
      'PROJECT_OVERRIDE_CONFLICT',
      `项目补丁 ${projectFile} 已声明 profile "${existingProfile}"，与 --profile "${opts.profile.trim()}" 不一致`,
      2,
      { hint: `请直接修改 ${projectFile} 中的 profile 字段，或移除 --profile 使用补丁声明值` },
    );
  }
  const profile = opts.profile?.trim() || existingProfile || 'default';
  assertProfileName(profile);
  await assertFlatProfileExists(paths.profilesDir, profile);

  const targets = opts.targets?.length
    ? [...opts.targets]
    : machine.global_targets.length > 0
      ? [...machine.global_targets]
      : [...DEFAULT_TARGETS];
  const gitExclude = opts.gitExclude ?? false;

  const binding: ProjectBinding = {
    path: normalizedPath,
    profile,
    targets,
    git_exclude: gitExclude,
  };

  await ensureDir(paths.projectsDir);
  await ensureDir(paths.localDir);

  let projectFileCreated = false;
  if (existingOverrideText === undefined) {
    await writeTextAtomic(projectFile, buildProjectTemplate(projectName, profile, opts.gitExclude));
    projectFileCreated = true;
  }

  const updatedMachine = {
    ...machine,
    projects: {
      ...machine.projects,
      [projectName]: binding,
    },
  };
  await writeTextAtomic(paths.machineConfigPath, stringifyYaml(updatedMachine));

  return {
    name: projectName,
    binding,
    projectFile: normalizeHubPath(projectFile),
    projectFileCreated,
  };
}

/** 列出全部已纳管项目及其本地路径状态（扁平绑定信息）。 */
export async function listProjects(homeDir: string): Promise<ProjectListItem[]> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const items: ProjectListItem[] = [];

  for (const [name, binding] of Object.entries(machine.projects)) {
    const pathExists = binding.path ? await dirExists(binding.path) : false;
    items.push({
      name,
      path: binding.path,
      profile: binding.profile,
      targets: [...binding.targets],
      gitExclude: binding.git_exclude,
      pathExists,
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** 从 `.local/machine.yaml` 解绑指定项目，清理状态指纹，可选清理 `projects/<name>.yaml` 补丁文件。 */
export async function removeProject(
  homeDir: string,
  name: string,
  opts: RemoveProjectOptions = {},
): Promise<RemovedProjectInfo> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  let resolvedName = name;
  let existing = machine.projects[resolvedName];

  if (!existing) {
    const targetKey = pathIdentityKey(normalizeHubPath(name));
    const matched = Object.entries(machine.projects).filter(
      ([, binding]) => binding.path && pathIdentityKey(binding.path) === targetKey,
    );
    if (matched.length === 1 && matched[0]) {
      resolvedName = matched[0][0];
      existing = matched[0][1];
    }
  }

  if (!existing) {
    throw new AgentHubError('PROJECT_NOT_FOUND', `项目 "${name}" 未在 machine.yaml 中注册`, 2);
  }

  const remaining = { ...machine.projects };
  delete remaining[resolvedName];

  await writeTextAtomic(
    paths.machineConfigPath,
    stringifyYaml({
      ...machine,
      projects: remaining,
    }),
  );

  let fingerprintRemoved = false;
  const fingerprintPath = path.join(paths.stateDir, 'fingerprints', `${resolvedName}.json`);
  try {
    await unlink(fingerprintPath);
    fingerprintRemoved = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const projectFile = path.join(paths.projectsDir, `${resolvedName}.yaml`);
  let projectFileExisted = false;
  let projectFilePurged = false;
  try {
    const s = await stat(projectFile);
    projectFileExisted = s.isFile();
  } catch {
    // 文件不存在
  }

  if (projectFileExisted && opts.purgeOverlay) {
    await rm(projectFile, { force: true });
    projectFilePurged = true;
  }

  return {
    name: resolvedName,
    binding: existing,
    fingerprintRemoved,
    projectFileExisted,
    projectFilePurged,
  };
}

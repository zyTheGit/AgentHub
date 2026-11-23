import { rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type HubKind,
  type OverlayConfig,
  type ProjectBinding,
  type TargetId,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths, normalizeHubPath } from './home.js';
import { loadMachineConfig } from './loader.js';
import { type DetectedStack, detectProjectStack } from './stack-detector.js';

export interface AddProjectOptions {
  readonly path: string;
  readonly name?: string;
  readonly hub?: HubKind;
  readonly profile?: string;
  readonly targets?: TargetId[];
  readonly gitExclude?: boolean;
}

export interface AddProjectResult {
  readonly name: string;
  readonly binding: ProjectBinding;
  readonly detected: DetectedStack;
  readonly overlayCreated: boolean;
}

export interface ProjectListItem {
  readonly name: string;
  readonly hub: HubKind;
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
  readonly overlayPurged?: boolean;
  readonly overlayExisted?: boolean;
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

/** 纳管项目：自动探测技术栈、生成薄 Overlay 并写入 machine.local.yaml。 */
export async function addProject(
  homeDir: string,
  opts: AddProjectOptions,
): Promise<AddProjectResult> {
  const normalizedPath = normalizeHubPath(opts.path);
  await assertDirectoryExists(normalizedPath);

  const projectName = opts.name?.trim() || path.basename(normalizedPath);
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);

  if (machine.projects[projectName]) {
    throw new AgentHubError(
      'PROJECT_ALREADY_EXISTS',
      `项目名称 "${projectName}" 已注册在 machine.local.yaml 中`,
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

  const detected = await detectProjectStack(normalizedPath, { paths });
  const hub = opts.hub ?? detected.hub;
  const profile = opts.profile?.trim() || detected.profile;
  const globalTargets = Array.isArray(machine.targets) ? machine.targets : machine.targets.global;
  const targets = opts.targets?.length
    ? [...opts.targets]
    : globalTargets.length > 0
      ? [...globalTargets]
      : [...DEFAULT_TARGETS];
  const gitExclude = opts.gitExclude ?? (hub === 'company' ? true : detected.gitExclude);

  const binding: ProjectBinding = {
    hub,
    path: normalizedPath,
    profile,
    targets,
    git_exclude: gitExclude,
  };

  const hubDir = hub === 'personal' ? paths.personalDir : paths.companyDir;
  const overlayDir = path.join(hubDir, 'overlays', projectName);
  await ensureDir(overlayDir);

  let overlayCreated = false;
  const overlayYamlPath = path.join(overlayDir, 'overlay.yaml');
  if ((await readTextIfExists(overlayYamlPath)) === undefined) {
    const overlayDoc: OverlayConfig = {
      name: projectName,
      hub,
      profile,
      git_exclude: gitExclude,
    };
    await writeTextAtomic(overlayYamlPath, stringifyYaml(overlayDoc));
    overlayCreated = true;
  }

  const overlayMdPath = path.join(overlayDir, 'overlay.md');
  if ((await readTextIfExists(overlayMdPath)) === undefined) {
    await writeTextAtomic(
      overlayMdPath,
      [
        `# ${projectName} 项目覆盖规则`,
        '',
        '<!-- 仅记录本项目特有事实（端口、环境变量、模块边界），严格控制 ≤60 行 -->',
        '',
      ].join('\n'),
    );
    overlayCreated = true;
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
    detected,
    overlayCreated,
  };
}

/** 列出全部已纳管项目及其本地路径状态。 */
export async function listProjects(homeDir: string): Promise<ProjectListItem[]> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const items: ProjectListItem[] = [];

  for (const [name, binding] of Object.entries(machine.projects)) {
    const pathExists = binding.path ? await dirExists(binding.path) : false;
    items.push({
      name,
      hub: binding.hub,
      path: binding.path,
      profile: binding.profile,
      targets: [...binding.targets],
      gitExclude: binding.git_exclude,
      pathExists,
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** 从 machine.local.yaml 解绑指定项目（可选清理 SoT overlay 覆盖层），并清理状态指纹。 */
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
    throw new AgentHubError(
      'PROJECT_NOT_FOUND',
      `项目 "${name}" 未在 machine.local.yaml 中注册`,
      2,
    );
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

  const hubDir = existing.hub === 'personal' ? paths.personalDir : paths.companyDir;
  const overlayDir = path.join(hubDir, 'overlays', resolvedName);
  let overlayExisted = false;
  let overlayPurged = false;
  try {
    const s = await stat(overlayDir);
    overlayExisted = s.isDirectory();
  } catch {
    // 目录不存在
  }

  if (overlayExisted && opts.purgeOverlay) {
    await rm(overlayDir, { recursive: true, force: true });
    overlayPurged = true;
  }

  return {
    name: resolvedName,
    binding: existing,
    fingerprintRemoved,
    overlayExisted,
    overlayPurged,
  };
}

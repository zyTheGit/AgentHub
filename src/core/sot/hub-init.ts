import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import {
  DEFAULT_TARGETS,
  type HubKind,
  type MachineConfig,
  type ProjectBinding,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import {
  getHubPaths,
  type HubPaths,
  normalizeHubPath,
  resolveHubHome,
  saveBootstrapHome,
} from './home.js';
import { loadHubManifest, loadMachineConfig, loadOverlayConfig } from './loader.js';

export interface InitHubOptions {
  readonly home?: string;
  readonly force?: boolean;
}

export interface HubInitResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly createdFiles: string[];
  readonly bootstrapPath: string;
}

export interface RestoreHubOptions {
  readonly home?: string;
}

export interface HubRestoreResult {
  readonly homeDir: string;
  readonly paths: HubPaths;
  readonly projectCount: number;
  readonly missingProjectPaths: Array<{ name: string; path: string }>;
  readonly bootstrapPath: string;
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const s = await stat(dirPath);
    return s.isDirectory();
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

/**
 * 初始化双库（personal / company）与本机状态（.local/machine.local.yaml）骨架，
 * 并写入 ~/.config/agent-hub/bootstrap.json。
 */
export async function initHub(options: InitHubOptions = {}): Promise<HubInitResult> {
  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const force = Boolean(options.force);
  const paths = getHubPaths(homeDir);

  const dirsToCreate = [
    path.join(paths.personalDir, 'global', 'rules'),
    path.join(paths.personalDir, 'profiles', 'personal-dev', 'rules'),
    path.join(paths.personalDir, 'skills'),
    path.join(paths.personalDir, 'overlays'),
    path.join(paths.companyDir, 'profiles'),
    path.join(paths.companyDir, 'skills'),
    path.join(paths.companyDir, 'agents'),
    path.join(paths.companyDir, 'mcp'),
    path.join(paths.companyDir, 'overlays'),
    paths.localDir,
    paths.pendingDir,
    paths.stateDir,
  ];
  for (const dir of dirsToCreate) {
    await ensureDir(dir);
  }

  const createdFiles: string[] = [];

  await writeIfMissingOrForce(
    path.join(paths.personalDir, 'hub.yaml'),
    stringifyYaml({
      id: 'personal',
      visibility: 'private',
      description: 'Personal AI Agent Hub (Layer 0 global & personal profiles)',
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.companyDir, 'hub.yaml'),
    stringifyYaml({
      id: 'company',
      visibility: 'internal-only',
      description: 'Company AI Agent Hub (physically isolated internal rules & skills)',
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.personalDir, 'global', 'rules', '00-core-habits.md'),
    [
      '# Core Habits (Layer 0)',
      '',
      '- 默认使用中文回复；修改代码前先完整阅读相关文件。',
      '- 所有文本文件统一 UTF-8 编码与 LF 换行。',
      '- 严禁在未经用户明确授权时执行 git push。',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.personalDir, 'global', 'mcp.yaml'),
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.personalDir, 'profiles', 'personal-dev', 'profile.yaml'),
    stringifyYaml({
      id: 'personal-dev',
      description: '个人通用开发技术栈（TypeScript / Python）',
      extends: ['global'],
      rules: [],
      skills: [],
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(paths.companyDir, 'mcp', 'company.yaml'),
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
  );

  const defaultMachine: MachineConfig = {
    version: 1,
    home: paths.homeDir,
    hubs: {
      personal: paths.personalDir,
      company: paths.companyDir,
    },
    targets: { global: [...DEFAULT_TARGETS] },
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

  return {
    homeDir: paths.homeDir,
    paths,
    createdFiles,
    bootstrapPath,
  };
}

async function scanHubOverlays(
  hubDir: string,
  hubKind: HubKind,
  projects: Record<string, ProjectBinding>,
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
    const existing = projects[overlay.name];
    if (!existing) {
      projects[overlay.name] = {
        hub: hubKind,
        path: '',
        profile: overlay.profile,
        targets: overlay.targets ?? [...DEFAULT_TARGETS],
        git_exclude: overlay.git_exclude ?? hubKind === 'company',
      };
    }
  }
}

/**
 * 新机克隆 SoT 仓库后，根据已有 personal/company 目录重建 .local/machine.local.yaml 并校验路径。
 */
export async function restoreHub(options: RestoreHubOptions = {}): Promise<HubRestoreResult> {
  const homeDir = options.home ? normalizeHubPath(options.home) : await resolveHubHome();
  const paths = getHubPaths(homeDir);

  const hasPersonal = await dirExists(paths.personalDir);
  const hasCompany = await dirExists(paths.companyDir);
  if (!hasPersonal || !hasCompany) {
    throw new AgentHubError(
      'HUB_NOT_FOUND',
      `还原失败：${paths.homeDir} 下缺少 personal/ 或 company/ 目录`,
      2,
    );
  }

  // 校验 hub.yaml（若存在）
  if ((await readTextIfExists(path.join(paths.personalDir, 'hub.yaml'))) !== undefined) {
    await loadHubManifest(paths.personalDir);
  }
  if ((await readTextIfExists(path.join(paths.companyDir, 'hub.yaml'))) !== undefined) {
    await loadHubManifest(paths.companyDir);
  }

  await ensureDir(paths.localDir);
  await ensureDir(paths.pendingDir);
  await ensureDir(paths.stateDir);

  const existingText = await readTextIfExists(paths.machineConfigPath);
  const existingMachine = existingText
    ? await loadMachineConfig(paths.machineConfigPath)
    : undefined;

  const mergedProjects: Record<string, ProjectBinding> = {
    ...(existingMachine?.projects ?? {}),
  };

  await scanHubOverlays(paths.personalDir, 'personal', mergedProjects);
  await scanHubOverlays(paths.companyDir, 'company', mergedProjects);

  const missingProjectPaths: Array<{ name: string; path: string }> = [];
  for (const [name, binding] of Object.entries(mergedProjects)) {
    if (!binding.path || !(await dirExists(binding.path))) {
      missingProjectPaths.push({ name, path: binding.path });
    }
  }

  const rebuilt: MachineConfig = {
    version: existingMachine?.version ?? 1,
    home: paths.homeDir,
    hubs: {
      personal: paths.personalDir,
      company: paths.companyDir,
    },
    targets: existingMachine?.targets ?? { global: [...DEFAULT_TARGETS] },
    skill_link_mode: existingMachine?.skill_link_mode ?? 'junction',
    projects: mergedProjects,
  };

  await writeTextAtomic(paths.machineConfigPath, stringifyYaml(rebuilt));
  const bootstrapPath = await saveBootstrapHome(paths.homeDir);

  return {
    homeDir: paths.homeDir,
    paths,
    projectCount: Object.keys(mergedProjects).length,
    missingProjectPaths,
    bootstrapPath,
  };
}

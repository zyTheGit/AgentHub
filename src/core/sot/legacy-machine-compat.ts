import { stat } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { readTextIfExists } from '../../infra/fsutil.js';
import {
  type HubId,
  HubIdSchema,
  type MachineConfig,
  type ProjectBinding,
} from '../../schema/index.js';

/**
 * 过渡期兼容视图：读取旧版 `.local/machine.yaml` 中已被扁平 Schema 剥离的 `hub` 字段，
 * 仅供尚未迁移的多 Hub 旧命令（resolver/project-manager/hub-detach/hub-remove/doctor）沿用。
 * 待 #12 移除多 Hub 命令后整体删除。
 */
export interface LegacyMachineCompat {
  readonly projectHubs: Readonly<Record<string, string>>;
}

/** 读取旧版 machine.yaml 中每个项目注册的 `hub` 归属（文件缺失或损坏时返回空表）。 */
export async function readLegacyMachineCompat(
  machineConfigPath: string,
): Promise<LegacyMachineCompat> {
  const raw = await readTextIfExists(machineConfigPath);
  if (raw === undefined || raw.trim() === '') {
    return { projectHubs: {} };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return { projectHubs: {} };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { projectHubs: {} };
  }
  const projects = (parsed as { projects?: unknown }).projects;
  if (!projects || typeof projects !== 'object') {
    return { projectHubs: {} };
  }
  const projectHubs: Record<string, string> = {};
  for (const [name, entry] of Object.entries(projects as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const hub = (entry as { hub?: unknown }).hub;
    if (typeof hub === 'string' && hub.trim() !== '') {
      projectHubs[name] = hub.trim();
    }
  }
  return { projectHubs };
}

/**
 * 序列化 machine.yaml，并在过渡期为旧版多 Hub 命令保留原始 `hub` 字段，
 * 保证旧测试夹具与旧命令在 #12 移除前仍可正常协作。
 */
export function serializeMachineWithLegacyHubs(
  machine: MachineConfig,
  projectHubs: Readonly<Record<string, string | undefined>>,
): string {
  const projects: Record<string, ProjectBinding & { hub?: string }> = {};
  for (const [name, binding] of Object.entries(machine.projects)) {
    const hub = projectHubs[name];
    projects[name] = hub ? { hub, ...binding } : { ...binding };
  }
  return stringifyYaml({ ...machine, projects });
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * 过渡期解析项目归属 Hub：优先读取旧版 machine.yaml 原始 `hub` 字段，
 * 其次根据 hub 目录中的 Profile/Overlay 夹具推断，最后回退 `default` 或首个现有库。
 */
export async function resolveLegacyProjectHub(
  projectName: string,
  profile: string,
  compat: LegacyMachineCompat,
  hubMap: ReadonlyMap<string, { readonly dir: string }>,
): Promise<HubId> {
  const recorded = compat.projectHubs[projectName];
  if (recorded && HubIdSchema.safeParse(recorded).success) {
    return recorded;
  }

  for (const [id, hub] of hubMap) {
    if (
      HubIdSchema.safeParse(id).success &&
      (await isFile(path.join(hub.dir, 'profiles', profile, 'profile.yaml')))
    ) {
      return id;
    }
  }
  for (const [id, hub] of hubMap) {
    if (
      HubIdSchema.safeParse(id).success &&
      (await isFile(path.join(hub.dir, 'overlays', projectName, 'overlay.yaml')))
    ) {
      return id;
    }
  }

  if (hubMap.has('default')) {
    return 'default';
  }
  const first = Array.from(hubMap.keys()).find((id) => HubIdSchema.safeParse(id).success);
  return first ?? 'default';
}

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { checkDomainIsolationAudit } from '../core/doctor/checks-system.js';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import {
  type DiscoveredHub,
  detachNamedHub,
  discoverHubs,
  getHubPaths,
  loadCustomTargets,
  loadMachineConfig,
  loadMcpRegistry,
  removeProject,
  resolveHubHome,
} from '../core/sot/index.js';
import {
  readLegacyMachineCompat,
  resolveLegacyProjectHub,
} from '../core/sot/legacy-machine-compat.js';
import {
  captureProjectDetachBefore,
  cleanGlobalProjections,
  cleanLocalProjections,
  cleanProjectProjections,
  collectProjectCleanContext,
  type HubRemoveTarget,
  type ProjectCleanContext,
  removeHub,
  SnapshotRecorder,
} from '../core/sync/index.js';
import { type HubId, HubIdSchema, type ProjectBinding, type TargetId } from '../schema/index.js';

export interface DetachCliOptions {
  readonly hub?: string;
  readonly local?: boolean;
  readonly dryRun?: boolean;
  readonly purgeOverlay?: boolean;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function collectExclusiveHubMcpNames(
  systemDir: string,
  targetHubId: HubId,
  hubMap: ReadonlyMap<HubId, DiscoveredHub>,
): Promise<string[]> {
  const baselineNames = new Set<string>();
  try {
    const reg = await loadMcpRegistry(path.join(systemDir, 'mcp.yaml'));
    for (const k of Object.keys(reg.servers)) {
      baselineNames.add(k);
    }
  } catch {
    // ignore
  }

  for (const [id, hub] of hubMap.entries()) {
    if (id === targetHubId || hub.manifest.isolated) {
      continue;
    }
    const mcpDir = path.join(hub.dir, 'mcp');
    if (await isDirectory(mcpDir)) {
      const entries = await readdir(mcpDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
          continue;
        }
        try {
          const reg = await loadMcpRegistry(path.join(mcpDir, entry.name));
          for (const k of Object.keys(reg.servers)) {
            baselineNames.add(k);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const targetDir = hubMap.get(targetHubId)?.dir;
  const exclusiveNames = new Set<string>();
  if (targetDir) {
    const targetMcpDir = path.join(targetDir, 'mcp');
    if (await isDirectory(targetMcpDir)) {
      const entries = await readdir(targetMcpDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
          continue;
        }
        try {
          const reg = await loadMcpRegistry(path.join(targetMcpDir, entry.name));
          for (const k of Object.keys(reg.servers)) {
            if (!baselineNames.has(k)) {
              exclusiveNames.add(k);
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return Array.from(exclusiveNames).sort((a, b) => a.localeCompare(b));
}

async function detachSingleProject(
  homeDir: string,
  projectName: string,
  options: { readonly dryRun: boolean; readonly purgeOverlay: boolean },
): Promise<void> {
  const { dryRun, purgeOverlay } = options;
  const customTargets = await loadCustomTargets(homeDir);

  if (dryRun) {
    const paths = getHubPaths(homeDir);
    const machine = await loadMachineConfig(paths.machineConfigPath);
    const binding = machine.projects[projectName];
    if (!binding) {
      throw new AgentHubError(
        'PROJECT_NOT_FOUND',
        `项目 "${projectName}" 未在 machine.yaml 中注册`,
        EXIT_CODES.ERROR,
      );
    }

    let cleanCtx: ProjectCleanContext | undefined;
    try {
      cleanCtx = await collectProjectCleanContext(homeDir, projectName, binding);
    } catch {
      // 配置损坏时回退至 binding.targets
    }

    console.log(`✔ [Dry-Run] 预览解绑项目: ${projectName}`);
    console.log(`  原路径: ${binding.path}`);

    if (binding.path && (await isDirectory(binding.path))) {
      const targets = cleanCtx?.targets ?? binding.targets;
      const cleanRes = await cleanProjectProjections(binding.path, targets, customTargets.targets, {
        mcpServerNames: cleanCtx?.mcpServerNames,
        homeDir,
        projectName,
        dryRun: true,
      });
      console.log(
        `  * 将清理投影: 剥离/更新 ${cleanRes.cleanedFiles.length} 个, 删除纯托管文件 ${cleanRes.removedFiles.length} 个, 清理目录 ${cleanRes.removedDirs.length} 个`,
      );
      if (cleanRes.excludeCleaned) {
        console.log('  * 将移除 .git/info/exclude 中的 AGENTHUB 托管块');
      }
    }
    return;
  }

  let cleanCtx: ProjectCleanContext | undefined;
  try {
    cleanCtx = await collectProjectCleanContext(homeDir, projectName);
  } catch {
    // 项目不存在或配置损坏时交由后续 removeProject 抛出统一错误
  }

  const paths = getHubPaths(homeDir);
  const preMachine = await loadMachineConfig(paths.machineConfigPath).catch(() => undefined);
  const preProjectPath = preMachine?.projects[projectName]?.path;
  const recorder = new SnapshotRecorder(homeDir, 'detach', { scope: 'project', projectName });
  await captureProjectDetachBefore(recorder, homeDir, projectName, preProjectPath);

  const removed = await removeProject(homeDir, projectName, { purgeOverlay });
  console.log(`✔ 成功从 machine.yaml 解绑项目: ${removed.name}`);
  console.log(`  原路径: ${removed.binding.path}`);
  if (removed.fingerprintRemoved) {
    console.log('  * 已清理状态指纹记录');
  }

  if (removed.binding.path) {
    const targets = cleanCtx?.targets ?? removed.binding.targets;
    const cleanRes = await cleanProjectProjections(
      removed.binding.path,
      targets,
      customTargets.targets,
      {
        mcpServerNames: cleanCtx?.mcpServerNames,
        homeDir,
        projectName: removed.name,
      },
    );
    console.log(
      `  * 已清理投影: 剥离/更新 ${cleanRes.cleanedFiles.length} 个, 删除纯托管文件 ${cleanRes.removedFiles.length} 个, 清理目录 ${cleanRes.removedDirs.length} 个`,
    );
    if (cleanRes.excludeCleaned) {
      console.log('  * 已移除 .git/info/exclude 中的 AGENTHUB 托管块');
    }
  }
  await recorder.commitIfChanged();

  if (removed.overlayPurged) {
    console.log(`  * 已同步清理 Hub 内 overlays/${removed.name}/ 覆盖层目录`);
  } else if (removed.overlayExisted) {
    console.log(
      `  注：Hub 内 overlays/${removed.name}/ 资产已保留（如需连同覆盖层彻底移除可追加 --purge-overlay）`,
    );
  }
}

async function detachIsolatedHub(homeDir: string, hubId: HubId, dryRun: boolean): Promise<void> {
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
  const hubMap = await discoverHubs(paths);
  const customTargets = await loadCustomTargets(homeDir);

  const targetProjects: Array<[string, ProjectBinding]> = [];
  for (const [name, binding] of Object.entries(machine.projects)) {
    const hub = await resolveLegacyProjectHub(name, binding.profile, legacyCompat, hubMap);
    if (hub === hubId) {
      targetProjects.push([name, binding]);
    }
  }
  targetProjects.sort(([a], [b]) => a.localeCompare(b));

  const recorder = dryRun ? undefined : new SnapshotRecorder(homeDir, 'detach', { scope: 'mixed' });
  if (recorder) {
    for (const [projName, binding] of targetProjects) {
      await captureProjectDetachBefore(recorder, homeDir, projName, binding.path);
    }
  }

  const projectCleanSummary: Array<{
    name: string;
    path: string;
    pathExists: boolean;
    cleanedFiles: number;
    removedFiles: number;
    removedDirs: number;
    excludeCleaned: boolean;
    fingerprintRemoved: boolean;
    manifestRemoved: boolean;
  }> = [];
  const extraTargets = new Set<TargetId>();

  for (const [projName, binding] of targetProjects) {
    const exists = Boolean(binding.path) && (await isDirectory(binding.path));
    if (exists) {
      const ctx = await collectProjectCleanContext(homeDir, projName, binding);
      for (const t of ctx.targets) {
        extraTargets.add(t);
      }
      const report = await cleanProjectProjections(
        binding.path,
        ctx.targets,
        customTargets.targets,
        {
          mcpServerNames: ctx.mcpServerNames,
          homeDir,
          projectName: projName,
          dryRun,
        },
      );
      projectCleanSummary.push({
        name: projName,
        path: binding.path,
        pathExists: true,
        cleanedFiles: report.cleanedFiles.length,
        removedFiles: report.removedFiles.length,
        removedDirs: report.removedDirs.length,
        excludeCleaned: report.excludeCleaned,
        fingerprintRemoved: Boolean(report.fingerprintRemoved),
        manifestRemoved: Boolean(report.manifestRemoved),
      });
    } else {
      for (const t of binding.targets) {
        extraTargets.add(t);
      }
      projectCleanSummary.push({
        name: projName,
        path: binding.path,
        pathExists: false,
        cleanedFiles: 0,
        removedFiles: 0,
        removedDirs: 0,
        excludeCleaned: false,
        fingerprintRemoved: false,
        manifestRemoved: false,
      });
    }
  }

  const effectiveGlobalTargets = Array.from(
    new Set<TargetId>([...machine.global_targets, ...extraTargets]),
  );
  const exclusiveMcp = await collectExclusiveHubMcpNames(paths.systemDir, hubId, hubMap);
  const hubDir = hubMap.get(hubId)?.dir ?? path.join(paths.hubsDir, hubId);
  const globalClean = await cleanGlobalProjections({
    hubSkillRoots: [path.join(hubDir, 'skills')],
    targets: effectiveGlobalTargets,
    mcpServerNames: exclusiveMcp,
    customTargets: customTargets.targets,
    dryRun,
  });

  const detachRes = await detachNamedHub(homeDir, hubId, { dryRun });
  if (recorder) {
    await recorder.commitIfChanged();
  }

  const modePrefix = dryRun ? '[Dry-Run] ' : '';
  console.log(
    `✔ ${modePrefix}受控隔离子库 "${hubId}" 卸载${dryRun ? '预览' : '完成'}: 共涉及 ${detachRes.detachedProjects.length} 个关联项目`,
  );

  for (const item of projectCleanSummary) {
    if (item.pathExists) {
      const excludeTag = item.excludeCleaned ? ', .git/info/exclude 已清理' : '';
      console.log(
        `  - ${item.name} (${item.path}): 剥离/更新 ${item.cleanedFiles} 个, 删除 ${item.removedFiles} 个文件, 移除 ${item.removedDirs} 个目录${excludeTag}`,
      );
    } else {
      console.log(`  - ${item.name} (路径已不存在): 仅解绑注册与状态`);
    }
  }

  const totalFingerprints = dryRun
    ? detachRes.removedFingerprints.length
    : detachRes.removedFingerprints.length +
      projectCleanSummary.filter((p) => p.fingerprintRemoved).length;
  const totalManifests = dryRun
    ? detachRes.removedManifests.length
    : detachRes.removedManifests.length +
      projectCleanSummary.filter((p) => p.manifestRemoved).length;

  console.log(`  * 本地状态清理: 指纹 ${totalFingerprints} 个, Manifest ${totalManifests} 个`);
  console.log(
    `  * 系统目录残留清理: Skills 链接 ${globalClean.removedSkillLinks.length} 项, MCP 文件更新 ${globalClean.cleanedMcpFiles.length} 个`,
  );

  const postMachine = dryRun ? machine : await loadMachineConfig(paths.machineConfigPath);
  const auditIssues = await checkDomainIsolationAudit(homeDir, paths, postMachine, {});
  const globalLeaks = auditIssues.filter((i) => i.code === 'GLOBAL_ISOLATED_LEAK');
  if (globalLeaks.length === 0) {
    console.log(`  ✔ 系统级跨域复检通过：用户主目录 "${hubId}" 隔离资产已归零`);
  } else {
    console.warn(
      `  ⚠ 系统级跨域复检发现 ${globalLeaks.length} 项残留${dryRun ? '（将在正式执行时清理或需人工确认）' : ''}:`,
    );
    for (const leak of globalLeaks) {
      console.warn(`    - ${leak.message}`);
    }
  }

  if (detachRes.agyPluginReminders.length > 0) {
    console.log('\n⚠ AGY 本机 Workspace Plugin 变量授权清理提醒:');
    for (const rem of detachRes.agyPluginReminders) {
      console.log(`  - [${rem.projectName}] 插件 ID: ${rem.pluginId} (目录: ${rem.pluginRelDir})`);
    }
    console.log('  提示：请在 AGY 插件管理界面移除上述项目曾填写的敏感 variables 授权状态。');
  }

  console.log(
    `\n  剩余项目 (${detachRes.remainingProjects.length} 个): ${detachRes.remainingProjects.join(', ') || '(无)'}`,
  );
  console.log(`  注：Hub SoT 源码目录已保留: ${detachRes.preservedHubDir}`);
  if (!dryRun) {
    console.log('  建议下一步执行 "ahub doctor" 与 "ahub sync" 确认剩余项目健康。');
  }
}

async function detachHubTarget(homeDir: string, target: string, dryRun: boolean): Promise<void> {
  if (target !== 'all' && !HubIdSchema.safeParse(target).success) {
    throw new AgentHubError(
      'INVALID_HUB_TARGET',
      `无效的 Hub 目标 "${target}"，请传入有效 Hub ID 或 all`,
      EXIT_CODES.USAGE,
    );
  }

  if (target !== 'all') {
    const paths = getHubPaths(homeDir);
    const hubMap = await discoverHubs(paths);
    const discovered = hubMap.get(target);
    if (discovered?.manifest.isolated) {
      await detachIsolatedHub(homeDir, target, dryRun);
      return;
    }
  }

  const result = await removeHub(homeDir, target as HubRemoveTarget, {
    clean: true,
    dryRun,
  });

  const modePrefix = result.dryRun ? '[Dry-Run] ' : '';
  console.log(
    `✔ ${modePrefix}Hub "${result.target}" 卸载完成: 共处理 ${result.removedProjects.length} 个关联项目`,
  );

  for (const item of result.removedProjects) {
    if (item.cleanReport) {
      console.log(
        `  - ${item.name} [${item.hub}]: 已清理/更新 ${item.cleanReport.cleanedFiles.length} 个文件, 删除 ${item.cleanReport.removedFiles.length} 个托管文件, 移除 ${item.cleanReport.removedDirs.length} 个目录`,
      );
    } else {
      const pathNote = item.pathExists ? '' : ' (路径已不存在)';
      console.log(`  - ${item.name} [${item.hub}]${pathNote}: 已解绑`);
    }
  }

  if (result.globalCleanReport) {
    const g = result.globalCleanReport;
    console.log(
      `  * 全局清理: 移除 Skills 链接/副本 ${g.removedSkillLinks.length} 项, 清理 MCP 文件 ${g.cleanedMcpFiles.length} 个, 删除空 MCP 文件 ${g.removedMcpFiles.length} 个`,
    );
  }
  if (result.bootstrapRemoved) {
    console.log('  * 已移除指向当前 Hub 的全局 bootstrap.json 引导配置');
  }
  console.log(`  注：SoT 源码目录已安全保留: ${result.preservedHubDirs.join(', ')}`);
}

/** 注册统一解绑命令 `ahub detach [<project>] [--hub <id>] [--local] [--dry-run]`。 */
export function registerDetachCommand(program: Command): void {
  program
    .command('detach [project]')
    .description(
      '解绑指定项目、本地 .agenthub/ 或命名配置库（Hub），安全剥离托管块、JSON 键与技能软链',
    )
    .option('--hub <id>', '按 Hub ID 批量卸载（或传 all 卸载全部 Hub）')
    .option(
      '--local',
      '按当前目录 .agenthub/state/manifest.json 剥离本地投影（零 Global Home 依赖）',
      false,
    )
    .option('-d, --dry-run', '模拟执行，预览将要解绑与清理的目标但不实际修改磁盘')
    .option('--purge-overlay', '单项目解绑时同时彻底清理 Hub 中的 overlays/<project>/ 覆盖层目录')
    .addHelpText(
      'after',
      `
示例:
  ahub detach --local              剥离当前仓库 .agenthub/ 管理的投影（保留块外手写内容）
  ahub detach my-web-app           解绑项目并安全清理托管块、MCP 投影与技能软链
  ahub detach my-web-app --dry-run 预览单项目解绑与清理影响面（不写盘）
  ahub detach --hub work --dry-run 预览卸载受控隔离子库将清理的全部项目投影与全局状态
  ahub detach --hub work           卸载受控隔离子库并执行系统级跨域零残留复检
  ahub detach --hub all            全量卸载所有 Hub 的本机绑定与投影
`,
    )
    .action(async (project: string | undefined, options: DetachCliOptions, cmd: Command) => {
      const modeCount = [Boolean(project), Boolean(options.hub), Boolean(options.local)].filter(
        Boolean,
      ).length;
      if (modeCount > 1) {
        throw new AgentHubError(
          'INVALID_USAGE',
          '不能同时指定 <project>、--hub <id> 或 --local',
          EXIT_CODES.USAGE,
        );
      }
      if (modeCount === 0) {
        throw new AgentHubError(
          'INVALID_USAGE',
          '请指定项目名 <project>、--hub <id> 或 --local',
          EXIT_CODES.USAGE,
        );
      }

      const dryRun = Boolean(options.dryRun);
      if (options.local) {
        const report = await cleanLocalProjections(process.cwd(), { dryRun });
        const prefix = dryRun ? '[Dry-Run] ' : '';
        console.log(`✔ ${prefix}已剥离当前仓库 .agenthub/ 托管投影 (${process.cwd()})`);
        console.log(
          `  * 清理文件 ${report.cleanedFiles.length} 个, 移除空壳/托管文件 ${report.removedFiles.length} 个, 移除目录/技能链接 ${report.removedDirs.length} 项`,
        );
        return;
      }

      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      if (options.hub) {
        await detachHubTarget(homeDir, options.hub, dryRun);
        return;
      }

      if (project) {
        await detachSingleProject(homeDir, project, {
          dryRun,
          purgeOverlay: Boolean(options.purgeOverlay),
        });
      }
    });
}

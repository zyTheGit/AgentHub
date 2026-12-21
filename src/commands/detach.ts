import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import {
  findProjectBinding,
  getHubPaths,
  getRepoLocalPaths,
  loadCustomTargets,
  loadMachineConfig,
  removeProject,
  resolveHubHome,
} from '../core/sot/index.js';
import {
  type CleanReport,
  captureLocalDetachBefore,
  captureProjectDetachBefore,
  cleanLocalProjections,
  cleanProjectProjections,
  collectProjectCleanContext,
  type ProjectCleanContext,
  SnapshotRecorder,
} from '../core/sync/index.js';

export interface DetachCliOptions {
  readonly local?: boolean;
  readonly dryRun?: boolean;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function detachLocalProject(dryRun: boolean): Promise<void> {
  const projectDir = process.cwd();
  let report: CleanReport;
  if (dryRun) {
    report = await cleanLocalProjections(projectDir, { dryRun: true });
  } else {
    const localPaths = getRepoLocalPaths(projectDir);
    const recorder = new SnapshotRecorder(localPaths.configDir, 'detach', {
      scope: 'project',
      projectName: path.basename(projectDir),
    });
    await captureLocalDetachBefore(recorder, projectDir);
    report = await cleanLocalProjections(projectDir);
    await recorder.commitIfChanged();
  }

  const prefix = dryRun ? '[Dry-Run] ' : '';
  console.log(`✔ ${prefix}已剥离当前仓库 .agenthub/ 托管投影 (${projectDir})`);
  console.log(
    `  * 清理文件 ${report.cleanedFiles.length} 个, 移除空壳/托管文件 ${report.removedFiles.length} 个, 移除目录/技能链接 ${report.removedDirs.length} 项`,
  );
}

async function detachSingleProject(
  homeDir: string,
  projectArg: string,
  dryRun: boolean,
): Promise<void> {
  const customTargets = await loadCustomTargets(homeDir);
  const paths = getHubPaths(homeDir);
  const machine = await loadMachineConfig(paths.machineConfigPath);
  const found = findProjectBinding(machine, projectArg);

  if (dryRun) {
    if (!found) {
      throw new AgentHubError(
        'PROJECT_NOT_FOUND',
        `项目 "${projectArg}" 未在 machine.yaml 中注册`,
        EXIT_CODES.ERROR,
      );
    }
    let cleanCtx: ProjectCleanContext | undefined;
    try {
      cleanCtx = await collectProjectCleanContext(homeDir, found.name, found.binding);
    } catch {
      // 配置损坏时回退至 binding.targets
    }

    console.log(`✔ [Dry-Run] 预览解绑项目: ${found.name}`);
    console.log(`  原路径: ${found.binding.path}`);

    if (found.binding.path && (await isDirectory(found.binding.path))) {
      const targets = cleanCtx?.targets ?? found.binding.targets;
      const cleanRes = await cleanProjectProjections(
        found.binding.path,
        targets,
        customTargets.targets,
        {
          mcpServerNames: cleanCtx?.mcpServerNames,
          homeDir,
          projectName: found.name,
          dryRun: true,
        },
      );
      console.log(
        `  * 将清理投影: 剥离/更新 ${cleanRes.cleanedFiles.length} 个, 删除纯托管文件 ${cleanRes.removedFiles.length} 个, 清理目录 ${cleanRes.removedDirs.length} 个`,
      );
      if (cleanRes.excludeCleaned) {
        console.log('  * 将移除 .git/info/exclude 中的 AGENTHUB 托管块');
      }
    }
    return;
  }

  const projectName = found?.name ?? projectArg;
  const preProjectPath = found?.binding.path;
  let cleanCtx: ProjectCleanContext | undefined;
  try {
    cleanCtx = await collectProjectCleanContext(homeDir, projectName, found?.binding);
  } catch {
    // 项目配置损坏时仍允许解绑，清理阶段回退至 binding
  }

  const recorder = new SnapshotRecorder(homeDir, 'detach', { scope: 'project', projectName });
  await captureProjectDetachBefore(recorder, homeDir, projectName, preProjectPath);

  const removed = await removeProject(homeDir, projectName);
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

  if (removed.projectFileExisted) {
    console.log(`  注：项目补丁文件 projects/${removed.name}.yaml 已保留`);
  }
}

/** 注册解绑命令 `ahub detach [<project>] [--local] [--dry-run]`。 */
export function registerDetachCommand(program: Command): void {
  program
    .command('detach [project]')
    .description('解绑指定项目或当前目录 .agenthub/ 托管投影，完整保留托管块外的手写内容')
    .option(
      '--local',
      '按当前目录 .agenthub/state/manifest.json 剥离本地投影（零 Global Home 依赖）',
      false,
    )
    .option('-d, --dry-run', '模拟执行，预览将要解绑与清理的目标但不实际修改磁盘')
    .addHelpText(
      'after',
      `
示例:
  ahub detach --local              剥离当前仓库 .agenthub/ 管理的投影（保留块外手写内容）
  ahub detach my-web-app           解绑项目并安全清理托管块、MCP 投影与技能软链
  ahub detach my-web-app --dry-run 预览单项目解绑与清理影响面（不写盘）
`,
    )
    .action(async (project: string | undefined, options: DetachCliOptions, cmd: Command) => {
      const modeCount = [Boolean(project), Boolean(options.local)].filter(Boolean).length;
      if (modeCount > 1) {
        throw new AgentHubError(
          'INVALID_USAGE',
          '不能同时指定 <project> 与 --local',
          EXIT_CODES.USAGE,
        );
      }
      if (modeCount === 0) {
        throw new AgentHubError(
          'INVALID_USAGE',
          '请指定项目名 <project> 或 --local',
          EXIT_CODES.USAGE,
        );
      }

      const dryRun = Boolean(options.dryRun);
      if (options.local) {
        await detachLocalProject(dryRun);
        return;
      }

      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      await detachSingleProject(homeDir, project as string, dryRun);
    });
}

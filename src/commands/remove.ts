import type { Command } from 'commander';
import { loadCustomTargets, removeProject, resolveHubHome } from '../core/sot/index.js';
import {
  cleanProjectProjections,
  collectProjectCleanContext,
  type ProjectCleanContext,
} from '../core/sync/index.js';

export interface RemoveProjectCliOptions {
  readonly clean?: boolean;
  readonly purgeOverlay?: boolean;
}

/** 执行单个项目的解绑及可选安全清理（供顶层 remove 与 project remove 共用）。 */
export async function executeProjectRemove(
  homeDir: string,
  name: string,
  options: RemoveProjectCliOptions,
): Promise<void> {
  let cleanCtx: ProjectCleanContext | undefined;
  if (options.clean) {
    try {
      cleanCtx = await collectProjectCleanContext(homeDir, name);
    } catch {
      // 项目不存在或配置损坏时交由后续 removeProject 抛出统一错误
    }
  }

  const removed = await removeProject(homeDir, name, {
    purgeOverlay: options.purgeOverlay,
  });
  console.log(`✔ 成功从 machine.local.yaml 解绑项目: ${removed.name}`);
  console.log(`  原路径: ${removed.binding.path}`);
  if (removed.fingerprintRemoved) {
    console.log('  * 已清理状态指纹记录');
  }

  if (options.clean && removed.binding.path) {
    const customTargets = await loadCustomTargets(homeDir);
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
      `  * 已执行 --clean 清理: 剥离/更新 ${cleanRes.cleanedFiles.length} 个, 删除纯托管文件 ${cleanRes.removedFiles.length} 个, 清理目录 ${cleanRes.removedDirs.length} 个`,
    );
    if (cleanRes.excludeCleaned) {
      console.log('  * 已移除 .git/info/exclude 中的 AGENTHUB 托管块');
    }
  }

  if (removed.overlayPurged) {
    console.log(`  * 已同步清理 Hub 内 overlays/${removed.name}/ 覆盖层目录`);
  } else if (removed.overlayExisted) {
    console.log(
      `  注：Hub 内 overlays/${removed.name}/ 资产已保留（如需连同覆盖层彻底移除可追加 --purge-overlay）`,
    );
  }
}

/** 注册顶层快捷命令 `ahub remove <name>`（别名 `rm`）。 */
export function registerRemoveCommand(program: Command): void {
  program
    .command('remove <name>')
    .alias('rm')
    .description('解绑指定项目并可选清理投影生成物（等同 ahub project remove，别名: rm）')
    .option('-c, --clean', '同时清理目标工程中的托管块、生成目录、项目级 MCP 投影与指纹状态')
    .option('--purge-overlay', '同时彻底清理 Hub 中的 overlays/<name>/ 覆盖层目录')
    .addHelpText(
      'after',
      `
示例:
  ahub remove my-web-app                    仅从 machine.local.yaml 解绑，保留项目与 Hub 文件
  ahub remove my-web-app -c                 解绑并安全清理项目中的托管块、生成目录与 MCP 投影
  ahub remove my-web-app -c --purge-overlay 彻底注销并连同 Hub overlays/ 模版一并清理
`,
    )
    .action(async (name: string, options: RemoveProjectCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      await executeProjectRemove(homeDir, name, options);
    });
}

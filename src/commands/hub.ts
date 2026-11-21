import { stat } from 'node:fs/promises';
import type { Command } from 'commander';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import {
  getHubPaths,
  initHub,
  loadMachineConfig,
  resolveHubHome,
  restoreHub,
} from '../core/sot/index.js';
import { type HubRemoveTarget, removeHub } from '../core/sync/index.js';

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const s = await stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
}

export function registerHubCommands(program: Command): void {
  const hubCmd = program.command('hub').description('AgentHub 仓库与本机状态管理');

  hubCmd
    .command('init')
    .description('初始化 Hub 双库骨架与本机状态')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .option('-f, --force', '覆盖已有初始文件', false)
    .action(async (options: { home?: string; force?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await initHub({
        home: explicitHome,
        force: options.force,
      });

      console.log(`✔ Hub 初始化成功！`);
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  引导文件: ${result.bootstrapPath}`);
      console.log(`  初始化文件数: ${result.createdFiles.length}`);
      if (result.createdFiles.length > 0) {
        for (const file of result.createdFiles.slice(0, 5)) {
          console.log(`   + ${file}`);
        }
        if (result.createdFiles.length > 5) {
          console.log(`   ... 以及其他 ${result.createdFiles.length - 5} 个文件`);
        }
      }
    });

  hubCmd
    .command('restore')
    .description('在新机或克隆后重建 machine.local.yaml 并校验路径')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .action(async (options: { home?: string }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await restoreHub({ home: explicitHome });

      console.log(`✔ Hub 还原成功！`);
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  已注册项目数: ${result.projectCount}`);
      if (result.missingProjectPaths.length > 0) {
        console.warn(`\n⚠ 警告：以下 ${result.missingProjectPaths.length} 个项目的本地路径未找到:`);
        for (const item of result.missingProjectPaths) {
          console.warn(`  - ${item.name}: ${item.path || '(未设置路径)'}`);
        }
        console.warn('  提示：请在 .local/machine.local.yaml 中更新实际物理路径');
      }
    });

  hubCmd
    .command('status')
    .description('查看当前挂载的 Hub 与本机纳管状态')
    .action(async (_options: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const paths = getHubPaths(homeDir);

      console.log(`AgentHub 状态汇总:`);
      console.log(`  Hub 根目录 : ${homeDir}`);
      console.log(
        `  Personal Hub: ${paths.personalDir} [${(await isDirectory(paths.personalDir)) ? '已就绪' : '缺失'}]`,
      );
      console.log(
        `  Company Hub : ${paths.companyDir} [${(await isDirectory(paths.companyDir)) ? '已就绪' : '未挂载/缺失'}]`,
      );
      console.log(`  本机配置   : ${paths.machineConfigPath}`);

      try {
        const machine = await loadMachineConfig(paths.machineConfigPath);
        const projects = Object.entries(machine.projects);
        console.log(`\n已纳管项目 (${projects.length} 个):`);
        if (projects.length === 0) {
          console.log('  (暂无项目，可使用 "ahub project add <path>" 纳管)');
        } else {
          for (const [name, binding] of projects) {
            const exists = binding.path ? await isDirectory(binding.path) : false;
            console.log(
              `  - ${name.padEnd(24)} [${binding.hub.padEnd(8)}] profile: ${binding.profile.padEnd(20)} ${exists ? '✔' : '✖ 路径缺失'} (${binding.path})`,
            );
          }
        }
      } catch {
        console.warn(
          `  ⚠ 未找到有效的 machine.local.yaml，请运行 "ahub hub init" 或 "ahub hub restore"`,
        );
      }
    });

  hubCmd
    .command('remove <target>')
    .alias('rm')
    .description('按 Hub 批量解绑关联项目，可选清理项目与全局投影 (别名: rm)')
    .option('-c, --clean', '同时清理关联项目投影、全局 Skills 软链、全局 MCP 与状态指纹')
    .option('-d, --dry-run', '模拟执行，预览将要解绑与清理的目标但不实际修改文件')
    .addHelpText(
      'after',
      `
示例:
  ahub hub remove company             仅解绑所有 company 项目（保留项目生成物与 SoT 源码）
  ahub hub remove company --clean     换公司整包卸载：解绑并清理所有公司项目、公司 Skills 软链与 MCP
  ahub hub remove all -c --dry-run    模拟全量卸载所有 Hub 的本机绑定与投影
`,
    )
    .action(
      async (target: string, options: { clean?: boolean; dryRun?: boolean }, cmd: Command) => {
        if (target !== 'personal' && target !== 'company' && target !== 'all') {
          throw new AgentHubError(
            'INVALID_HUB_TARGET',
            `无效的 Hub 目标 "${target}"，仅支持 personal | company | all`,
            EXIT_CODES.USAGE,
          );
        }

        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);
        const result = await removeHub(homeDir, target as HubRemoveTarget, {
          clean: options.clean,
          dryRun: options.dryRun,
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
      },
    );
}

import { stat } from 'node:fs/promises';
import type { Command } from 'commander';
import {
  discoverHubs,
  getHubPaths,
  initLegacyHub,
  loadMachineConfig,
  resolveHubHome,
  restoreHub,
} from '../core/sot/index.js';
import { readLegacyMachineCompat } from '../core/sot/legacy-machine-compat.js';
import { syncSystem } from '../core/sync/index.js';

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
    .description('初始化 Global Home（system/、hubs/default/ 与 .local/machine.yaml）')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .option('-f, --force', '覆盖已有初始文件', false)
    .action(async (options: { home?: string; force?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await initLegacyHub({
        home: explicitHome,
        force: options.force,
      });

      console.log('✔ Global Home 初始化成功！');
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
    .description('在新机或克隆后重建 .local/machine.yaml（自动发现全部命名配置库）并同步系统级配置')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .option('--no-sync', '仅重建配置，不自动执行系统级同步')
    .action(async (options: { home?: string; sync?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await restoreHub({ home: explicitHome });

      console.log('✔ Hub 还原成功！');
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  System 层: ${result.hasSystemDir ? '已就绪' : '缺失'}`);
      console.log(`  已发现配置库 (${result.discoveredHubs.length} 个):`);
      for (const hub of result.discoveredHubs) {
        const tag = hub.isolated ? 'isolated' : 'shared';
        console.log(`    - ${hub.id} [${tag}] -> ${hub.dir}`);
      }
      console.log(`  已注册项目数: ${result.projectCount}`);

      if (options.sync !== false) {
        try {
          const sysReport = await syncSystem(result.homeDir);
          console.log(
            `✔ [System] 系统级配置已自动同步: 写入 ${sysReport.writtenFiles.length} 个文件, 处理 ${sysReport.skillResults.length} 项 Skill 链接`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`⚠ [System] 系统级自动同步失败: ${msg}`);
          console.warn('  提示：修复问题后可手动执行 "ahub sync --system"');
        }
      }

      if (result.missingProjectPaths.length > 0) {
        console.warn(`\n⚠ 警告：以下 ${result.missingProjectPaths.length} 个项目的本地路径未找到:`);
        for (const item of result.missingProjectPaths) {
          console.warn(`  - ${item.name}: ${item.path || '(未设置路径)'}`);
        }
        console.warn('  提示：请在 .local/machine.yaml 中更新实际物理路径');
      }

      if (result.missingEnvVars.length > 0) {
        console.warn(`\n⚠ 检测到 ${result.missingEnvVars.length} 项缺失的 MCP 环境变量占位符:`);
        for (const v of result.missingEnvVars) {
          const scopeLabel =
            v.scope === 'system' ? '[System]' : `[Project: ${v.projectName ?? ''}]`;
          console.warn(`  - \${${v.name}}  (${scopeLabel} MCP: ${v.serverName})`);
        }
        console.warn('  提示：请在本机环境变量或对应客户端 Plugin variables 中补全上述变量');
      }
    });

  hubCmd
    .command('list')
    .alias('status')
    .description('查看当前挂载的命名配置库与本机纳管状态 (别名: status)')
    .action(async (_options: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const paths = getHubPaths(homeDir);
      const machine = await loadMachineConfig(paths.machineConfigPath).catch(() => undefined);
      const hubMap = await discoverHubs(paths);

      console.log('AgentHub 状态汇总:');
      console.log(`  Hub 根目录 : ${homeDir}`);
      console.log(
        `  System 层  : ${paths.systemDir} [${(await isDirectory(paths.systemDir)) ? '已就绪' : '缺失'}]`,
      );
      console.log(`  本机配置   : ${paths.machineConfigPath}`);

      console.log(`\n命名配置库 (${hubMap.size} 个):`);
      if (hubMap.size === 0) {
        console.log('  (未发现配置库，可运行 "ahub init --global" 初始化)');
      } else {
        for (const hub of hubMap.values()) {
          const tag = hub.manifest.isolated ? 'isolated' : 'shared';
          console.log(`  - ${hub.id.padEnd(16)} [${tag.padEnd(8)}] ${hub.dir}`);
        }
      }

      if (!machine) {
        console.warn(
          '\n  ⚠ 未找到有效的 .local/machine.yaml，请运行 "ahub init --global" 或 "ahub hub restore"',
        );
        return;
      }

      const legacyCompat = await readLegacyMachineCompat(paths.machineConfigPath);
      const projects = Object.entries(machine.projects);
      console.log(`\n已纳管项目 (${projects.length} 个):`);
      if (projects.length === 0) {
        console.log('  (暂无项目，可使用 "ahub project add <path>" 纳管)');
      } else {
        for (const [name, binding] of projects) {
          const exists = binding.path ? await isDirectory(binding.path) : false;
          const hubLabel = legacyCompat.projectHubs[name] ?? 'default';
          console.log(
            `  - ${name.padEnd(24)} [${hubLabel.padEnd(10)}] profile: ${binding.profile.padEnd(20)} ${exists ? '✔' : '✖ 路径缺失'} (${binding.path})`,
          );
        }
      }
    });
}

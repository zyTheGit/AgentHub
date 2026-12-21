import type { Command } from 'commander';
import { restoreHub } from '../core/sot/index.js';
import { syncSystem } from '../core/sync/index.js';

interface RestoreCliOptions {
  readonly sync?: boolean;
}

export function registerRestoreCommand(program: Command): void {
  program
    .command('restore')
    .description('从扁平中心库配置重建 .local/machine.yaml 本机映射并检查缺失路径与 MCP 环境变量')
    .option('--no-sync', '仅重建本机配置，不自动执行系统级同步')
    .addHelpText(
      'after',
      `
示例:
  ahub restore                     重建 .local/machine.yaml 并自动同步系统级配置
  ahub restore --no-sync           仅重建 .local/machine.yaml（不触碰用户主目录配置）
  ahub -H <dir> restore            指定 Global Home 根目录
`,
    )
    .action(async (options: RestoreCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const result = await restoreHub({ home: globalOpts.home });

      console.log('✔ Global Home 还原成功！');
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  已注册项目数: ${result.projectCount}`);
      if (result.rebuiltBindings.length > 0) {
        console.log(
          `  已重建本机绑定 (${result.rebuiltBindings.length} 个): ${result.rebuiltBindings.join(', ')}`,
        );
      }
      console.log(`  本机配置: ${result.paths.machineConfigPath}`);
      console.log(`  引导文件: ${result.bootstrapPath}`);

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
        console.warn('  提示：请在本机环境变量或对应客户端配置中补全上述变量');
      }
    });
}

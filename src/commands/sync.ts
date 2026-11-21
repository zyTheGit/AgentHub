import type { Command } from 'commander';
import { resolveHubHome } from '../core/sot/index.js';
import {
  type SyncOptions,
  type SyncReport,
  syncAllProjects,
  syncGlobal,
  syncProject,
} from '../core/sync/index.js';

interface SyncCliOptions {
  readonly all?: boolean;
  readonly globalOnly?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

function printSyncReport(report: SyncReport): void {
  const modePrefix = report.dryRun ? '[Dry-Run] ' : '';
  const proj = report.projectName ?? (report.scope === 'global' ? '全局配置' : '未知项目');
  console.log(`✔ ${modePrefix}项目 "${proj}" 同步完成 (用时 ${report.durationMs}ms):`);
  if (report.writtenFiles.length > 0) {
    for (const f of report.writtenFiles) {
      console.log(`   + 写入: ${f}`);
    }
  }
  if (report.skippedFiles.length > 0) {
    for (const f of report.skippedFiles) {
      console.log(`   - 未变跳过: ${f}`);
    }
  }
  if (report.skillResults.length > 0) {
    console.log(`   * 已处理 ${report.skillResults.length} 项 Skill 链接`);
  }
  if (report.excludeUpdated) {
    console.log(`   * .git/info/exclude 托管块已更新`);
  }
}

export function registerSyncCommand(program: Command): void {
  program
    .command('sync [project]')
    .alias('s')
    .description('投影同步：规则、Skills与MCP分发到各端 (别名: s)')
    .option('-a, --all', '同步所有已纳管项目')
    .option('-g, --global-only', '仅同步全局配置与全局 MCP')
    .option('-d, --dry-run', '模拟执行，不实际修改磁盘文件')
    .option('-f, --force', '强制覆盖被手动修改的托管块')
    .addHelpText(
      'after',
      `
示例:
  ahub sync                  同步所有项目 (等同于 ahub sync --all)
  ahub sync my-web-app       仅同步指定的一个项目
  ahub sync --all --dry-run  全项目模拟同步，预览改动但不实际写盘 (参数简写: -a -d)
`,
    )
    .action(async (project: string | undefined, options: SyncCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      const syncOpts: SyncOptions = {
        dryRun: options.dryRun,
        force: options.force,
        globalOnly: options.globalOnly,
      };

      if (options.globalOnly) {
        console.log('正在执行全局配置与全局 MCP 同步...');
        const report = await syncGlobal(homeDir, syncOpts);
        printSyncReport(report);
        return;
      }

      if (project && !options.all) {
        const report = await syncProject(homeDir, project, syncOpts);
        printSyncReport(report);
        return;
      }

      console.log('正在同步所有纳管项目...');
      const reports = await syncAllProjects(homeDir, syncOpts);
      if (reports.length === 0) {
        console.log('未找到任何已注册项目，可运行 "ahub project add <path>" 纳管项目');
        return;
      }
      for (const rep of reports) {
        printSyncReport(rep);
      }
      console.log(`\n✔ 全部 ${reports.length} 个项目同步处理完成！`);
    });
}

import type { Command } from 'commander';
import { runDoctor, runDoctorCi } from '../core/doctor/index.js';
import { EXIT_CODES } from '../core/errors.js';
import { resolveHubHome } from '../core/sot/index.js';

interface DoctorCliOptions {
  readonly all?: boolean;
  readonly ci?: boolean;
  readonly json?: boolean;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor [project]')
    .alias('d')
    .description('健康体检：全局底座/项目级漂移、重复注入、预算门禁与安全审计 (别名: d)')
    .option('-a, --all', '体检全局底座配置与所有项目（默认行为）')
    .option(
      '--ci',
      'CI 门禁模式：零 Global Home 依赖；含 .agenthub/ 时校验工作区一致性，否则执行通用轻量审计',
      false,
    )
    .option('-j, --json', '以标准 JSON 格式输出体检报告')
    .action(async (project: string | undefined, options: DoctorCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const report = options.ci
        ? await runDoctorCi(project ?? process.cwd())
        : await runDoctor(await resolveHubHome(globalOpts.home), {
            project: options.all ? undefined : project,
          });

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        if (!report.summary.passed) {
          process.exitCode = EXIT_CODES.ERROR;
        }
        return;
      }

      console.log(`\n🏥 AgentHub 健康体检报告 (${report.timestamp})`);
      console.log(`Hub 根目录: ${report.homeDir}`);
      console.log('='.repeat(80));

      if (report.issues.length === 0) {
        console.log('🎉 完美！未检测到任何健康问题，所有系统级与项目级投影均保持最新且一致。');
      } else {
        for (const issue of report.issues) {
          const prefix =
            issue.level === 'error'
              ? '✖ [ERROR]'
              : issue.level === 'warn'
                ? '⚠ [WARN]'
                : 'ℹ [INFO]';
          const scopeTag = issue.project ? `[${issue.project}] ` : '[System] ';
          console.log(`${prefix} ${scopeTag}(${issue.code}) ${issue.message}`);
          if (issue.hint) {
            console.log(`   💡 建议: ${issue.hint}`);
          }
        }
      }

      console.log('='.repeat(80));
      console.log(
        `体检总结: ${report.summary.errors} 错误, ${report.summary.warnings} 警告, ${report.summary.infos} 提醒`,
      );

      if (!report.summary.passed) {
        console.log('❌ 体检未通过，请优先修复上述 ERROR 级别问题。');
        process.exitCode = EXIT_CODES.ERROR;
      } else {
        console.log('✔ 健康检查通过！');
      }
    });
}

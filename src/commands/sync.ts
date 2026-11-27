import type { Command } from 'commander';
import { hasRepoLocalConfig, resolveHubHome } from '../core/sot/index.js';
import {
  type AgyPluginVariableGuide,
  type SkillLinkResult,
  type SyncOptions,
  type SyncReport,
  syncAllProjects,
  syncLocalProject,
  syncProject,
  syncSystem,
  syncSystemAndAllProjects,
} from '../core/sync/index.js';
import { printDiffReports, runDiffPreview } from './diff.js';

interface SyncCliOptions {
  readonly all?: boolean;
  readonly system?: boolean;
  readonly globalOnly?: boolean;
  readonly projectsOnly?: boolean;
  readonly local?: boolean;
  readonly diff?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

function printAgyPluginGuides(guides: readonly AgyPluginVariableGuide[]): void {
  if (guides.length === 0) {
    return;
  }
  console.log('   * AGY Workspace Plugin 变量授权引导:');
  for (const guide of guides) {
    console.log(`     - 插件 ID: ${guide.pluginId} (${guide.mcpConfigPath})`);
    for (const v of guide.variables) {
      const sensitiveTag = v.sensitive ? ' [敏感]' : '';
      console.log(
        `       • ${v.name}${sensitiveTag} (映射字段: ${v.envVar}, MCP: ${v.serverName})`,
      );
    }
    console.log(
      '       → 首次使用请在 AGY 插件设置中启用该 Workspace Plugin 并填写上述 variables（严禁写入明文到磁盘）',
    );
  }
}

export function formatSkillSyncLines(
  skillResults: readonly SkillLinkResult[],
  dryRun: boolean,
): string[] {
  if (skillResults.length === 0) {
    return [];
  }

  const changed: SkillLinkResult[] = [];
  const unchanged: SkillLinkResult[] = [];
  const skipped: SkillLinkResult[] = [];

  for (const item of skillResults) {
    if (item.mode === 'skipped') {
      skipped.push(item);
    } else if (item.action === 'unchanged') {
      unchanged.push(item);
    } else {
      changed.push(item);
    }
  }

  const summaryParts: string[] = [];
  const changeVerb = dryRun ? '待更新' : '已更新';
  if (changed.length > 0) {
    summaryParts.push(`${changeVerb} ${changed.length} 项`);
  }
  if (unchanged.length > 0) {
    summaryParts.push(`未变跳过 ${unchanged.length} 项`);
  }
  if (skipped.length > 0) {
    summaryParts.push(`缺失跳过 ${skipped.length} 项`);
  }

  const lines: string[] = [`   * Skill 链接: ${summaryParts.join(', ')}`];
  for (const item of changed) {
    const modeLabel = item.mode === 'copy' ? '复制' : '链接';
    lines.push(`     + ${modeLabel}: ${item.targetDir}`);
  }
  for (const item of skipped) {
    const reasonText = item.reason ? ` (${item.reason})` : '';
    lines.push(`     ! 跳过: ${item.targetDir}${reasonText}`);
  }
  return lines;
}

function printSyncReport(report: SyncReport): void {
  const modePrefix = report.dryRun ? '[Dry-Run] ' : '';
  const scopeTag = report.scope === 'global' ? '[System]' : '[Project]';
  const targetLabel =
    report.scope === 'global'
      ? '系统级配置 (Layer 0)'
      : `项目 "${report.projectName ?? '未知项目'}"`;
  console.log(`✔ ${modePrefix}${scopeTag} ${targetLabel} 同步完成 (用时 ${report.durationMs}ms):`);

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
  for (const line of formatSkillSyncLines(report.skillResults, report.dryRun)) {
    console.log(line);
  }
  if (report.deduplicatedSkills && report.deduplicatedSkills.length > 0) {
    console.log(
      `   * 去重跳过系统级已挂载 Skills (${report.deduplicatedSkills.length}): ${report.deduplicatedSkills.join(', ')}`,
    );
  }
  if (report.deduplicatedMcpServers && report.deduplicatedMcpServers.length > 0) {
    console.log(
      `   * 去重跳过系统级已启用 MCP (${report.deduplicatedMcpServers.length}): ${report.deduplicatedMcpServers.join(', ')}`,
    );
  }
  if (report.removedStaleItems && report.removedStaleItems.length > 0) {
    const verb = report.dryRun ? '待回收' : '已回收';
    console.log(`   * ${verb}过期托管产物 (${report.removedStaleItems.length} 项):`);
    for (const item of report.removedStaleItems) {
      const keysText = item.keys && item.keys.length > 0 ? ` [keys: ${item.keys.join(', ')}]` : '';
      console.log(`     - [${item.kind}] ${item.path}${keysText} — ${item.reason}`);
    }
  }
  if (report.excludeUpdated) {
    console.log('   * .git/info/exclude 托管块已更新');
  }
  if (report.budget && report.budget.files.length > 0) {
    const maxBytes = Math.max(...report.budget.files.map((f) => f.bytes));
    console.log(
      `   * 预算评估: 最大单文件 ${maxBytes} bytes, Always-On 合并估算 ~${report.budget.combinedAlwaysOnTokens} tokens`,
    );
  }
  if (report.notices && report.notices.length > 0) {
    for (const notice of report.notices) {
      const icon = notice.level === 'error' ? '✖' : notice.level === 'warn' ? '⚠' : 'ℹ';
      console.log(`   ${icon} [${notice.code}] ${notice.message}`);
      if (notice.hint) {
        console.log(`     💡 ${notice.hint}`);
      }
    }
  }
  if (report.agyPluginGuides && report.agyPluginGuides.length > 0) {
    printAgyPluginGuides(report.agyPluginGuides);
  }
}

export function registerSyncCommand(program: Command): void {
  program
    .command('sync [project]')
    .alias('s')
    .description('投影同步：默认同步系统级与全部纳管项目 (别名: s)')
    .option('-a, --all', '同步系统级配置与所有已纳管项目（默认行为）')
    .option('--system', '仅同步系统级配置（Rules / Skills / Agents / System MCP）')
    .option('-g, --global-only', '--system 的兼容别名，仅同步系统级配置')
    .option('--projects-only', '仅批量同步所有项目，不修改用户主目录')
    .option('--local', '使用当前目录 .agenthub/ 配置进行单仓同步（零 Global Home 依赖）')
    .option('--diff', '内存计算并打印彩色 Unified Diff 后退出（零写盘）')
    .option('-d, --dry-run', '模拟执行，不实际修改磁盘文件')
    .option('-f, --force', '强制覆盖被手动修改的托管块（并允许 >24KB 规则文件带告警放行）')
    .addHelpText(
      'after',
      `
示例:
  ahub sync                           在含 .agenthub/ 目录优先本地同步，否则同步系统级 + 全部项目
  ahub sync --local                   强制使用当前目录 .agenthub/ 同步（不依赖 Global Home）
  ahub sync --system                  仅同步系统级（~/.gemini/config/、~/.qoder/ 等）
  ahub sync --projects-only           仅批量同步项目级，不触碰用户主目录
  ahub sync my-web-app                仅同步指定单项目（系统级漂移时末尾提示）
`,
    )
    .action(async (project: string | undefined, options: SyncCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const isSystemOnly = Boolean(options.system || options.globalOnly);
      const isProjectsOnly = Boolean(options.projectsOnly);
      if (options.diff) {
        if (
          !globalOpts.home &&
          !project &&
          !options.all &&
          !isSystemOnly &&
          !isProjectsOnly &&
          (await hasRepoLocalConfig(process.cwd()))
        ) {
          const report = await syncLocalProject(process.cwd(), {
            diff: true,
            dryRun: true,
            force: options.force,
          });
          printDiffReports([report]);
          return;
        }
        const homeDir = await resolveHubHome(globalOpts.home);
        await runDiffPreview(homeDir, project, options);
        return;
      }
      const syncOpts: SyncOptions = {
        dryRun: options.dryRun,
        force: options.force,
      };

      const shouldUseLocal =
        Boolean(options.local) ||
        (!globalOpts.home &&
          !project &&
          !options.all &&
          !isSystemOnly &&
          !isProjectsOnly &&
          (await hasRepoLocalConfig(process.cwd())));

      if (shouldUseLocal) {
        const targetDir =
          project && (await hasRepoLocalConfig(project)) ? project : process.cwd();
        const report = await syncLocalProject(targetDir, syncOpts);
        printSyncReport(report);
        return;
      }

      const homeDir = await resolveHubHome(globalOpts.home);

      if (isSystemOnly) {
        console.log('[System] 正在同步系统级配置...');
        const report = await syncSystem(homeDir, syncOpts);
        printSyncReport(report);
        return;
      }

      if (project && !options.all) {
        const report = await syncProject(homeDir, project, syncOpts);
        printSyncReport(report);
        if (report.systemDriftDetected) {
          console.log(
            '\n⚠ 提示：检测到系统级投影尚未同步或已发生漂移，建议运行 "ahub sync --system" 更新。',
          );
        }
        return;
      }

      if (isProjectsOnly) {
        console.log('[Project] 正在批量同步所有纳管项目（跳过系统级）...');
        const reports = await syncAllProjects(homeDir, syncOpts);
        if (reports.length === 0) {
          console.log('未找到任何已注册项目，可运行 "ahub project add <path>" 纳管项目');
          return;
        }
        for (const rep of reports) {
          printSyncReport(rep);
        }
        console.log(`\n✔ 全部 ${reports.length} 个项目同步处理完成！`);
        return;
      }

      console.log('正在执行双层同步（System + All Projects）...');
      const { systemReport, projectReports } = await syncSystemAndAllProjects(homeDir, syncOpts);
      printSyncReport(systemReport);

      if (projectReports.length === 0) {
        console.log('\n[Project] 未找到任何已注册项目，可运行 "ahub project add <path>" 纳管项目');
        return;
      }

      console.log('');
      for (const rep of projectReports) {
        printSyncReport(rep);
      }
      console.log(`\n✔ 系统级与全部 ${projectReports.length} 个项目同步处理完成！`);
    });
}

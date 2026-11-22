import type { Command } from 'commander';
import { resolveHubHome } from '../core/sot/index.js';
import {
  type AgyPluginVariableGuide,
  type PruneLegacyReport,
  pruneLegacyAllProjects,
  pruneLegacyGlobal,
  pruneLegacyProject,
  type SyncOptions,
  type SyncReport,
  syncAllProjects,
  syncProject,
  syncSystem,
  syncSystemAndAllProjects,
} from '../core/sync/index.js';

interface SyncCliOptions {
  readonly all?: boolean;
  readonly system?: boolean;
  readonly globalOnly?: boolean;
  readonly projectsOnly?: boolean;
  readonly pruneLegacy?: boolean;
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
  if (report.skillResults.length > 0) {
    console.log(`   * 已处理 ${report.skillResults.length} 项 Skill 链接`);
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

function printPruneLegacyReport(report: PruneLegacyReport): void {
  const modePrefix = report.dryRun ? '[Dry-Run] ' : '';
  const verb = report.dryRun ? '待清理' : '已清理';
  const scopeLabel =
    report.scope === 'global'
      ? '[System] 系统级历史残留'
      : `[Project] 项目 "${report.projectName ?? '未知项目'}" 历史残留`;

  if (report.items.length === 0) {
    console.log(`✔ ${modePrefix}${scopeLabel}: 未发现可清理的历史托管残留`);
    return;
  }

  console.log(`✔ ${modePrefix}${scopeLabel} (${verb} ${report.items.length} 项):`);
  for (const item of report.items) {
    const keysText = item.keys && item.keys.length > 0 ? ` [keys: ${item.keys.join(', ')}]` : '';
    console.log(`   - [${item.kind}] ${item.path}${keysText} — 依据: ${item.reason}`);
  }
  if (report.removedDirs.length > 0) {
    console.log(`   * 已回收空目录 ${report.removedDirs.length} 个`);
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
    .option('--prune-legacy', '扫描并清理无 Manifest 时遗留的历史托管产物（可配 --dry-run 预览）')
    .option('-d, --dry-run', '模拟执行，不实际修改磁盘文件')
    .option('-f, --force', '强制覆盖被手动修改的托管块（并允许 >24KB 规则文件带告警放行）')
    .addHelpText(
      'after',
      `
示例:
  ahub sync                           同步系统级 + 全部项目（等同 ahub sync --all）
  ahub sync --system                  仅同步系统级（~/.gemini/config/、~/.qoder/ 等）
  ahub sync --projects-only           仅批量同步项目级，不触碰用户主目录
  ahub sync my-web-app                仅同步指定单项目（系统级漂移时末尾提示）
  ahub sync --prune-legacy --dry-run  预览并核对所有待清理的历史托管残留及命中依据
`,
    )
    .action(async (project: string | undefined, options: SyncCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      const isSystemOnly = Boolean(options.system || options.globalOnly);
      const isProjectsOnly = Boolean(options.projectsOnly);
      const isPruneLegacy = Boolean(options.pruneLegacy);
      const syncOpts: SyncOptions = {
        dryRun: options.dryRun,
        force: options.force,
      };

      if (isSystemOnly) {
        if (isPruneLegacy) {
          console.log('[System] 正在扫描历史系统级托管残留...');
          const pruneRep = await pruneLegacyGlobal(homeDir, { dryRun: options.dryRun });
          printPruneLegacyReport(pruneRep);
        }
        console.log('[System] 正在同步系统级配置...');
        const report = await syncSystem(homeDir, syncOpts);
        printSyncReport(report);
        return;
      }

      if (project && !options.all) {
        if (isPruneLegacy) {
          console.log(`[Project] 正在扫描项目 "${project}" 历史托管残留...`);
          const pruneRep = await pruneLegacyProject(homeDir, project, { dryRun: options.dryRun });
          printPruneLegacyReport(pruneRep);
        }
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
        if (isPruneLegacy) {
          console.log('[Project] 正在扫描全部项目的历史托管残留...');
          const pruneReps = await pruneLegacyAllProjects(homeDir, { dryRun: options.dryRun });
          for (const rep of pruneReps) {
            printPruneLegacyReport(rep);
          }
        }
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

      if (isPruneLegacy) {
        console.log('[System] 正在扫描系统级历史托管残留...');
        const globalPrune = await pruneLegacyGlobal(homeDir, { dryRun: options.dryRun });
        printPruneLegacyReport(globalPrune);

        console.log('\n[Project] 正在扫描全部项目的历史托管残留...');
        const projectPrunes = await pruneLegacyAllProjects(homeDir, { dryRun: options.dryRun });
        for (const rep of projectPrunes) {
          printPruneLegacyReport(rep);
        }
        console.log('');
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

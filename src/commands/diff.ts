import type { Command } from 'commander';
import { hasRepoLocalConfig, resolveHubHome } from '../core/sot/index.js';
import {
  renderUnifiedDiffColored,
  type SyncOptions,
  type SyncReport,
  syncAllProjects,
  syncLocalProject,
  syncProject,
  syncSystem,
  syncSystemAndAllProjects,
} from '../core/sync/index.js';

export interface DiffCliOptions {
  readonly all?: boolean;
  readonly system?: boolean;
  readonly globalOnly?: boolean;
  readonly projectsOnly?: boolean;
  readonly force?: boolean;
}

export function printDiffReports(reports: readonly SyncReport[]): void {
  let totalPending = 0;
  for (const report of reports) {
    const diffs = report.diffs ?? [];
    const pendingSkills = report.skillResults.filter(
      (item) => item.mode !== 'skipped' && item.action !== 'unchanged',
    );
    const staleItems = report.removedStaleItems ?? [];
    const pendingCount = diffs.length + pendingSkills.length + staleItems.length;
    if (pendingCount === 0) {
      continue;
    }
    const label =
      report.scope === 'global' ? '[System]' : `[Project: ${report.projectName ?? 'unknown'}]`;
    console.log(`\n=== ${label} (${pendingCount} 项变更) ===`);
    for (const entry of diffs) {
      totalPending += 1;
      console.log(renderUnifiedDiffColored(entry.unifiedDiff).trimEnd());
    }
    for (const item of pendingSkills) {
      totalPending += 1;
      const modeLabel = item.mode === 'copy' ? '复制' : '链接';
      console.log(`+ [Skill ${modeLabel}] ${item.targetDir} -> ${item.sourceDir}`);
    }
    for (const item of staleItems) {
      totalPending += 1;
      const keysText = item.keys && item.keys.length > 0 ? ` [keys: ${item.keys.join(', ')}]` : '';
      console.log(`- [过期托管 ${item.kind}] ${item.path}${keysText} — ${item.reason}`);
    }
  }
  if (totalPending === 0) {
    console.log('✔ 无待同步变更（工作区与目标投影已处于最新一致状态）。');
  }
}

export async function runDiffPreview(
  homeDir: string,
  project: string | undefined,
  options: DiffCliOptions,
): Promise<void> {
  const isSystemOnly = Boolean(options.system || options.globalOnly);
  const isProjectsOnly = Boolean(options.projectsOnly);
  const syncOpts: SyncOptions = {
    diff: true,
    dryRun: true,
    force: options.force,
  };

  if (isSystemOnly) {
    const report = await syncSystem(homeDir, syncOpts);
    printDiffReports([report]);
    return;
  }

  if (project && !options.all) {
    const report = await syncProject(homeDir, project, syncOpts);
    printDiffReports([report]);
    return;
  }

  if (isProjectsOnly) {
    const reports = await syncAllProjects(homeDir, syncOpts);
    printDiffReports(reports);
    return;
  }

  const { systemReport, projectReports } = await syncSystemAndAllProjects(homeDir, syncOpts);
  printDiffReports([systemReport, ...projectReports]);
}

export function registerDiffCommand(program: Command): void {
  program
    .command('diff [project]')
    .description('在内存中计算并打印同步变更的 Unified Diff 预览（零写盘）')
    .option('-a, --all', '预览系统级与所有已纳管项目的变更')
    .option('--system', '仅预览系统级配置变更')
    .option('-g, --global-only', '--system 的兼容别名')
    .option('--projects-only', '仅预览所有已纳管项目变更')
    .option('-f, --force', '预览强制覆盖被手动修改托管块后的变更')
    .action(async (project: string | undefined, options: DiffCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const isSystemOnly = Boolean(options.system || options.globalOnly);
      const isProjectsOnly = Boolean(options.projectsOnly);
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
    });
}

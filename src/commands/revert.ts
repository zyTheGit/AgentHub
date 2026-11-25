import path from 'node:path';
import type { Command } from 'commander';
import { resolveHubHome } from '../core/sot/index.js';
import { listSnapshots, revertSnapshot } from '../core/sync/index.js';

interface RevertCliOptions {
  readonly list?: boolean;
  readonly force?: boolean;
}

async function resolveRevertHome(explicitHome?: string): Promise<string> {
  if (explicitHome) {
    return resolveHubHome(explicitHome);
  }
  const localConfigDir = path.join(process.cwd(), '.agenthub');
  const localSnaps = await listSnapshots(localConfigDir);
  if (localSnaps.length > 0) {
    return localConfigDir;
  }
  return resolveHubHome(undefined);
}

export function registerRevertCommand(program: Command): void {
  program
    .command('revert [tx-id]')
    .description('回滚本地同步/解绑/收编事务快照（默认字节级恢复最近一笔事务）')
    .option('--list', '列出最近 10 笔本地事务快照')
    .option('-f, --force', '忽略事务后的外部修改冲突并强制恢复')
    .action(async (txId: string | undefined, options: RevertCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveRevertHome(globalOpts.home);

      if (options.list) {
        const snapshots = await listSnapshots(homeDir);
        if (snapshots.length === 0) {
          console.log('暂无本地事务快照记录。');
          return;
        }
        console.log(`最近 ${snapshots.length} 笔事务快照:`);
        for (const snap of snapshots) {
          const targetTag = snap.projectName
            ? `project:${snap.projectName}`
            : (snap.scope ?? 'unknown');
          console.log(
            `  - ${snap.txId}  ${snap.timestamp}  [${snap.operation}]  (${targetTag}, ${snap.fileCount} 个文件)`,
          );
        }
        return;
      }

      const result = await revertSnapshot(homeDir, {
        txId,
        force: options.force,
      });
      console.log(`✔ 已原子回滚事务 ${result.txId} [${result.operation}]:`);
      console.log(`  * 恢复改前文件: ${result.restoredFiles.length} 个`);
      console.log(`  * 移除新建文件/软链: ${result.removedFiles.length} 个`);
      console.log(`  * 还原 Manifest: ${result.restoredManifests.length} 个`);
    });
}

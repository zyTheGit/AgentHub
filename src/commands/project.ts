import type { Command } from 'commander';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import { addProject, listProjects, resolveHubHome } from '../core/sot/index.js';
import { syncProject } from '../core/sync/index.js';

interface AddCommandOptions {
  readonly profile?: string;
  readonly name?: string;
}

export function registerProjectCommands(program: Command): void {
  const projectCmd = program
    .command('project')
    .alias('p')
    .description('纳管项目管理：添加与列表查看 (别名: p)');

  projectCmd
    .command('add <path>')
    .description('纳管新项目并绑定 Profile（自动触发首次同步）')
    .option('--profile <id>', '指定单文件 Profile（profiles/<id>.yaml）')
    .option('--name <name>', '项目逻辑名（默认取目录名）')
    .action(async (targetPath: string, options: AddCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      const result = await addProject(homeDir, {
        path: targetPath,
        name: options.name,
        profile: options.profile,
      });

      console.log(`✔ 成功纳管项目: ${result.name}`);
      console.log(`  物理路径: ${result.binding.path}`);
      console.log(`  绑定 Profile: ${result.binding.profile}`);
      console.log(
        `  项目补丁: ${result.projectFile}${result.projectFileCreated ? '（已生成模版）' : '（沿用已有文件）'}`,
      );

      try {
        const report = await syncProject(homeDir, result.name);
        console.log(
          `  ✔ 首次同步完成：写入 ${report.writtenFiles.length} 个文件，跳过 ${report.skippedFiles.length} 个未变文件`,
        );
        if (report.excludeUpdated) {
          console.log('  * .git/info/exclude 托管块已更新');
        }
        if (report.deduplicatedSkills && report.deduplicatedSkills.length > 0) {
          console.log(
            `  * 去重跳过全局已挂载 Skills (${report.deduplicatedSkills.length}): ${report.deduplicatedSkills.join(', ')}`,
          );
        }
        if (report.deduplicatedMcpServers && report.deduplicatedMcpServers.length > 0) {
          console.log(
            `  * 去重跳过全局已启用 MCP (${report.deduplicatedMcpServers.length}): ${report.deduplicatedMcpServers.join(', ')}`,
          );
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const exitCode = err instanceof AgentHubError ? err.exitCode : EXIT_CODES.ERROR;
        throw new AgentHubError(
          'PROJECT_SYNC_FAILED',
          `项目 "${result.name}" 已纳管但首次同步失败: ${reason}`,
          exitCode,
          {
            hint: '修正配置后可运行 "ahub sync <项目名>" 重新同步，或运行 "ahub detach <项目名>" 解绑',
          },
        );
      }
    });

  projectCmd
    .command('list')
    .alias('ls')
    .description('列出当前已纳管的所有项目及其状态 (别名: ls)')
    .action(async (_options: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const items = await listProjects(homeDir);

      if (items.length === 0) {
        console.log('当前未纳管任何项目。可运行 "ahub project add <path>" 添加。');
        return;
      }

      console.log(`已纳管项目列表 (共 ${items.length} 个):`);
      console.log(
        `  ${'项目名'.padEnd(26)}${'Profile'.padEnd(20)}${'目标客户端'.padEnd(28)}${'路径状态'.padEnd(10)}物理路径`,
      );
      console.log(`  ${'-'.repeat(108)}`);

      for (const item of items) {
        const status = item.pathExists ? '✔ 正常' : '✖ 不存在';
        const targetsText = item.targets.join(',');
        console.log(
          `  ${item.name.padEnd(26)}${item.profile.padEnd(20)}${targetsText.padEnd(28)}${status.padEnd(10)}${item.path}`,
        );
      }
    });
}

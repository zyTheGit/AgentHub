import type { Command } from 'commander';
import { addProject, listProjects, resolveHubHome } from '../core/sot/index.js';
import type { HubKind } from '../schema/index.js';

interface AddCommandOptions {
  readonly hub?: 'personal' | 'company';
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
    .description('纳管新项目并绑定配置库与 Profile')
    .option('--hub <hub>', '归属 Hub (personal | company)')
    .option('--profile <id>', '指定规则 Profile')
    .option('--name <name>', '项目逻辑名（默认取目录名）')
    .action(async (targetPath: string, options: AddCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      const result = await addProject(homeDir, {
        path: targetPath,
        name: options.name,
        hub: options.hub as HubKind | undefined,
        profile: options.profile,
      });

      console.log(`✔ 成功纳管项目: ${result.name}`);
      console.log(`  物理路径: ${result.binding.path}`);
      console.log(`  归属 Hub: ${result.binding.hub}`);
      console.log(`  绑定 Profile: ${result.binding.profile}`);
      if (result.overlayCreated) {
        console.log(
          `  已在 ${result.binding.hub} Hub 自动创建 overlays/${result.name}/ 覆盖层模版`,
        );
      }
      console.log(
        `  提示：运行 "ahub sync ${result.name}" 完成项目投影（或 "ahub sync" 同步系统级+全部项目）`,
      );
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
        `  ${'项目名'.padEnd(26)}${'Hub'.padEnd(10)}${'Profile'.padEnd(24)}${'路径状态'.padEnd(10)}物理路径`,
      );
      console.log(`  ${'-'.repeat(90)}`);

      for (const item of items) {
        const status = item.pathExists ? '✔ 正常' : '✖ 不存在';
        console.log(
          `  ${item.name.padEnd(26)}${item.hub.padEnd(10)}${item.profile.padEnd(24)}${status.padEnd(10)}${item.path}`,
        );
      }
    });
}

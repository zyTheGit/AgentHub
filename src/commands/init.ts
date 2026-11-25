import type { Command } from 'commander';
import { initHub, initRepoLocal } from '../core/sot/index.js';

interface InitCommandOptions {
  readonly global?: boolean;
  readonly targets?: string;
  readonly force?: boolean;
}

function parseTargetsOption(raw?: string): string[] | undefined {
  if (!raw?.trim()) {
    return undefined;
  }
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export function registerInitCommand(program: Command): void {
  program
    .command('init [dir]')
    .description('初始化项目内 .agenthub/ 配置（默认）或 Global Home 全局中心库（--global）')
    .option('--global', '在 AGENT_HUB_HOME 初始化 Global Home（system/、hubs/default/、.local/machine.yaml）', false)
    .option('--targets <list>', '指定目标客户端列表（逗号分隔）')
    .option('-f, --force', '覆盖已有初始文件', false)
    .action(async (dir: string | undefined, options: InitCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const targets = parseTargetsOption(options.targets);

      if (options.global) {
        const result = await initHub({
          home: globalOpts.home,
          force: options.force,
          targets,
        });
        console.log('✔ Global Home 初始化成功！');
        console.log(`  根目录: ${result.homeDir}`);
        console.log(`  引导文件: ${result.bootstrapPath}`);
        console.log(`  初始化文件数: ${result.createdFiles.length}`);
        for (const file of result.createdFiles.slice(0, 6)) {
          console.log(`   + ${file}`);
        }
        if (result.createdFiles.length > 6) {
          console.log(`   ... 以及其他 ${result.createdFiles.length - 6} 个文件`);
        }
        return;
      }

      const result = await initRepoLocal({
        dir,
        force: options.force,
        targets,
      });
      console.log('✔ 项目 .agenthub/ 初始化成功！');
      console.log(`  项目目录: ${result.projectDir}`);
      console.log(`  配置目录: ${result.configDir}`);
      for (const file of result.createdFiles) {
        console.log(`   + ${file}`);
      }
    });
}

import type { Command } from 'commander';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import { initGlobalHome, initRepoLocal } from '../core/sot/index.js';

interface InitCommandOptions {
  readonly global?: boolean;
  readonly targets?: string;
  readonly force?: boolean;
  readonly repo?: string;
  readonly branch?: string;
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
    .description('初始化项目内 .agenthub/ 配置（默认）或扁平 Global Home 中心库（--global）')
    .option(
      '--global',
      '在 AGENT_HUB_HOME 初始化扁平 Global Home（config.yaml、rules/、skills/、agents/、mcp.yaml、profiles/、projects/、.local/machine.yaml）',
      false,
    )
    .option('--repo <url>', '仅在 --global 模式下有效：从指定 Git 仓库拉取配置库到目标目录')
    .option('--branch <branch>', '仅在 --repo 模式下有效：指定拉取的远程分支')
    .option('--targets <list>', '指定目标客户端列表（逗号分隔）')
    .option(
      '-f, --force',
      '覆盖已有初始文件；配合 --repo 时允许目标目录非空并覆盖同名文件（不删除其他文件）',
      false,
    )
    .action(async (dir: string | undefined, options: InitCommandOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const targets = parseTargetsOption(options.targets);

      if (!options.global && (options.repo !== undefined || options.branch !== undefined)) {
        throw new AgentHubError(
          'INVALID_OPTIONS',
          '--repo 与 --branch 仅支持在 --global 模式下使用',
          EXIT_CODES.USAGE,
          { hint: '请补充 --global，或移除 --repo/--branch 参数后重试' },
        );
      }

      if (options.global) {
        const result = await initGlobalHome({
          home: globalOpts.home,
          force: options.force,
          targets,
          repo: options.repo,
          branch: options.branch,
        });
        console.log('✔ Global Home 初始化成功！');
        console.log(`  根目录: ${result.homeDir}`);
        console.log(`  来源: ${result.source === 'repo' ? '远程 Git 仓库' : '扁平骨架'}`);
        if (result.branch) {
          console.log(`  分支: ${result.branch}`);
        }
        console.log(`  引导文件: ${result.bootstrapPath}`);
        console.log(`  新建文件数: ${result.createdFiles.length}`);
        console.log(`  更新文件数: ${result.updatedFiles.length}`);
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

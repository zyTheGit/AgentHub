import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { getTemplate, listTemplates } from '../core/template/index.js';

interface NewCommandOptions {
  readonly force?: boolean;
}

export function registerTemplateCommand(program: Command): void {
  const tplCmd = program
    .command('template')
    .alias('tpl')
    .description('配置模板管理：查看标准模板与脚手架快速生成 (别名: tpl)');

  // 1. ahub template list
  tplCmd
    .command('list')
    .alias('ls')
    .description('列出所有可用的 AgentHub 标准配置模板 (别名: ls)')
    .action(() => {
      const templates = listTemplates();
      console.log('📋 AgentHub 标准配置模板列表:\n');
      for (const tpl of templates) {
        console.log(`  • ${tpl.id.padEnd(16)} : ${tpl.name}`);
        console.log(`    默认文件: ${tpl.defaultFilename}`);
        console.log(`    用途说明: ${tpl.description}\n`);
      }
      console.log('💡 使用指南:');
      console.log('  - 查看模板详情: ahub template show <type>');
      console.log('  - 快速生成文件: ahub template new <type> [路径]\n');
    });

  // 2. ahub template show <type>
  tplCmd
    .command('show <type>')
    .alias('cat')
    .alias('view')
    .description('在终端直接输出指定模板的内容 (支持管道重定向, 别名: cat, view)')
    .action((type: string) => {
      const tpl = getTemplate(type);
      if (!tpl) {
        const available = listTemplates()
          .map((t) => t.id)
          .join(', ');
        console.error(`✖ 未知模板类型: "${type}"`);
        console.error(`💡 可用模板类型: ${available}`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write(tpl.content);
    });

  // 3. ahub template new <type> [outputPath]
  tplCmd
    .command('new <type> [outputPath]')
    .alias('create')
    .alias('init')
    .description('在指定路径生成规范配置文件模板 (别名: create, init)')
    .option('-f, --force', '若目标文件已存在则强制覆盖', false)
    .action(async (type: string, outputPath: string | undefined, options: NewCommandOptions) => {
      const tpl = getTemplate(type);
      if (!tpl) {
        const available = listTemplates()
          .map((t) => t.id)
          .join(', ');
        console.error(`✖ 未知模板类型: "${type}"`);
        console.error(`💡 可用模板类型: ${available}`);
        process.exitCode = 2;
        return;
      }

      const targetPath = path.resolve(outputPath ?? tpl.defaultFilename);
      if (existsSync(targetPath) && !options.force) {
        console.error(`✖ 目标文件已存在: ${targetPath}`);
        console.error('💡 提示: 若要强制覆盖，请追加 -f / --force 参数');
        process.exitCode = 1;
        return;
      }

      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, tpl.content, 'utf-8');

      console.log(`✔ 成功生成 ${tpl.name} 模板文件！`);
      console.log(`  文件路径: ${targetPath}`);
      console.log(`  模板类型: ${tpl.id}`);
      console.log(`  说明    : ${tpl.description}`);
    });
}

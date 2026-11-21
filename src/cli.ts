import { Command } from 'commander';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerHubCommands } from './commands/hub.js';
import { registerLearnCommands } from './commands/learn.js';
import { registerProjectCommands } from './commands/project.js';
import { registerSyncCommand } from './commands/sync.js';

export function buildCli(): Command {
  const program = new Command();

  program
    .name('ahub')
    .description('AgentHub — 跨机器 AI Agent 配置同步、事务化投影与经验学习枢纽')
    .version('0.1.0')
    .option('-H, --home <dir>', '覆盖默认 AgentHub 根目录 (~/.config/agent-hub)')
    .addHelpText(
      'after',
      `
常用命令速查:
  ahub sync --all                 一键全项目、全端规则与技能同步 (日常最高频, 简写: -a)
  ahub sync <项目名>              仅同步指定的一个项目 (别名: ahub s)
  ahub doctor                     全项目健康体检与配置巡检 (别名: ahub d)
  ahub project list               列出已纳管的所有项目 (别名: ls)
  ahub project add <项目路径>     接手新项目并自动侦测技术栈
  ahub project remove <项目名> -c 解绑项目并清理生成物 (别名: rm, 简写: -c)
  ahub learn harvest              增量脱敏采集多工具近期会话日志
  ahub learn distill              提纯会话日志为待审经验卡
  ahub learn review               终端交互式审核经验卡
  ahub learn review --auto        免交互批量自动审核 (高分晋升, 低分丢弃)
`,
    );

  // 注册各功能子模块
  registerHubCommands(program);
  registerProjectCommands(program);
  registerSyncCommand(program);
  registerDoctorCommand(program);
  registerLearnCommands(program);

  return program;
}

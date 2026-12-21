import { Command, CommanderError } from 'commander';
import { registerAdoptCommand } from './commands/adopt.js';
import { registerDetachCommand } from './commands/detach.js';
import { registerDiffCommand } from './commands/diff.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerInitCommand } from './commands/init.js';
import { registerProjectCommands } from './commands/project.js';
import { registerRestoreCommand } from './commands/restore.js';
import { registerRevertCommand } from './commands/revert.js';
import { registerSyncCommand } from './commands/sync.js';
import { registerTargetsCommand } from './commands/targets.js';
import { VERSION } from './version.js';

export function buildCli(): Command {
  const program = new Command();

  program
    .name('ahub')
    .description('AgentHub — 以 AGENTS.md 为主锚点的非破坏 AI 编码配置合成器')
    .version(VERSION, '-v, --version', '输出当前版本号')
    .option('-V', '输出当前版本号 (别名)')
    .option('-H, --home <dir>', '覆盖默认 AgentHub 根目录 (~/.config/agent-hub)')
    .addHelpText(
      'after',
      `
常用命令速查:
  ahub init [--global]             初始化项目 .agenthub/ 或扁平 Global Home 中心库
  ahub init --global --repo <url> [--branch <name>]
                                   从指定 Git 仓库/分支拉取 Global Home 配置库
  ahub adopt [dir]                 从手写配置或 .ruler/.rulesync 无损收编 (别名: import)
  ahub sync --all                  一键全项目、全端规则与技能同步 (日常最高频, 简写: -a)
  ahub sync <项目名>               仅同步指定的一个项目 (别名: ahub s)
  ahub diff [项目名]               内存预览同步变更的 Unified Diff（零写盘）
  ahub revert [--list]             列出或字节级回滚最近事务快照
  ahub restore                     从中心库配置重建 .local/machine.yaml 本机映射
  ahub doctor                      全项目健康体检、3-gram 去重与安全审计 (别名: ahub d)
  ahub project list                列出已纳管的所有项目 (别名: ls)
  ahub project add <项目路径>      纳管新项目并绑定 Profile（自动触发首次同步）
  ahub detach <项目名>             解绑项目并安全清理托管块、MCP 投影与技能软链
  ahub detach --local              剥离当前仓库 .agenthub/ 托管投影
  ahub targets [--json]            查看默认启用及全部支持的客户端列表

内置技能:
  在 config.yaml 或 .agenthub/config.yaml 的 skills 中声明 builtin:agent-hub-workflow，
  升级 CLI 后运行 ahub sync --system（或 ahub sync）即可同步最新版官方工作流与配置结构技能。
`,
    );

  // 监听 -V 别名选项
  program.on('option:V', () => {
    console.log(VERSION);
    throw new CommanderError(0, 'commander.version', VERSION);
  });

  // 支持 `ahub version` / `ahub v` 子命令别名
  program
    .command('version')
    .alias('v')
    .description('输出当前版本号')
    .action(() => {
      console.log(VERSION);
    });

  // 注册各功能子模块
  registerInitCommand(program);
  registerAdoptCommand(program);
  registerProjectCommands(program);
  registerDetachCommand(program);
  registerRestoreCommand(program);
  registerDiffCommand(program);
  registerRevertCommand(program);
  registerSyncCommand(program);
  registerTargetsCommand(program);
  registerDoctorCommand(program);

  return program;
}

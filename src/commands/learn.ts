import * as prompts from '@clack/prompts';
import type { Command } from 'commander';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import {
  addLearningCard,
  type DistillProvider,
  discardCard,
  distillHarvested,
  forgeSkill,
  harvestSessions,
  listPendingCards,
  promoteCard,
  removeLearningCard,
} from '../core/learn/index.js';
import { getHubPaths, loadMachineConfig, resolveHubHome } from '../core/sot/index.js';
import { syncAllProjects } from '../core/sync/index.js';
import { readTextIfExists } from '../infra/fsutil.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function registerLearnCommands(program: Command): void {
  const learnCmd = program
    .command('learn')
    .alias('l')
    .description('自学习系统：会话采集、经验提纯、审核与技能锻造 (别名: l)');

  learnCmd
    .command('harvest')
    .description('增量采集各 Agent 客户端会话日志并脱敏')
    .option('--since <days>', '采集时间窗口天数（如 7 或 7d）', '7d')
    .option('--sources <list>', '指定数据源，逗号分隔 (claude,codex,pi,agy,qoder,trae)')
    .option('-d, --dry-run', '模拟采集，不写入持久化存储', false)
    .action(
      async (options: { since?: string; sources?: string; dryRun?: boolean }, cmd: Command) => {
        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);

        const sourcesList = options.sources
          ? options.sources
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        const rawSince = options.since ?? '7';
        const sinceDays = Number.parseInt(rawSince.replace(/d$/i, ''), 10) || 7;

        console.log(`开始采集会话日志 (窗口: ${sinceDays} 天)...`);
        const result = await harvestSessions(homeDir, {
          sinceDays,
          sources: sourcesList,
          dryRun: options.dryRun,
        });

        console.log(
          `✔ 采集完成: 扫描 ${result.filesScanned} 个日志文件，收割 ${result.harvestedCount} 条事件 (脱敏 ${result.redactedCount} 处，跳过 ${result.skippedCount} 条)`,
        );
      },
    );

  learnCmd
    .command('distill')
    .description('外委本机 CLI 提纯为结构化经验卡并进入 .local/pending/')
    .option('--provider <p>', '指定提纯模型客户端 (claude | codex | pi | agy | heuristic)')
    .option('-d, --dry-run', '模拟执行，不落盘卡片', false)
    .action(async (options: { provider?: string; dryRun?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);

      const provider = options.provider as DistillProvider | undefined;
      console.log(`开始提纯经验卡 (Provider: ${provider ?? '默认'})...`);
      const result = await distillHarvested(homeDir, {
        provider,
        dryRun: options.dryRun,
      });

      console.log(
        `✔ 提纯完成: 处理 ${result.processedFiles} 个文件，生成 ${result.cardsCreated} 张经验卡 (跳过 ${result.duplicatesSkipped} 条重复)`,
      );
    });

  learnCmd
    .command('add')
    .description('快捷录入单条经验规则到待审核池')
    .option('-f, --file <path>', '从文件或标准输入导入 ("-" 为 stdin)')
    .option('-t, --title <title>', '经验卡标题')
    .option('-r, --rule <rule>', '规则正文内容')
    .option('-s, --scope <scope>', '建议归属范围 (personal | company)', 'personal')
    .action(
      async (
        options: { file?: string; title?: string; rule?: string; scope?: 'personal' | 'company' },
        cmd: Command,
      ) => {
        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);

        let content = options.rule?.trim() ?? '';
        if (options.file === '-') {
          content = (await readStdin()).trim();
        } else if (options.file) {
          const fileText = await readTextIfExists(options.file);
          if (fileText === undefined) {
            throw new AgentHubError(
              'FILE_NOT_FOUND',
              `未找到指定文件: ${options.file}`,
              EXIT_CODES.USAGE,
            );
          }
          content = fileText.trim();
        }

        if (!content) {
          throw new AgentHubError(
            'EMPTY_CONTENT',
            '经验规则内容不能为空，请通过 --rule、--file <path> 或 --file - 传入',
            EXIT_CODES.USAGE,
          );
        }

        const title =
          options.title?.trim() ||
          content
            .split('\n')[0]
            ?.replace(/^[#\s\-*]+/, '')
            .slice(0, 50) ||
          '未命名经验';
        const card = await addLearningCard(homeDir, {
          title,
          trigger: title,
          rule: content,
          scope: options.scope ?? 'personal',
          sourceCwd: process.cwd(),
        });

        console.log(`✔ 经验卡创建成功！`);
        console.log(`  ID: ${card.id}`);
        console.log(`  标题: ${card.title}`);
        console.log(`  建议归属: ${card.suggested_hub}`);
        console.log(`  提示: 运行 "ahub learn review" 审核并晋升`);
      },
    );

  learnCmd
    .command('review')
    .description('审核 .local/pending/ 经验卡：终端交互晋升/锻造/丢弃')
    .option('--scope <hub>', '仅审核指定 Hub 经验 (personal | company)')
    .option('--auto', '按置信度自动批量处理，不进行逐条交互', false)
    .option('--min-score <score>', '配合 --auto: >=该分数的卡片自动晋升', '0.8')
    .option('--drop-below <score>', '配合 --auto: <该分数的卡片自动丢弃', '0.4')
    .addHelpText(
      'after',
      `
示例:
  ahub learn review                 交互式逐条审核卡片 (支持晋升/跨库二次确认/丢弃)
  ahub learn review --scope company 仅审核归属于公司项目的待审卡片
  ahub learn review --auto          根据置信度全自动批量处理 (高分晋升, 低分丢弃)
`,
    )
    .action(
      async (
        options: {
          scope?: 'personal' | 'company';
          auto?: boolean;
          minScore?: string;
          dropBelow?: string;
        },
        cmd: Command,
      ) => {
        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);
        const paths = getHubPaths(homeDir);

        let companyPaths: string[] = [];
        try {
          const machine = await loadMachineConfig(paths.machineConfigPath);
          companyPaths = Object.values(machine.projects)
            .filter((p) => p.hub === 'company' && p.path)
            .map((p) => p.path.toLowerCase().replace(/\\/g, '/'));
        } catch {
          // machine 配置未找到时继续
        }

        const allPending = await listPendingCards(homeDir);
        const pendingCards = options.scope
          ? allPending.filter((c) => c.suggested_hub === options.scope)
          : allPending;

        if (options.auto) {
          const minScore = Number.parseFloat(options.minScore ?? '0.8');
          const dropBelow = Number.parseFloat(options.dropBelow ?? '0.4');
          let autoPromoted = 0;
          let autoDiscarded = 0;
          let kept = 0;

          for (const card of pendingCards) {
            if (card.confidence >= minScore) {
              const res = await promoteCard(homeDir, card.id, {
                hub: card.suggested_hub,
                profile: card.suggested_profile,
              });
              autoPromoted += 1;
              console.log(`✔ [自动晋升 ${card.confidence}] ${card.title} -> ${res.targetFile}`);
            } else if (card.confidence < dropBelow) {
              await discardCard(homeDir, card.id);
              autoDiscarded += 1;
              console.log(`✖ [自动丢弃 ${card.confidence}] ${card.title}`);
            } else {
              kept += 1;
            }
          }

          console.log(
            `\n自动批量审核完成: 晋升 ${autoPromoted} 条, 丢弃 ${autoDiscarded} 条, 保留待人工复核 ${kept} 条`,
          );
          if (autoPromoted > 0) {
            console.log('提示: 运行 "ahub sync --all" 立即同步到各项目');
          }
          return;
        }

        prompts.intro('🔍 AgentHub 经验卡交互审核闸门');

        if (pendingCards.length === 0) {
          prompts.note('当前没有待审核的经验卡 (.local/pending/)', '提示');
          prompts.outro('审核结束');
          return;
        }

        prompts.note(`共发现 ${pendingCards.length} 张待审核经验卡`, '审核队列');
        let promotedCount = 0;

        for (let i = 0; i < pendingCards.length; i += 1) {
          const card = pendingCards[i];
          if (!card) {
            continue;
          }

          console.log(
            `\n[${i + 1}/${pendingCards.length}] ----------------------------------------`,
          );
          console.log(`标题: ${card.title}`);
          console.log(`来源: ${card.source_tool || '未知工具'} @ ${card.source_cwd || '未知路径'}`);
          if (card.tags && card.tags.length > 0) {
            console.log(`标签: ${card.tags.join(', ')}`);
          }
          console.log(`建议归属: ${card.suggested_hub}`);
          console.log(`\n规则内容:\n${card.rule.trim()}`);
          console.log('----------------------------------------------------');

          const normalizedCwd = (card.source_cwd ?? '').toLowerCase().replace(/\\/g, '/');
          const isFromCompanyProject =
            companyPaths.some((cp) => normalizedCwd.startsWith(cp)) ||
            card.suggested_hub === 'company';

          const choice = await prompts.select({
            message: '请选择对此经验卡的处理操作:',
            options: [
              { value: 'personal', label: '晋升至 Personal Hub (个人私有)' },
              { value: 'company', label: '晋升至 Company Hub (公司共享)' },
              { value: 'skip', label: '跳过此条（暂不处理）' },
              { value: 'discard', label: '丢弃此卡片（彻底删除）' },
              { value: 'quit', label: '退出审核' },
            ],
          });

          if (prompts.isCancel(choice) || choice === 'quit') {
            prompts.outro(`已退出审核，本次共晋升 ${promotedCount} 张卡片。`);
            return;
          }

          if (choice === 'skip') {
            continue;
          }

          if (choice === 'discard') {
            await discardCard(homeDir, card.id);
            prompts.log.warn(`已丢弃卡片 [${card.id}]`);
            continue;
          }

          if (choice === 'personal' || choice === 'company') {
            const targetHub = choice as 'personal' | 'company';
            let allowCrossHub = false;

            if (isFromCompanyProject && targetHub === 'personal') {
              const confirmed = await prompts.confirm({
                message:
                  '⚠️ 关键安全警告：此经验卡来源于公司业务项目，晋升到个人库可能泄露企业专有知识！确认已完成代码/路径/脱敏审查？',
                initialValue: false,
              });

              if (prompts.isCancel(confirmed) || !confirmed) {
                prompts.log.warn('已取消跨库晋升');
                continue;
              }
              allowCrossHub = true;
            }

            const promoteRes = await promoteCard(homeDir, card.id, {
              hub: targetHub,
              allowCrossHub,
            });

            promotedCount += 1;
            prompts.log.success(`✔ 成功晋升至 ${targetHub} Hub -> ${promoteRes.targetFile}`);
          }
        }

        if (promotedCount > 0) {
          const doSync = await prompts.confirm({
            message: `本次已晋升 ${promotedCount} 条新规则，是否立即执行全量同步 (ahub sync --all)？`,
            initialValue: true,
          });

          if (!prompts.isCancel(doSync) && doSync) {
            console.log('\n正在执行全量同步...');
            await syncAllProjects(homeDir);
            prompts.log.success('全量同步完成！');
          }
        }

        prompts.outro('所有经验卡审核处理完毕！');
      },
    );

  learnCmd
    .command('forge')
    .description('聚簇同主题/同标签经验卡并锻造为 SKILL.md 草案')
    .requiredOption('-t, --topic <tag>', '聚簇主题或标签')
    .requiredOption('-H, --hub <hub>', '目标 Hub (personal | company)')
    .option('--min-cards <number>', '锻造门槛最小卡片数', '3')
    .action(
      async (
        options: { topic: string; hub: 'personal' | 'company'; minCards?: string },
        cmd: Command,
      ) => {
        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);

        const minCards = options.minCards ? Number.parseInt(options.minCards, 10) : 3;
        console.log(
          `正在针对主题 "${options.topic}" 锻造技能 (目标: ${options.hub} Hub, 阈值: ≥${minCards} 张卡片)...`,
        );

        const result = await forgeSkill(homeDir, {
          topic: options.topic,
          hub: options.hub,
          minCards,
        });

        console.log(`✔ 技能锻造成功！`);
        console.log(`  聚簇卡片数: ${result.cardCount}`);
        console.log(`  生成的技能路径: ${result.skillPath}`);
        console.log(`  提示: 运行 "ahub sync" 可将新 Skill 分发到对应工程客户端`);
      },
    );

  learnCmd
    .command('remove <card-id>')
    .alias('rm')
    .description('从 .local/pending/ 直接删除指定经验卡 (别名: rm)')
    .addHelpText(
      'after',
      `
示例:
  ahub learn remove learn-20261121-a1b2c3  彻底删除指定待审经验卡
  ahub learn rm learn-20261121-a1b2c3      使用 rm 别名删除指定经验卡
`,
    )
    .action(async (cardId: string, _options: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const removed = await removeLearningCard(homeDir, cardId);
      console.log(`✔ 已删除经验卡: ${removed.id}`);
      console.log(`  标题: ${removed.title}`);
      console.log(`  文件: ${removed.filePath}`);
    });
}

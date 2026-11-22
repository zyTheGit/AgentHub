import type { Command } from 'commander';
import { type AdviseReport, DEFAULT_DUPLICATE_THRESHOLD, runAdvise } from '../core/advise/index.js';
import { resolveHubHome } from '../core/sot/index.js';

interface AdviseCliOptions {
  readonly json?: boolean;
  readonly threshold?: string;
  readonly includeOverlays?: boolean;
}

function severityTag(severity: 'warn' | 'suggest' | 'info'): string {
  if (severity === 'warn') {
    return '⚠ [WARN]';
  }
  if (severity === 'suggest') {
    return '💡 [SUGGEST]';
  }
  return 'ℹ [INFO]';
}

function printHumanReport(report: AdviseReport): void {
  console.log(`\n🧭 AgentHub 只读配置预检与去重建议 (${report.timestamp})`);
  console.log(`Hub 根目录: ${report.homeDir}`);
  console.log(
    `System Scope (Layer 0): ${report.systemSummary.ruleCount} 规则, ${report.systemSummary.skillCount} 技能, ${report.systemSummary.mcpCount} MCP (~${report.systemSummary.tokens} tokens) | 全局目标: [${report.globalTargets.join(', ')}] | 去重阈值: ${report.threshold}`,
  );
  console.log('='.repeat(80));

  for (const proj of report.projects) {
    const status = proj.registered ? '已纳管' : '未纳管候选';
    const pathMark = proj.pathExists ? '' : ' [目录缺失]';
    console.log(`\n📦 ${proj.name} (${status}${pathMark}) — ${proj.path}`);

    if (proj.current) {
      console.log(
        `   当前配置: hub=${proj.current.hub}, profile=${proj.current.profile}, targets=[${proj.current.targets.join(', ')}], git_exclude=${proj.current.gitExclude}`,
      );
    }
    console.log(
      `   技术栈侦测: ${proj.detected.hub}/${proj.detected.profile} (${proj.detected.confidence}) — ${proj.detected.reason}`,
    );
    console.log(
      `   推荐配置: hub=${proj.recommended.hub}, profile=${proj.recommended.profile}, targets=[${proj.recommended.targets.join(', ')}], git_exclude=${proj.recommended.gitExclude}`,
    );
    console.log(
      `   预期上下文: AGENTS.md ≈ ${proj.budget.alwaysOnBytes} bytes, 系统+项目 Always-On ≈ ${proj.budget.combinedTokens} tokens`,
    );

    if (proj.findings.length === 0) {
      console.log('   ✔ 未发现配置偏差或疑似重复提示词');
    } else {
      for (const f of proj.findings) {
        console.log(`   ${severityTag(f.severity)} (${f.code}) ${f.message}`);
        console.log(`      → ${f.suggestion}`);
      }
    }

    if (proj.duplicates.length > 0) {
      console.log('   🔍 疑似重复段落明细:');
      for (const dup of proj.duplicates) {
        console.log(
          `      • ${(dup.similarity * 100).toFixed(0)}% | ${dup.leftSource} (${dup.leftLines}) "${dup.leftPreview}"`,
        );
        console.log(
          `               ↔ ${dup.rightSource} (${dup.rightLines}) "${dup.rightPreview}"`,
        );
      }
    }

    const needsSnippet =
      !proj.registered ||
      proj.findings.some((f) =>
        [
          'HUB_MISMATCH',
          'PROFILE_MISMATCH',
          'PROFILE_NOT_FOUND',
          'TARGETS_DRIFT',
          'GIT_EXCLUDE_MISMATCH',
          'OVERLAY_BINDING_DIVERGENCE',
          'RECOMMENDED_EXTRA_SKILL',
        ].includes(f.code),
      );

    if (needsSnippet) {
      console.log('   📋 建议 machine.local.yaml 片段:');
      for (const line of proj.bindingYaml.split('\n')) {
        console.log(`      ${line}`);
      }
      if (proj.overlayYaml) {
        console.log('   📋 建议 overlay.yaml 片段:');
        for (const line of proj.overlayYaml.split('\n')) {
          console.log(`      ${line}`);
        }
      }
    }
  }

  if (report.unregisteredOverlays && report.unregisteredOverlays.length > 0) {
    console.log('\n📂 Hub overlays/ 中存在但未注册在 machine.local.yaml 的项目:');
    for (const ov of report.unregisteredOverlays) {
      console.log(
        `   - ${ov.hub}:${ov.name} (profile=${ov.profile}) — ${ov.overlayPath} （如需纳管请运行 "ahub project add <项目目录> --name ${ov.name} --hub ${ov.hub}"）`,
      );
    }
  }

  console.log(`\n${'='.repeat(80)}`);
  console.log(
    'ℹ 本命令为只读分析，未修改任何配置。如需让当前 AI Agent 对「同义不同词」做深度语义去重复核，请运行 "ahub advise --json" 并交由 Agent 分析。',
  );
}

export function registerAdviseCommand(program: Command): void {
  program
    .command('advise [target]')
    .alias('adv')
    .description(
      '只读预检：自动探测技术栈、校准 machine.local.yaml 与定位跨层重复提示词 (别名: adv)',
    )
    .option('-j, --json', '以标准 JSON 格式输出预检报告（供 AI Agent 做深度语义去重复核）')
    .option(
      '-t, --threshold <num>',
      `疑似重复提示词的 3-gram 相似度阈值 (0.3~0.95)`,
      String(DEFAULT_DUPLICATE_THRESHOLD),
    )
    .option(
      '--include-overlays',
      '额外扫描并列出 Hub overlays/ 中未在 machine.local.yaml 注册的项目（换机或全库盘点用）',
    )
    .action(async (target: string | undefined, options: AdviseCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const threshold =
        options.threshold !== undefined ? Number(options.threshold) : DEFAULT_DUPLICATE_THRESHOLD;

      const report = await runAdvise(homeDir, {
        target,
        threshold,
        includeOverlays: Boolean(options.includeOverlays),
      });

      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      printHumanReport(report);
    });
}

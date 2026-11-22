import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import { checkDomainIsolationAudit } from '../core/doctor/checks-system.js';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';
import {
  detachCompanyHub,
  getHubPaths,
  initHub,
  loadCustomTargets,
  loadMachineConfig,
  loadMcpRegistry,
  resolveHubHome,
  restoreHub,
} from '../core/sot/index.js';
import {
  cleanGlobalProjections,
  cleanProjectProjections,
  collectProjectCleanContext,
  type HubRemoveTarget,
  removeHub,
  syncSystem,
} from '../core/sync/index.js';
import type { TargetId } from '../schema/index.js';

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const s = await stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
}

async function collectExclusiveCompanyMcpNames(
  personalDir: string,
  companyDir: string,
): Promise<string[]> {
  const personalNames = new Set<string>();
  try {
    const reg = await loadMcpRegistry(path.join(personalDir, 'global', 'mcp.yaml'));
    for (const k of Object.keys(reg.servers)) {
      personalNames.add(k);
    }
  } catch {
    // ignore
  }

  const companyNames = new Set<string>();
  const companyMcpDir = path.join(companyDir, 'mcp');
  if (await isDirectory(companyMcpDir)) {
    const entries = await readdir(companyMcpDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
        continue;
      }
      try {
        const reg = await loadMcpRegistry(path.join(companyMcpDir, entry.name));
        for (const k of Object.keys(reg.servers)) {
          if (!personalNames.has(k)) {
            companyNames.add(k);
          }
        }
      } catch {
        // ignore
      }
    }
  }
  return Array.from(companyNames).sort((a, b) => a.localeCompare(b));
}

export function registerHubCommands(program: Command): void {
  const hubCmd = program.command('hub').description('AgentHub 仓库与本机状态管理');

  hubCmd
    .command('init')
    .description('初始化 Hub 双库骨架与本机状态')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .option('-f, --force', '覆盖已有初始文件', false)
    .action(async (options: { home?: string; force?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await initHub({
        home: explicitHome,
        force: options.force,
      });

      console.log('✔ Hub 初始化成功！');
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  引导文件: ${result.bootstrapPath}`);
      console.log(`  初始化文件数: ${result.createdFiles.length}`);
      if (result.createdFiles.length > 0) {
        for (const file of result.createdFiles.slice(0, 5)) {
          console.log(`   + ${file}`);
        }
        if (result.createdFiles.length > 5) {
          console.log(`   ... 以及其他 ${result.createdFiles.length - 5} 个文件`);
        }
      }
    });

  hubCmd
    .command('restore')
    .description('在新机或克隆后重建 machine.local.yaml（支持纯 personal 单库）并同步系统级配置')
    .option('-H, --home <dir>', '指定 Hub 根目录')
    .option('--no-sync', '仅重建配置，不自动执行系统级同步')
    .action(async (options: { home?: string; sync?: boolean }, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const explicitHome = options.home ?? globalOpts.home;
      const result = await restoreHub({ home: explicitHome });

      console.log('✔ Hub 还原成功！');
      console.log(`  根目录: ${result.homeDir}`);
      console.log(`  Personal Hub: ${result.hasPersonalHub ? '已就绪' : '缺失'}`);
      console.log(
        `  Company Hub : ${result.hasCompanyHub ? '已就绪' : '未挂载（纯个人单库模式）'}`,
      );
      console.log(`  已注册项目数: ${result.projectCount}`);

      if (options.sync !== false) {
        try {
          const sysReport = await syncSystem(result.homeDir);
          console.log(
            `✔ [System] 系统级配置已自动同步: 写入 ${sysReport.writtenFiles.length} 个文件, 处理 ${sysReport.skillResults.length} 项 Skill 链接`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`⚠ [System] 系统级自动同步失败: ${msg}`);
          console.warn('  提示：修复问题后可手动执行 "ahub sync --system"');
        }
      }

      if (result.missingProjectPaths.length > 0) {
        console.warn(`\n⚠ 警告：以下 ${result.missingProjectPaths.length} 个项目的本地路径未找到:`);
        for (const item of result.missingProjectPaths) {
          console.warn(`  - ${item.name}: ${item.path || '(未设置路径)'}`);
        }
        console.warn('  提示：请在 .local/machine.local.yaml 中更新实际物理路径');
      }

      if (result.missingEnvVars.length > 0) {
        console.warn(`\n⚠ 检测到 ${result.missingEnvVars.length} 项缺失的 MCP 环境变量占位符:`);
        for (const v of result.missingEnvVars) {
          const scopeLabel =
            v.scope === 'system' ? '[System]' : `[Project: ${v.projectName ?? ''}]`;
          console.warn(`  - \${${v.name}}  (${scopeLabel} MCP: ${v.serverName})`);
        }
        console.warn('  提示：请在本机环境变量或对应客户端 Plugin variables 中补全上述变量');
      }
    });

  hubCmd
    .command('status')
    .description('查看当前挂载的 Hub 与本机纳管状态')
    .action(async (_options: unknown, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const paths = getHubPaths(homeDir);

      console.log('AgentHub 状态汇总:');
      console.log(`  Hub 根目录 : ${homeDir}`);
      console.log(
        `  Personal Hub: ${paths.personalDir} [${(await isDirectory(paths.personalDir)) ? '已就绪' : '缺失'}]`,
      );
      console.log(
        `  Company Hub : ${paths.companyDir} [${(await isDirectory(paths.companyDir)) ? '已就绪' : '未挂载/缺失'}]`,
      );
      console.log(`  本机配置   : ${paths.machineConfigPath}`);

      try {
        const machine = await loadMachineConfig(paths.machineConfigPath);
        const projects = Object.entries(machine.projects);
        console.log(`\n已纳管项目 (${projects.length} 个):`);
        if (projects.length === 0) {
          console.log('  (暂无项目，可使用 "ahub project add <path>" 纳管)');
        } else {
          for (const [name, binding] of projects) {
            const exists = binding.path ? await isDirectory(binding.path) : false;
            console.log(
              `  - ${name.padEnd(24)} [${binding.hub.padEnd(8)}] profile: ${binding.profile.padEnd(20)} ${exists ? '✔' : '✖ 路径缺失'} (${binding.path})`,
            );
          }
        }
      } catch {
        console.warn(
          '  ⚠ 未找到有效的 machine.local.yaml，请运行 "ahub hub init" 或 "ahub hub restore"',
        );
      }
    });

  hubCmd
    .command('detach <target>')
    .description('离职一键卸载指定域（目前支持 company）：清理投影、状态、经验卡并执行跨域复检')
    .option('-d, --dry-run', '模拟执行，预览全部影响面但不实际修改磁盘')
    .addHelpText(
      'after',
      `
示例:
  ahub hub detach company --dry-run   预览离职卸载公司域将清理的全部项目投影与本地状态
  ahub hub detach company             执行离职一键卸载公司域并完成系统级跨域复检
`,
    )
    .action(async (target: string, options: { dryRun?: boolean }, cmd: Command) => {
      if (target !== 'company') {
        throw new AgentHubError(
          'INVALID_HUB_TARGET',
          `无效的 detach 目标 "${target}"，当前仅支持 company`,
          EXIT_CODES.USAGE,
        );
      }

      const dryRun = Boolean(options.dryRun);
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const homeDir = await resolveHubHome(globalOpts.home);
      const paths = getHubPaths(homeDir);
      const machine = await loadMachineConfig(paths.machineConfigPath);
      const customTargets = await loadCustomTargets(homeDir);

      const companyProjects = Object.entries(machine.projects)
        .filter(([, binding]) => binding.hub === 'company')
        .sort(([a], [b]) => a.localeCompare(b));

      const projectCleanSummary: Array<{
        name: string;
        path: string;
        pathExists: boolean;
        cleanedFiles: number;
        removedFiles: number;
        removedDirs: number;
        excludeCleaned: boolean;
        fingerprintRemoved: boolean;
        manifestRemoved: boolean;
      }> = [];
      const extraTargets = new Set<TargetId>();

      for (const [projName, binding] of companyProjects) {
        const exists = Boolean(binding.path) && (await isDirectory(binding.path));
        if (exists) {
          const ctx = await collectProjectCleanContext(homeDir, projName, binding);
          for (const t of ctx.targets) {
            extraTargets.add(t);
          }
          const report = await cleanProjectProjections(
            binding.path,
            ctx.targets,
            customTargets.targets,
            {
              mcpServerNames: ctx.mcpServerNames,
              homeDir,
              projectName: projName,
              dryRun,
            },
          );
          projectCleanSummary.push({
            name: projName,
            path: binding.path,
            pathExists: true,
            cleanedFiles: report.cleanedFiles.length,
            removedFiles: report.removedFiles.length,
            removedDirs: report.removedDirs.length,
            excludeCleaned: report.excludeCleaned,
            fingerprintRemoved: Boolean(report.fingerprintRemoved),
            manifestRemoved: Boolean(report.manifestRemoved),
          });
        } else {
          for (const t of binding.targets) {
            extraTargets.add(t);
          }
          projectCleanSummary.push({
            name: projName,
            path: binding.path,
            pathExists: false,
            cleanedFiles: 0,
            removedFiles: 0,
            removedDirs: 0,
            excludeCleaned: false,
            fingerprintRemoved: false,
            manifestRemoved: false,
          });
        }
      }

      const configuredGlobalTargets = Array.isArray(machine.targets)
        ? machine.targets
        : machine.targets.global;
      const effectiveGlobalTargets = Array.from(
        new Set<TargetId>([...configuredGlobalTargets, ...extraTargets]),
      );
      const exclusiveCompanyMcp = await collectExclusiveCompanyMcpNames(
        paths.personalDir,
        paths.companyDir,
      );
      const globalClean = await cleanGlobalProjections({
        hubSkillRoots: [path.join(paths.companyDir, 'skills')],
        targets: effectiveGlobalTargets,
        mcpServerNames: exclusiveCompanyMcp,
        customTargets: customTargets.targets,
        dryRun,
      });

      const detachRes = await detachCompanyHub(homeDir, { dryRun });

      const modePrefix = dryRun ? '[Dry-Run] ' : '';
      console.log(
        `✔ ${modePrefix}Company Hub 卸载${dryRun ? '预览' : '完成'}: 共涉及 ${detachRes.detachedProjects.length} 个公司项目`,
      );

      for (const item of projectCleanSummary) {
        if (item.pathExists) {
          const excludeTag = item.excludeCleaned ? ', .git/info/exclude 已清理' : '';
          console.log(
            `  - ${item.name} (${item.path}): 剥离/更新 ${item.cleanedFiles} 个, 删除 ${item.removedFiles} 个文件, 移除 ${item.removedDirs} 个目录${excludeTag}`,
          );
        } else {
          console.log(`  - ${item.name} (路径已不存在): 仅解绑注册与状态`);
        }
      }

      const totalFingerprints = dryRun
        ? detachRes.removedFingerprints.length
        : detachRes.removedFingerprints.length +
          projectCleanSummary.filter((p) => p.fingerprintRemoved).length;
      const totalManifests = dryRun
        ? detachRes.removedManifests.length
        : detachRes.removedManifests.length +
          projectCleanSummary.filter((p) => p.manifestRemoved).length;

      console.log(
        `  * 本地状态清理: 指纹 ${totalFingerprints} 个, Manifest ${totalManifests} 个, 采集文件删除 ${detachRes.removedHarvestedFiles.length} 个/裁剪 ${detachRes.prunedHarvestedFiles.length} 个, 待审经验卡 ${detachRes.removedPendingCards.length} 张`,
      );
      console.log(
        `  * 系统目录残留清理: Skills 链接 ${globalClean.removedSkillLinks.length} 项, MCP 文件更新 ${globalClean.cleanedMcpFiles.length} 个`,
      );

      const postMachine = dryRun ? machine : await loadMachineConfig(paths.machineConfigPath);
      const auditIssues = await checkDomainIsolationAudit(homeDir, paths, postMachine, {});
      const globalLeaks = auditIssues.filter((i) => i.code === 'GLOBAL_COMPANY_LEAK');
      if (globalLeaks.length === 0) {
        console.log('  ✔ 系统级跨域复检通过：用户主目录 company 资产已归零');
      } else {
        console.warn(
          `  ⚠ 系统级跨域复检发现 ${globalLeaks.length} 项残留${dryRun ? '（将在正式执行时清理或需人工确认）' : ''}:`,
        );
        for (const leak of globalLeaks) {
          console.warn(`    - ${leak.message}`);
        }
      }

      if (detachRes.agyPluginReminders.length > 0) {
        console.log('\n⚠ AGY 本机 Workspace Plugin 变量授权清理提醒:');
        for (const rem of detachRes.agyPluginReminders) {
          console.log(
            `  - [${rem.projectName}] 插件 ID: ${rem.pluginId} (目录: ${rem.pluginRelDir})`,
          );
        }
        console.log(
          '  提示：请在 AGY 插件管理界面移除上述公司项目曾填写的敏感 variables 授权状态。',
        );
      }

      console.log(
        `\n  剩余个人项目 (${detachRes.remainingPersonalProjects.length} 个): ${detachRes.remainingPersonalProjects.join(', ') || '(无)'}`,
      );
      console.log(
        `  注：company SoT 源码目录已保留（如需彻底移除请手动删除）: ${detachRes.preservedCompanyHubDir}`,
      );
      if (!dryRun) {
        console.log('  建议下一步执行 "ahub doctor --all" 与 "ahub sync" 确认剩余个人项目健康。');
      }
    });

  hubCmd
    .command('remove <target>')
    .alias('rm')
    .description('按 Hub 批量解绑关联项目，可选清理项目与全局投影 (别名: rm)')
    .option('-c, --clean', '同时清理关联项目投影、全局 Skills 软链、全局 MCP 与状态指纹')
    .option('-d, --dry-run', '模拟执行，预览将要解绑与清理的目标但不实际修改文件')
    .addHelpText(
      'after',
      `
示例:
  ahub hub remove company             仅解绑所有 company 项目（保留项目生成物与 SoT 源码）
  ahub hub remove company --clean     换公司整包卸载：解绑并清理所有公司项目、公司 Skills 软链与 MCP
  ahub hub remove all -c --dry-run    模拟全量卸载所有 Hub 的本机绑定与投影
`,
    )
    .action(
      async (target: string, options: { clean?: boolean; dryRun?: boolean }, cmd: Command) => {
        if (target !== 'personal' && target !== 'company' && target !== 'all') {
          throw new AgentHubError(
            'INVALID_HUB_TARGET',
            `无效的 Hub 目标 "${target}"，仅支持 personal | company | all`,
            EXIT_CODES.USAGE,
          );
        }

        const globalOpts = cmd.optsWithGlobals() as { home?: string };
        const homeDir = await resolveHubHome(globalOpts.home);
        const result = await removeHub(homeDir, target as HubRemoveTarget, {
          clean: options.clean,
          dryRun: options.dryRun,
        });

        const modePrefix = result.dryRun ? '[Dry-Run] ' : '';
        console.log(
          `✔ ${modePrefix}Hub "${result.target}" 卸载完成: 共处理 ${result.removedProjects.length} 个关联项目`,
        );

        for (const item of result.removedProjects) {
          if (item.cleanReport) {
            console.log(
              `  - ${item.name} [${item.hub}]: 已清理/更新 ${item.cleanReport.cleanedFiles.length} 个文件, 删除 ${item.cleanReport.removedFiles.length} 个托管文件, 移除 ${item.cleanReport.removedDirs.length} 个目录`,
            );
          } else {
            const pathNote = item.pathExists ? '' : ' (路径已不存在)';
            console.log(`  - ${item.name} [${item.hub}]${pathNote}: 已解绑`);
          }
        }

        if (result.globalCleanReport) {
          const g = result.globalCleanReport;
          console.log(
            `  * 全局清理: 移除 Skills 链接/副本 ${g.removedSkillLinks.length} 项, 清理 MCP 文件 ${g.cleanedMcpFiles.length} 个, 删除空 MCP 文件 ${g.removedMcpFiles.length} 个`,
          );
        }
        if (result.bootstrapRemoved) {
          console.log('  * 已移除指向当前 Hub 的全局 bootstrap.json 引导配置');
        }
        console.log(`  注：SoT 源码目录已安全保留: ${result.preservedHubDirs.join(', ')}`);
      },
    );
}

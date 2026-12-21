import path from 'node:path';
import * as prompts from '@clack/prompts';
import type { Command } from 'commander';
import { type AdoptSourceKind, executeAdopt, scanAdoptCandidates } from '../core/adopt/index.js';
import { AgentHubError, EXIT_CODES } from '../core/errors.js';

interface AdoptCliOptions {
  readonly from?: AdoptSourceKind;
  readonly yes?: boolean;
}

export function registerAdoptCommand(program: Command): void {
  program
    .command('adopt [dir]')
    .alias('import')
    .description('从存量手写配置或竞品（.ruler / .rulesync）无损收编至 .agenthub/ (别名: import)')
    .option('--from <source>', '指定来源类型 (auto | agents | ruler | rulesync)', 'auto')
    .option('-y, --yes', '免交互自动收编全部探测到的规则与配置', false)
    .action(async (dir: string | undefined, options: AdoptCliOptions) => {
      const projectDir = path.resolve(dir ?? process.cwd());
      const from = options.from ?? 'auto';
      if (!['auto', 'agents', 'ruler', 'rulesync'].includes(from)) {
        throw new AgentHubError(
          'INVALID_OPTION',
          `不支持的 --from 来源: ${from}`,
          EXIT_CODES.USAGE,
        );
      }

      const scan = await scanAdoptCandidates(projectDir, from);
      if (
        scan.rules.length === 0 &&
        scan.mcpServers.length === 0 &&
        scan.permissions.length === 0 &&
        scan.ignorePatterns.length === 0
      ) {
        console.log('未探测到可收编的现有规则、MCP 或权限配置。');
        return;
      }

      let selectedRuleIds: string[] | undefined;
      let selectedMcpNames: string[] | undefined;
      let selectedPermissionIds: string[] | undefined;

      if (!options.yes) {
        prompts.intro(`🔍 AgentHub 无损收编向导 (${scan.detectedSources.join(', ')})`);

        if (scan.rules.length > 0) {
          const picked = await prompts.multiselect({
            message:
              '选择要纳入 .agenthub/ 统一托管的规则（未选中的手写段落将留在 AGENTS.md 块外）:',
            options: scan.rules.map((r) => ({
              value: r.id,
              label: r.title,
              hint: r.sourceFile,
            })),
            initialValues: scan.rules.map((r) => r.id),
            required: false,
          });
          if (prompts.isCancel(picked)) {
            prompts.cancel('已取消收编');
            return;
          }
          selectedRuleIds = picked as string[];
        }

        if (scan.mcpServers.length > 0) {
          const picked = await prompts.multiselect({
            message: '选择要纳入 .agenthub/mcp.yaml 托管的 MCP 服务（未选中的保留原样）:',
            options: scan.mcpServers.map((m) => ({
              value: m.name,
              label: m.name,
              hint: m.sourceFile,
            })),
            initialValues: scan.mcpServers.map((m) => m.name),
            required: false,
          });
          if (prompts.isCancel(picked)) {
            prompts.cancel('已取消收编');
            return;
          }
          selectedMcpNames = picked as string[];
        }

        if (scan.permissions.length > 0) {
          const picked = await prompts.multiselect({
            message: '选择要纳入托管的权限条目:',
            options: scan.permissions.map((p) => ({
              value: p.id,
              label: `[${p.category}] ${p.rule}`,
            })),
            initialValues: scan.permissions.map((p) => p.id),
            required: false,
          });
          if (prompts.isCancel(picked)) {
            prompts.cancel('已取消收编');
            return;
          }
          selectedPermissionIds = picked as string[];
        }
      }

      const report = await executeAdopt(projectDir, scan, {
        from,
        selectedRuleIds,
        selectedMcpNames,
        selectedPermissionIds,
      });

      console.log(`✔ 收编完成 (${report.projectDir}):`);
      console.log(`  * 纳入规则: ${report.adoptedRules.length} 项`);
      console.log(`  * 纳入 MCP: ${report.adoptedMcp.length} 项`);
      console.log(`  * 纳入权限: ${report.adoptedPermissionsCount} 项`);
      if (report.preservedAgentsSections > 0) {
        console.log(`  * AGENTS.md 块外保留手写段落: ${report.preservedAgentsSections} 项`);
      }
      if (report.txId) {
        console.log(`  * 事务快照: ${report.txId}（如需撤回可运行 "ahub revert"）`);
      }
    });
}

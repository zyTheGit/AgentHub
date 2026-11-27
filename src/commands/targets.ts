import type { Command } from 'commander';
import {
  getHubPaths,
  loadCustomTargets,
  loadMachineConfig,
  resolveHubHome,
} from '../core/sot/index.js';
import { createTargetRegistry, type TargetDescriptor } from '../core/sync/target-registry.js';
import { type CustomTargetDefinition, DEFAULT_TARGETS, type TargetId } from '../schema/index.js';

interface TargetsCliOptions {
  readonly default?: boolean;
  readonly json?: boolean;
}

interface TargetViewItem {
  readonly id: TargetId;
  readonly builtin: boolean;
  readonly isDefault: boolean;
  readonly isGlobalEnabled: boolean;
  readonly extendsFrom?: TargetId;
  readonly supportsSystem: boolean;
  readonly supportsProject: boolean;
  readonly description: string;
}

function hasSystemSupport(desc: TargetDescriptor): boolean {
  return Boolean(
    desc.system.rules || desc.system.skillsDir || desc.system.agentsDir || desc.system.mcp,
  );
}

async function loadOptionalHubState(explicitHome?: string): Promise<{
  readonly customTargets: Record<string, CustomTargetDefinition>;
  readonly machineGlobalTargets?: readonly TargetId[];
}> {
  try {
    const homeDir = await resolveHubHome(explicitHome);
    const paths = getHubPaths(homeDir);
    const [customRes, machineRes] = await Promise.all([
      loadCustomTargets(homeDir).catch(() => ({ targets: {} })),
      loadMachineConfig(paths.machineConfigPath).catch(() => undefined),
    ]);
    return {
      customTargets: customRes.targets,
      machineGlobalTargets: machineRes?.global_targets,
    };
  } catch {
    return { customTargets: {} };
  }
}

function formatScopeLabel(item: TargetViewItem): string {
  if (item.supportsSystem && item.supportsProject) {
    return '全局+项目';
  }
  if (item.supportsSystem) {
    return '仅全局';
  }
  if (item.supportsProject) {
    return '仅项目';
  }
  return '-';
}

/** 注册 `ahub targets` 命令：查看默认及全部支持的客户端目标。 */
export function registerTargetsCommand(program: Command): void {
  program
    .command('targets')
    .alias('target')
    .description('查看默认启用及全部支持的 AI 客户端列表（含自定义扩展）')
    .option('--default', '仅显示默认启用的客户端 (DEFAULT_TARGETS)', false)
    .option('--json', '以 JSON 格式输出', false)
    .action(async (options: TargetsCliOptions, cmd: Command) => {
      const globalOpts = cmd.optsWithGlobals() as { home?: string };
      const { customTargets, machineGlobalTargets } = await loadOptionalHubState(globalOpts.home);

      const registry = createTargetRegistry({ customTargets });
      const defaultSet = new Set<TargetId>(DEFAULT_TARGETS);
      const machineGlobalSet = machineGlobalTargets
        ? new Set<TargetId>(machineGlobalTargets)
        : undefined;

      const allItems: TargetViewItem[] = registry.listAll().map((desc) => ({
        id: desc.id,
        builtin: desc.builtin,
        isDefault: defaultSet.has(desc.id),
        isGlobalEnabled: machineGlobalSet ? machineGlobalSet.has(desc.id) : defaultSet.has(desc.id),
        extendsFrom: desc.extendsFrom,
        supportsSystem: hasSystemSupport(desc),
        supportsProject: true,
        description: desc.description,
      }));

      const items = options.default ? allItems.filter((item) => item.isDefault) : allItems;

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              default_targets: [...DEFAULT_TARGETS],
              ...(machineGlobalTargets ? { global_targets: [...machineGlobalTargets] } : {}),
              targets: items,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(
        `默认启用 (DEFAULT_TARGETS, ${DEFAULT_TARGETS.length} 个): ${DEFAULT_TARGETS.join(', ')}`,
      );
      if (machineGlobalTargets) {
        console.log(
          `当前本机 global_targets (${machineGlobalTargets.length} 个): ${machineGlobalTargets.join(', ')}`,
        );
      }

      const builtinItems = items.filter((item) => item.builtin);
      const customItems = items.filter((item) => !item.builtin);

      console.log(`\n内置支持客户端 (共 ${builtinItems.length} 个):`);
      console.log(`  ${'ID'.padEnd(14)}${'默认'.padEnd(8)}${'作用域'.padEnd(12)}说明`);
      console.log(`  ${'-'.repeat(72)}`);
      for (const item of builtinItems) {
        const defMark = item.isDefault ? '✔' : '-';
        console.log(
          `  ${item.id.padEnd(14)}${defMark.padEnd(8)}${formatScopeLabel(item).padEnd(12)}${item.description}`,
        );
      }

      if (customItems.length > 0) {
        console.log(`\n自定义扩展客户端 (custom-targets.yaml, 共 ${customItems.length} 个):`);
        console.log(`  ${'ID'.padEnd(18)}${'继承自'.padEnd(14)}${'作用域'.padEnd(12)}说明`);
        console.log(`  ${'-'.repeat(72)}`);
        for (const item of customItems) {
          console.log(
            `  ${item.id.padEnd(18)}${(item.extendsFrom ?? '-').padEnd(14)}${formatScopeLabel(item).padEnd(12)}${item.description}`,
          );
        }
      }
    });
}

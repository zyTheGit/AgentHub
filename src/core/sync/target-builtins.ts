import path from 'node:path';
import { buildIdeBuiltinDescriptor } from './target-builtins-ide.js';
import type { BuiltinTargetId, TargetDescriptor } from './target-types.js';

/** 内置 14 大 AI 客户端标识列表 */
export const BUILTIN_TARGET_IDS: readonly BuiltinTargetId[] = [
  'agy',
  'qoder',
  'qoder-cn',
  'claude',
  'codex',
  'pi',
  'trae',
  'cursor',
  'copilot',
  'windsurf',
  'cline',
  'roo',
  'gemini',
  'opencode',
];

const BUILTIN_TARGET_SET = new Set<string>(BUILTIN_TARGET_IDS);

const AGY_RESERVED_AGENTS: readonly string[] = [
  'self',
  'browser',
  'research',
  'deepagent',
  'review-agent',
];

/** 判定是否为内置 Target ID */
export function isBuiltinTargetId(id: string): id is BuiltinTargetId {
  return BUILTIN_TARGET_SET.has(id);
}

/**
 * 构建内置 6 大客户端的声明式双层投影描述符（支持通过 homeRootOverride 重定向用户级根目录）。
 */
export function buildBuiltinDescriptor(
  id: BuiltinTargetId,
  userHomeDir: string,
  homeRootOverride?: string,
): TargetDescriptor {
  const hasCustomRoot = homeRootOverride !== undefined;

  switch (id) {
    case 'agy': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.gemini', 'config');
      const pluginDir = path.join(homeRoot, 'plugins', 'agenthub-global');
      return {
        id: 'agy',
        builtin: true,
        description: 'Antigravity CLI / IDE',
        system: {
          homeRoot,
          rules: {
            strategy: 'plugin',
            pluginId: 'agenthub-global',
            pluginDir,
            manifestFilePath: path.join(pluginDir, 'plugin.json'),
            filePath: path.join(pluginDir, 'rules', 'AGENTS.md'),
            legacyConflictPaths: [path.join(userHomeDir, '.gemini', 'GEMINI.md')],
          },
          skillsDir: path.join(homeRoot, 'skills'),
          agentsDir: path.join(pluginDir, 'agents'),
          mcp: {
            strategy: 'json-merge-managed',
            filePath: path.join(homeRoot, 'mcp_config.json'),
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
            stripType: true,
            rejectSse: true,
          },
        },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            scopedDir: '.agents/rules',
            scopedExt: '.md',
            legacyRulesDirs: ['.agents/rules'],
          },
          skillsDir: '.agents/skills',
          skillLinkMode: process.platform === 'win32' ? 'copy' : undefined,
          agents: {
            dir: '.agents/agents',
            mode: 'conditional-subagent',
            reservedNames: AGY_RESERVED_AGENTS,
          },
          mcp: {
            strategy: 'workspace-plugin',
            pluginsDir: '.agents/plugins',
            pluginIdPrefix: 'agenthub-proj-',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
            stripType: true,
            resolveRelativeCwd: true,
            rejectSse: true,
            envMode: 'agy-plugin-variables',
          },
        },
      };
    }

    case 'qoder': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.qoder');
      return {
        id: 'qoder',
        builtin: true,
        description: 'Qoder IDE / CLI',
        system: {
          homeRoot,
          rules: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'AGENTS.md'),
          },
          skillsDir: path.join(homeRoot, 'skills'),
          agentsDir: path.join(homeRoot, 'agents'),
          mcp: {
            strategy: 'json-merge-managed',
            filePath: path.join(homeRoot, 'settings.json'),
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            scopedDir: '.qoder/rules',
            scopedExt: '.md',
            legacyRulesDirs: ['.qoder/rules'],
          },
          skillsDir: '.qoder/skills',
          agents: {
            dir: '.qoder/agents',
            mode: 'direct',
          },
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.mcp.json',
            localPath: '.qoder/settings.local.json',
            legacyPaths: ['.qoder/mcp.json'],
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'qoder-cn': {
      const base = buildBuiltinDescriptor(
        'qoder',
        userHomeDir,
        homeRootOverride ?? path.join(userHomeDir, '.qoder-cn'),
      );
      return {
        ...base,
        id: 'qoder-cn',
        description: 'Qoder CN IDE / CLI',
      };
    }

    case 'claude': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.claude');
      return {
        id: 'claude',
        builtin: true,
        description: 'Claude Code',
        system: {
          homeRoot,
          rules: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'CLAUDE.md'),
          },
          skillsDir: path.join(homeRoot, 'skills'),
        },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            thinShellFile: 'CLAUDE.md',
            scopedDir: '.claude/rules',
            scopedExt: '.md',
            legacyRulesDirs: ['.claude/rules'],
          },
          skillsDir: '.claude/skills',
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.mcp.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'codex': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.codex');
      return {
        id: 'codex',
        builtin: true,
        description: 'OpenAI Codex CLI',
        system: {
          homeRoot,
          rules: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'AGENTS.md'),
          },
          skillsDir: hasCustomRoot
            ? path.join(homeRoot, 'skills')
            : path.join(userHomeDir, '.agents', 'skills'),
          mcp: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'config.toml'),
            format: 'toml_mcp_servers',
            rootKey: 'mcp_servers',
          },
        },
        project: {
          readsAgentsMd: true,
          rules: { alwaysOnMode: 'agents-md-only' },
          skillsDir: '.agents/skills',
          mcp: {
            strategy: 'managed-block',
            sharedPath: '.codex/config.toml',
            format: 'toml_mcp_servers',
            rootKey: 'mcp_servers',
          },
        },
      };
    }

    case 'pi': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.pi');
      return {
        id: 'pi',
        builtin: true,
        description: 'Pi Coding Agent',
        system: {
          homeRoot,
          rules: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'agent', 'APPEND_SYSTEM.md'),
          },
          skillsDir: hasCustomRoot
            ? path.join(homeRoot, 'skills')
            : path.join(userHomeDir, '.agents', 'skills'),
        },
        project: {
          readsAgentsMd: true,
          rules: { alwaysOnMode: 'agents-md-only' },
          skillsDir: '.agents/skills',
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.pi/settings.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'trae': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.trae');
      return {
        id: 'trae',
        builtin: true,
        description: 'Trae IDE',
        system: { homeRoot },
        project: {
          readsAgentsMd: false,
          rules: {
            alwaysOnMode: 'trae-modular',
            singleFile: '.trae/rules/project_rules.md',
            scopedDir: '.trae/rules',
            scopedExt: '.md',
          },
          skillsDir: '.trae/skills',
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.trae/mcp.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'cursor':
    case 'copilot':
    case 'windsurf':
    case 'cline':
    case 'roo':
    case 'gemini':
    case 'opencode':
      return buildIdeBuiltinDescriptor(id, userHomeDir, homeRootOverride);
  }
}

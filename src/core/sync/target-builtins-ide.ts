import path from 'node:path';
import type { TargetDescriptor } from './target-types.js';

export type IdeBuiltinTargetId =
  | 'cursor'
  | 'copilot'
  | 'windsurf'
  | 'cline'
  | 'roo'
  | 'gemini'
  | 'opencode';

/** 构建新增 7 大主流 IDE/CLI 客户端的声明式双层投影描述符 */
export function buildIdeBuiltinDescriptor(
  id: IdeBuiltinTargetId,
  userHomeDir: string,
  homeRootOverride?: string,
): TargetDescriptor {
  switch (id) {
    case 'cursor': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.cursor');
      return {
        id: 'cursor',
        builtin: true,
        description: 'Cursor IDE',
        system: { homeRoot },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            scopedDir: '.cursor/rules',
            scopedExt: '.mdc',
            legacyRulesDirs: ['.cursor/rules'],
          },
          skillsDir: '.cursor/skills',
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.cursor/mcp.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'copilot': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.copilot');
      return {
        id: 'copilot',
        builtin: true,
        description: 'GitHub Copilot',
        system: { homeRoot },
        project: {
          readsAgentsMd: false,
          rules: {
            alwaysOnMode: 'single-file',
            singleFile: '.github/copilot-instructions.md',
            scopedDir: '.github/instructions',
            scopedExt: '.instructions.md',
          },
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.vscode/mcp.json',
            format: 'json_mcp_servers',
            rootKey: 'servers',
          },
        },
      };
    }

    case 'windsurf': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.codeium', 'windsurf');
      return {
        id: 'windsurf',
        builtin: true,
        description: 'Windsurf',
        system: {
          homeRoot,
          mcp: {
            strategy: 'json-merge-managed',
            filePath: path.join(homeRoot, 'mcp_config.json'),
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            scopedDir: '.windsurf/rules',
            scopedExt: '.md',
          },
        },
      };
    }

    case 'cline': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.cline');
      return {
        id: 'cline',
        builtin: true,
        description: 'Cline',
        system: { homeRoot },
        project: {
          readsAgentsMd: false,
          rules: {
            alwaysOnMode: 'single-file',
            singleFile: '.clinerules/00-agenthub.md',
            scopedDir: '.clinerules',
            scopedExt: '.md',
          },
        },
      };
    }

    case 'roo': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.roo');
      return {
        id: 'roo',
        builtin: true,
        description: 'Roo Code',
        system: { homeRoot },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
            scopedDir: '.roo/rules',
            scopedExt: '.md',
          },
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.roo/mcp.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'gemini': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.gemini');
      return {
        id: 'gemini',
        builtin: true,
        description: 'Gemini CLI',
        system: {
          homeRoot,
          rules: {
            strategy: 'managed-block',
            filePath: path.join(homeRoot, 'GEMINI.md'),
          },
        },
        project: {
          readsAgentsMd: false,
          rules: {
            alwaysOnMode: 'single-file',
            singleFile: 'GEMINI.md',
          },
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: '.gemini/settings.json',
            format: 'json_mcp_servers',
            rootKey: 'mcpServers',
          },
        },
      };
    }

    case 'opencode': {
      const homeRoot = homeRootOverride ?? path.join(userHomeDir, '.config', 'opencode');
      return {
        id: 'opencode',
        builtin: true,
        description: 'OpenCode',
        system: { homeRoot },
        project: {
          readsAgentsMd: true,
          rules: {
            alwaysOnMode: 'agents-md-only',
          },
          mcp: {
            strategy: 'json-merge-managed',
            sharedPath: 'opencode.json',
            format: 'json_mcp_servers',
            rootKey: 'mcp',
          },
        },
      };
    }
  }
}

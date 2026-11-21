import { z } from 'zod';

/** 自定义 Target 的规则输出模式 */
export const CustomTargetRulesSchema = z.object({
  /** 单文件输出路径（相对于项目根目录，如 ".cursorrules" 或 "AGENTS.md"） */
  single_file: z.string().min(1).optional(),
  /** 多规则分文件目录（相对于项目根目录，如 ".cursor/rules"） */
  dir: z.string().min(1).optional(),
  /** 多规则文件扩展名（默认 .md，如 .mdc） */
  ext: z.string().default('.md'),
});
export type CustomTargetRules = z.infer<typeof CustomTargetRulesSchema>;

/** 自定义 Target 的 MCP 映射模式 */
export const CustomTargetMcpSchema = z.object({
  /** MCP 文件路径（如 ".cursor/mcp.json"） */
  path: z.string().min(1),
  /** 格式类型：支持 json_mcp_servers ({ mcpServers: {...} }) 或 toml_mcp_servers */
  format: z.enum(['json_mcp_servers', 'toml_mcp_servers']).default('json_mcp_servers'),
  /** 顶级键名覆盖（默认 mcpServers） */
  root_key: z.string().default('mcpServers'),
});
export type CustomTargetMcp = z.infer<typeof CustomTargetMcpSchema>;

/** 自定义 Target 完整定义 */
export const CustomTargetDefinitionSchema = z.object({
  description: z.string().optional(),
  rules: CustomTargetRulesSchema.optional(),
  mcp: CustomTargetMcpSchema.optional(),
  skills_dir: z.string().optional(),
});
export type CustomTargetDefinition = z.infer<typeof CustomTargetDefinitionSchema>;

/** custom-targets.yaml 根结构 */
export const CustomTargetsRegistrySchema = z.object({
  targets: z.record(z.string(), CustomTargetDefinitionSchema).default({}),
});
export type CustomTargetsRegistry = z.infer<typeof CustomTargetsRegistrySchema>;

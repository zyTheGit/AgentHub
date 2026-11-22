import { z } from 'zod';

/** 自定义 Target 的规则输出模式 */
export const CustomTargetRulesSchema = z.object({
  /** 单文件输出路径（项目级如 ".cursorrules" / "AGENTS.md"，系统级如 "~/.qoder-cn/AGENTS.md"） */
  single_file: z.string().min(1).optional(),
  /** 多规则分文件目录（相对于项目根目录，如 ".cursor/rules"） */
  dir: z.string().min(1).optional(),
  /** 多规则文件扩展名（默认 .md，如 .mdc） */
  ext: z.string().default('.md'),
});
export type CustomTargetRules = z.infer<typeof CustomTargetRulesSchema>;

/** 自定义 Target 的 MCP 序列化格式 */
export const CustomTargetMcpFormatSchema = z.enum(['json_mcp_servers', 'toml_mcp_servers']);
export type CustomTargetMcpFormat = z.infer<typeof CustomTargetMcpFormatSchema>;

/** 自定义 Target 的 MCP 映射模式 */
export const CustomTargetMcpSchema = z.object({
  /** MCP 文件路径（如 ".cursor/mcp.json" 或 "~/.qoder-cn/settings.json"） */
  path: z.string().min(1),
  /** 当项目 git_exclude=true 时的私有 MCP 文件路径（如 ".qoder/settings.local.json"） */
  local_path: z.string().min(1).optional(),
  /** 格式类型：支持 json_mcp_servers ({ mcpServers: {...} }) 或 toml_mcp_servers */
  format: CustomTargetMcpFormatSchema.default('json_mcp_servers'),
  /** 顶级键名覆盖（默认 mcpServers） */
  root_key: z.string().default('mcpServers'),
});
export type CustomTargetMcp = z.infer<typeof CustomTargetMcpSchema>;

/** 自定义 Target 单层作用域配置（用于 system / project 双层定义） */
export const CustomTargetScopeSchema = z.object({
  rules: CustomTargetRulesSchema.optional(),
  mcp: CustomTargetMcpSchema.optional(),
  skills_dir: z.string().min(1).optional(),
  agents_dir: z.string().min(1).optional(),
});
export type CustomTargetScope = z.infer<typeof CustomTargetScopeSchema>;

/**
 * 自定义 Target 完整定义（100% 向后兼容 v1 扁平字段）：
 * - `extends`: 继承内置 Target（如 `qoder`）或其他自定义 Target
 * - `home_root`: 覆写客户端用户主目录根路径（如 `"~/.qoder-cn"`）
 * - `system` / `project`: v2 双层投影覆写配置
 * - 顶层 `rules` / `mcp` / `skills_dir` / `agents_dir`: v1 向后兼容字段
 */
export const CustomTargetDefinitionSchema = z.object({
  description: z.string().optional(),
  extends: z.string().min(1).optional(),
  home_root: z.string().min(1).optional(),
  system: CustomTargetScopeSchema.optional(),
  project: CustomTargetScopeSchema.optional(),
  rules: CustomTargetRulesSchema.optional(),
  mcp: CustomTargetMcpSchema.optional(),
  skills_dir: z.string().optional(),
  agents_dir: z.string().min(1).optional(),
});
export type CustomTargetDefinition = z.infer<typeof CustomTargetDefinitionSchema>;

/** custom-targets.yaml 根结构 */
export const CustomTargetsRegistrySchema = z.object({
  targets: z.record(z.string(), CustomTargetDefinitionSchema).default({}),
});
export type CustomTargetsRegistry = z.infer<typeof CustomTargetsRegistrySchema>;

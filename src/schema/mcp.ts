import { z } from 'zod';

/** MCP 传输协议类型。 */
export const McpTransportSchema = z.enum(['stdio', 'sse', 'http']);
export type McpTransport = z.infer<typeof McpTransportSchema>;

/** 单个 MCP Server 声明（密钥必须使用 ${ENV_VAR} 占位符）。 */
export const McpServerSchema = z.object({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  /** stdio 子进程工作目录（相对路径在 AGY Workspace Plugin 中自动转为项目绝对路径） */
  cwd: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  transport: McpTransportSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Streamable HTTP 请求头（支持 ${ENV_VAR} 占位符） */
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
});
export type McpServerConfig = z.infer<typeof McpServerSchema>;

/** MCP 注册表文件（`<home>/mcp.yaml`、`.agenthub/mcp.yaml` 等）。 */
export const McpRegistrySchema = z.object({
  servers: z.record(z.string(), McpServerSchema).default({}),
});
export type McpRegistry = z.infer<typeof McpRegistrySchema>;

import { z } from 'zod';

/** Target MCP 序列化格式（供内置 TargetDescriptor 使用） */
export const CustomTargetMcpFormatSchema = z.enum(['json_mcp_servers', 'toml_mcp_servers']);
export type CustomTargetMcpFormat = z.infer<typeof CustomTargetMcpFormatSchema>;

const LEGACY_CUSTOM_TARGET_FIELDS = new Set([
  'rules',
  'mcp',
  'skills_dir',
  'agents_dir',
  'system',
  'project',
]);

/**
 * custom-targets.yaml v1.0 变体派生定义（Clean Slate）：
 * 仅允许基于内置 Target ID 派生并重定向 `home_root`，拒绝旧版 v0.x 扁平定义字段。
 */
export const CustomTargetDefinitionSchema = z
  .object({
    extends: z
      .string({ error: 'custom-targets.yaml v1.0 变体必须指定 extends（内置 Target ID）' })
      .min(1, 'custom-targets.yaml v1.0 变体必须指定 extends（内置 Target ID）'),
    home_root: z
      .string({ error: 'custom-targets.yaml v1.0 变体必须指定 home_root' })
      .min(1, 'custom-targets.yaml v1.0 变体必须指定 home_root'),
    description: z.string().optional(),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    const allowed = new Set(['extends', 'home_root', 'description']);
    for (const key of Object.keys(val)) {
      if (allowed.has(key)) {
        continue;
      }
      if (LEGACY_CUSTOM_TARGET_FIELDS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `custom-targets.yaml v1.0 仅支持变体派生（extends + home_root + 可选 description），不再支持旧版 v0.x 字段 "${key}"`,
        });
      } else {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `custom-targets.yaml v1.0 不支持未知字段 "${key}"（仅允许 extends、home_root、description）`,
        });
      }
    }
  });
export type CustomTargetDefinition = z.infer<typeof CustomTargetDefinitionSchema>;

/** custom-targets.yaml v1.0 根结构 */
export const CustomTargetsRegistrySchema = z
  .object({
    version: z.literal(1).default(1),
    targets: z.record(z.string(), CustomTargetDefinitionSchema).default({}),
  })
  .strict();
export type CustomTargetsRegistry = z.infer<typeof CustomTargetsRegistrySchema>;

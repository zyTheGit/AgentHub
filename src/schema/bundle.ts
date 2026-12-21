import { z } from 'zod';

/** 命名配置库 ID（匹配 `^[a-z0-9][a-z0-9-_]*$`）。 */
export const HubIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, 'Hub ID 必须匹配 ^[a-z0-9][a-z0-9-_]*$');
export type HubId = z.infer<typeof HubIdSchema>;

/** 客户端权限声明集合（allow / ask / deny）。 */
export const SettingsPermissionsSchema = z.object({
  allow: z.array(z.string().min(1)).optional(),
  ask: z.array(z.string().min(1)).optional(),
  deny: z.array(z.string().min(1)).optional(),
});
export type SettingsPermissions = z.infer<typeof SettingsPermissionsSchema>;

/** 客户端 Settings 声明结构（permissions 与原生 hooks）。 */
export const BundleSettingsSchema = z.object({
  permissions: SettingsPermissionsSchema.optional(),
  hooks: z.record(z.string(), z.unknown()).optional(),
});
export type BundleSettings = z.infer<typeof BundleSettingsSchema>;

/**
 * 同构资产声明模型（BundleSpec）：
 * Repo-local（.agenthub/config.yaml）、Global config.yaml、
 * Profile（profiles/<id>.yaml）与 Project Override（projects/<name>.yaml）共享同一套资产声明字段。
 */
export const BundleSpecSchema = z.object({
  rules: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  agents: z.array(z.string().min(1)).optional(),
  mcp: z.array(z.string().min(1)).optional(),
  settings: BundleSettingsSchema.optional(),
  ignore: z.array(z.string().min(1)).optional(),
});
export type BundleSpec = z.infer<typeof BundleSpecSchema>;

/** Layer 0 全局底座配置（扁平中心库根目录 `<home>/config.yaml`）。 */
export const GlobalConfigSchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  description: z.string().default(''),
  extends: z.array(z.string().min(1)).optional(),
}).strict();
export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/** @deprecated 过渡期旧命名，请使用 GlobalConfigSchema（#10 完成系统层迁移后移除）。 */
export const SystemConfigSchema = GlobalConfigSchema;
export type SystemConfig = GlobalConfig;

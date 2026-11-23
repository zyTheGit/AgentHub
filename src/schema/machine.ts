import { z } from 'zod';

/** 支持投影的 AI 客户端标识（原生内置 + 声明式扩展）。 */
export const TargetIdSchema = z.string().min(1);
export type TargetId = z.infer<typeof TargetIdSchema>;

/** Hub 归属域标识。 */
export const HubKindSchema = z.enum(['personal', 'company', 'system']);
export type HubKind = z.infer<typeof HubKindSchema>;

/** Skills 分发模式：Windows Junction 联接或实体拷贝降级。 */
export const SkillLinkModeSchema = z.enum(['junction', 'copy']);
export type SkillLinkMode = z.infer<typeof SkillLinkModeSchema>;

/** 默认投影目标客户端列表。 */
export const DEFAULT_TARGETS: readonly TargetId[] = [
  'claude',
  'codex',
  'pi',
  'agy',
  'qoder',
  'trae',
];

export const TargetOptionsSchema = z.object({
  skill_link_mode: SkillLinkModeSchema.optional(),
});
export type TargetOptions = z.infer<typeof TargetOptionsSchema>;

/** 单个纳管项目的本机绑定配置。 */
export const ProjectBindingSchema = z.object({
  hub: HubKindSchema,
  path: z.string().default(''),
  profile: z.string().min(1),
  targets: z.array(TargetIdSchema).default([...DEFAULT_TARGETS]),
  git_exclude: z.boolean().default(false),
  skill_link_mode: SkillLinkModeSchema.optional(),
  target_overrides: z.record(TargetIdSchema, TargetOptionsSchema).optional(),
});
export type ProjectBinding = z.infer<typeof ProjectBindingSchema>;

/** 全局目标配置结构。 */
export const MachineTargetsSchema = z.object({
  global: z.array(TargetIdSchema).default([...DEFAULT_TARGETS]),
});
export type MachineTargets = z.infer<typeof MachineTargetsSchema>;

/** 本机配置（machine.local.yaml，不入 Git）。 */
export const MachineConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  home: z.string().min(1).optional(),
  hubs: z.object({
    system: z.string().min(1).optional(),
    personal: z.string().min(1),
    company: z.string().min(1).optional(),
  }),
  targets: z
    .union([MachineTargetsSchema, z.array(TargetIdSchema)])
    .default({ global: [...DEFAULT_TARGETS] }),
  skill_link_mode: SkillLinkModeSchema.default('junction'),
  projects: z.record(z.string(), ProjectBindingSchema).default({}),
});
export type MachineConfig = z.infer<typeof MachineConfigSchema>;

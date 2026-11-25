import { z } from 'zod';
import { HubIdSchema } from './bundle.js';

/** 支持投影的 AI 客户端标识（原生内置 + 声明式扩展）。 */
export const TargetIdSchema = z.string().min(1);
export type TargetId = z.infer<typeof TargetIdSchema>;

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
  hub: HubIdSchema,
  path: z.string().default(''),
  profile: z.string().min(1),
  targets: z.array(TargetIdSchema).default([...DEFAULT_TARGETS]),
  git_exclude: z.boolean().default(false),
  skill_link_mode: SkillLinkModeSchema.optional(),
  target_overrides: z.record(TargetIdSchema, TargetOptionsSchema).optional(),
});
export type ProjectBinding = z.infer<typeof ProjectBindingSchema>;

/** 本机私有运行态配置（.local/machine.yaml，严禁入 Git）。 */
export const MachineConfigSchema = z.object({
  version: z.literal(1).default(1),
  global_targets: z.array(TargetIdSchema).default([...DEFAULT_TARGETS]),
  skill_link_mode: SkillLinkModeSchema.default('junction'),
  external_hubs: z.record(HubIdSchema, z.string().min(1)).optional(),
  projects: z.record(z.string(), ProjectBindingSchema).default({}),
});
export type MachineConfig = z.infer<typeof MachineConfigSchema>;

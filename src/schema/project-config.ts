import { z } from 'zod';
import { BundleSpecSchema } from './bundle.js';
import {
  DEFAULT_TARGETS,
  SkillLinkModeSchema,
  TargetIdSchema,
  TargetOptionsSchema,
} from './machine.js';

/** Layer 1 项目内自包含配置（.agenthub/config.yaml），与 Global Home 共享 BundleSpec。 */
export const RepoConfigSchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  name: z.string().min(1).optional(),
  targets: z
    .array(TargetIdSchema)
    .min(1)
    .default([...DEFAULT_TARGETS]),
  skill_link_mode: SkillLinkModeSchema.optional(),
  target_overrides: z.record(TargetIdSchema, TargetOptionsSchema).optional(),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

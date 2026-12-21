import { z } from 'zod';
import { BundleSpecSchema } from './bundle.js';
import { TargetIdSchema } from './machine.js';

/**
 * 扁平中心库单项目覆盖（`<home>/projects/<name>.yaml`）。
 * 严格拒绝旧版多 Hub 字段（如 `hub`）与未知字段。
 */
export const ProjectOverrideSchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  name: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  extends: z.array(z.string().min(1)).optional(),
  targets: z.array(TargetIdSchema).optional(),
  git_exclude: z.boolean().optional(),
  inline_rules: z.string().optional(),
}).strict();
export type ProjectOverrideConfig = z.infer<typeof ProjectOverrideSchema>;

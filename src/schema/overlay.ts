import { z } from 'zod';
import { BundleSpecSchema, HubIdSchema } from './bundle.js';
import { TargetIdSchema } from './machine.js';

/** Layer 3 单项目薄覆盖配置（overlays/<project>/overlay.yaml）。 */
export const OverlaySchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  name: z.string().min(1).optional(),
  hub: HubIdSchema.optional(),
  profile: z.string().min(1),
  extends: z.array(z.string().min(1)).optional(),
  targets: z.array(TargetIdSchema).optional(),
  git_exclude: z.boolean().optional(),
});

export type OverlayConfig = z.infer<typeof OverlaySchema>;

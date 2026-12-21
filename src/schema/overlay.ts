import { z } from 'zod';
import { BundleSpecSchema, HubIdSchema } from './bundle.js';
import { TargetIdSchema } from './machine.js';

/**
 * @deprecated 旧版 Layer 3 多 Hub 覆盖配置（overlays/<project>/overlay.yaml），
 * 扁平中心库由 projects/<name>.yaml（ProjectOverrideSchema）取代（#12/#13 移除）。
 */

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

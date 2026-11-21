import { z } from 'zod';
import { HubKindSchema, TargetIdSchema } from './machine.js';

/** Layer 2 单项目薄覆盖配置（overlays/<project>/overlay.yaml）。 */
export const OverlaySchema = z.object({
  name: z.string().min(1),
  hub: HubKindSchema,
  profile: z.string().min(1),
  targets: z.array(TargetIdSchema).optional(),
  extra_skills: z.array(z.string().min(1)).optional(),
  extra_mcp: z.array(z.string().min(1)).optional(),
  git_exclude: z.boolean().optional(),
});

export type OverlayConfig = z.infer<typeof OverlaySchema>;

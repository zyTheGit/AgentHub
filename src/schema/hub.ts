import { z } from 'zod';
import { HubIdSchema } from './bundle.js';

/**
 * @deprecated 旧版多 Hub 元信息清单（hub.yaml），仅过渡期兼容旧命令（#12/#13 移除）。
 */

export const HubManifestSchema = z.object({
  version: z.literal(1).default(1),
  id: HubIdSchema,
  description: z.string().default(''),
  isolated: z.boolean().default(false),
  forbidden_terms: z.array(z.string().min(1)).optional(),
});

export type HubManifest = z.infer<typeof HubManifestSchema>;

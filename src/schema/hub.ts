import { z } from 'zod';
import { HubIdSchema } from './bundle.js';

/** 命名配置库元信息清单（hub.yaml）。 */
export const HubManifestSchema = z.object({
  version: z.literal(1).default(1),
  id: HubIdSchema,
  description: z.string().default(''),
  isolated: z.boolean().default(false),
  forbidden_terms: z.array(z.string().min(1)).optional(),
});

export type HubManifest = z.infer<typeof HubManifestSchema>;

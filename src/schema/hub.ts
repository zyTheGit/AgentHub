import { z } from 'zod';

/** Hub 可见性级别：个人私有或公司内部隔离。 */
export const HubVisibilitySchema = z.enum(['private', 'internal-only']);
export type HubVisibility = z.infer<typeof HubVisibilitySchema>;

/** Hub 元信息清单（hub.yaml）。 */
export const HubManifestSchema = z.object({
  id: z.string().min(1),
  visibility: HubVisibilitySchema,
  description: z.string().default(''),
  forbidden_terms: z.array(z.string().min(1)).optional(),
});

export type HubManifest = z.infer<typeof HubManifestSchema>;

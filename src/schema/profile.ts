import { z } from 'zod';
import { BundleSpecSchema } from './bundle.js';

/** Layer 2 技术栈/领域 Profile 清单（profile.yaml）。 */
export const ProfileSchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  id: z.string().min(1),
  description: z.string().default(''),
  extends: z.array(z.string().min(1)).optional(),
});

export type ProfileConfig = z.infer<typeof ProfileSchema>;

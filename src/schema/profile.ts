import { z } from 'zod';

/** Layer 1 技术栈/领域 Profile 清单（profile.yaml）。 */
export const ProfileSchema = z.object({
  id: z.string().min(1),
  description: z.string().default(''),
  extends: z.array(z.string().min(1)).optional(),
  rules: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  agents: z.array(z.string().min(1)).optional(),
  mcp: z.array(z.string().min(1)).optional(),
});

export type ProfileConfig = z.infer<typeof ProfileSchema>;

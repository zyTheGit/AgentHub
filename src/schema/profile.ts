import { z } from 'zod';

/** Profile 自动探测匹配规则（由各 Hub 的 profile.yaml 声明，避免在工具源码中硬编码公司特征）。 */
export const ProfileDetectSchema = z.object({
  package_names: z.array(z.string().min(1)).optional(),
  dependencies: z.array(z.string().min(1)).optional(),
  files: z.array(z.string().min(1)).optional(),
  file_contains: z
    .array(
      z.object({
        file: z.string().min(1),
        contains: z.string().min(1),
      }),
    )
    .optional(),
});

export type ProfileDetectConfig = z.infer<typeof ProfileDetectSchema>;

/** Layer 1 技术栈/领域 Profile 清单（profile.yaml）。 */
export const ProfileSchema = z.object({
  id: z.string().min(1),
  description: z.string().default(''),
  extends: z.array(z.string().min(1)).optional(),
  rules: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  agents: z.array(z.string().min(1)).optional(),
  mcp: z.array(z.string().min(1)).optional(),
  detect: ProfileDetectSchema.optional(),
  recommended_extra_skills: z.array(z.string().min(1)).optional(),
});

export type ProfileConfig = z.infer<typeof ProfileSchema>;

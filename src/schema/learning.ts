import { z } from 'zod';
import { HubKindSchema } from './machine.js';

/** 经验卡片审核状态。 */
export const LearningCardStatusSchema = z.enum(['pending', 'promoted', 'discarded']);
export type LearningCardStatus = z.infer<typeof LearningCardStatusSchema>;

/** 自动学习子系统产出的结构化经验卡。 */
export const LearningCardSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  trigger: z.string().min(1),
  rule: z.string().min(1),
  evidence: z.string().default(''),
  source_tool: z.string().min(1),
  source_cwd: z.string().optional(),
  suggested_hub: HubKindSchema,
  suggested_profile: z.string().optional(),
  tags: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1),
  status: LearningCardStatusSchema.default('pending'),
  valid_from: z.string().min(1),
  valid_until: z.string().optional(),
  created_at: z.string().min(1),
});

export type LearningCard = z.infer<typeof LearningCardSchema>;

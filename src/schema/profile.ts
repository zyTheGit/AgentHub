import { z } from 'zod';
import { BundleSpecSchema } from './bundle.js';

/**
 * 扁平中心库单文件技术栈模板（`<home>/profiles/<id>.yaml`）。
 * 严格拒绝未知字段与非法类型。
 */
export const ProfileSchema = BundleSpecSchema.extend({
  version: z.literal(1).default(1),
  id: z.string().min(1),
  description: z.string().default(''),
  extends: z.array(z.string().min(1)).optional(),
}).strict();

export type ProfileConfig = z.infer<typeof ProfileSchema>;

import type { TargetId } from '../../schema/index.js';

export type ProjectedWriteStrategy = 'managed-block' | 'overwrite';

/** 单个待投影文件的计划描述。 */
export interface ProjectedFile {
  readonly filePath: string;
  readonly relativePath?: string;
  readonly strategy: ProjectedWriteStrategy;
  readonly content: string;
  readonly target?: TargetId | 'shared';
}

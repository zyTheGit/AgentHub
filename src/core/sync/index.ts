export { type CleanReport, cleanProjectProjections } from './cleaner.js';
export {
  type SyncOptions,
  type SyncReport,
  syncAllProjects,
  syncGlobal,
  syncProject,
} from './engine.js';
export {
  removeGitExclude,
  type UpsertGitExcludeOptions,
  type UpsertGitExcludeResult,
  upsertGitExclude,
} from './exclude.js';
export {
  type ProjectMcpOptions,
  projectMcpConfigs,
} from './mcp-matrix.js';
export { buildProjectFiles } from './projectors.js';
export {
  linkSkills,
  SKILL_MANIFEST_FILE,
  type SkillLinkOptions,
  type SkillLinkResult,
} from './skill-linker.js';
export type { ProjectedFile, ProjectedWriteStrategy } from './types.js';

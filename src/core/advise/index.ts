export { runAdvise } from './analyzer.js';
export {
  DEFAULT_DUPLICATE_THRESHOLD,
  detectDuplicateSections,
  extractMarkdownSections,
  stripManagedBlockPreservingLines,
} from './content-dedup.js';
export {
  buildSuggestedBindingYaml,
  buildSuggestedOverlayYaml,
  collectHandwrittenProjectDocs,
  findIrrelevantAlwaysOnRules,
  listAvailableProfiles,
  listUnregisteredOverlays,
} from './helpers.js';
export type {
  AdviseFinding,
  AdviseFindingCode,
  AdviseOptions,
  AdviseReport,
  AdviseSeverity,
  DuplicateSectionHit,
  ProjectAdvice,
  ProjectBudgetPreview,
  RecommendedProjectConfig,
  RuleBucket,
  TextSection,
  UnregisteredOverlayAdvice,
} from './types.js';

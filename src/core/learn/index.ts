/**
 * 自动学习闭环子系统统一导出入口。
 */

export {
  type DistillOptions,
  type DistillProvider,
  type DistillReport,
  distillHarvested,
} from './distill.js';
export {
  type HarvestedEvent,
  type HarvestOptions,
  type HarvestReport,
  type HarvestSourceId,
  harvestSessions,
  type SourceHarvestSummary,
} from './harvest.js';
export {
  DEFAULT_REDACT_RULES,
  type RedactResult,
  type RedactRule,
  redactText,
} from './redact.js';
export {
  type AddLearningCardInput,
  addLearningCard,
  discardCard,
  type ForgeSkillOptions,
  type ForgeSkillResult,
  forgeSkill,
  listPendingCards,
  type PromoteCardOptions,
  type PromoteCardResult,
  promoteCard,
  type RemoveLearningCardResult,
  removeLearningCard,
} from './review.js';
export {
  AUTO_SCORE_CEILING,
  AUTO_SCORE_FLOOR,
  applyTimeDecay,
  DECAY_FLOOR_RATIO,
  DECAY_GRACE_DAYS,
  DECAY_HALF_LIFE_DAYS,
  type DuplicateCandidate,
  type DuplicateMatch,
  findDuplicate,
  type ScoreCardInput,
  type ScoreSignalId,
  SIMILARITY_DUPLICATE,
  SIMILARITY_SIMILAR,
  STALE_AFTER_DAYS,
  scoreCard,
  type TimeDecayResult,
  trigramJaccard,
} from './scoring.js';

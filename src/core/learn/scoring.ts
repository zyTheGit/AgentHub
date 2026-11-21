/**
 * 经验卡片启发式打分、时间衰减与 CJK 字符 3-gram 判重（融合 AgentForge scoring & similarity）。
 * 纯函数实现，无时钟副作用与文件系统 IO。
 */

export type ScoreSignalId =
  | 'length'
  | 'actionable'
  | 'reference'
  | 'directive'
  | 'metadata'
  | 'specificity';

export interface ScoreCardInput {
  readonly trigger: string;
  readonly rule: string;
  readonly evidence: string;
  readonly tags: readonly string[];
}

export interface TimeDecayResult {
  readonly score: number;
  readonly stale: boolean;
}

export interface DuplicateCandidate {
  readonly id: string;
  readonly text: string;
}

export interface DuplicateMatch {
  readonly id: string;
  readonly score: number;
}

export const AUTO_SCORE_FLOOR = 0.2;
export const AUTO_SCORE_CEILING = 0.9;

export const DECAY_GRACE_DAYS = 30;
export const DECAY_HALF_LIFE_DAYS = 90;
export const DECAY_FLOOR_RATIO = 0.25;
export const STALE_AFTER_DAYS = 180;

export const SIMILARITY_DUPLICATE = 0.92;
export const SIMILARITY_SIMILAR = 0.65;

const CONFIDENCE_WEIGHTS: Readonly<Record<ScoreSignalId, number>> = {
  length: 0.2,
  actionable: 0.25,
  reference: 0.15,
  directive: 0.1,
  metadata: 0.2,
  specificity: 0.1,
};

const MS_PER_DAY = 86_400_000;
const SIGNAL_SCAN_LIMIT = 4000;
const LENGTH_MIN = 12;
const LENGTH_GOOD_LO = 40;
const LENGTH_GOOD_HI = 600;
const LENGTH_MAX = 2400;
const LENGTH_LONG_FLOOR = 0.3;
const NGRAM_SIZE = 3;

const CODE_FENCE = /```/;
const INLINE_CODE = /`[^`\n]+`/;
const COMMAND_WORD =
  /(?:^|[\s(（"'`])(?:ahub|npm|pnpm|yarn|npx|node|tsc|git|uv|pip|python|cargo|docker|kubectl|bash|pwsh|powershell|curl|vitest|jest|eslint|biome)\b/i;
const FILE_EXTENSION =
  /[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|md|toml|py|rs|go|sh|ps1|lock|cfg|ini|xml|env|sql)\b/i;
const PATH_LIKE = /[\w.@-]+[\\/][\w.@*-]+/;
const DIRECTIVE =
  /必须|禁止|不得|不要|一律|务必|应当|绝不|改用|统一使用|优先|(?:^|\W)(?:must|never|always|should|prefer|avoid|don't|do not|instead of)(?:\W|$)/i;

function clamp01(value: number): number {
  if (Number.isNaN(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function roundConfidence(value: number): number {
  return Math.round(clamp01(value) * 100) / 100;
}

function scanWindow(text: string): string {
  return text.length <= SIGNAL_SCAN_LIMIT ? text : text.slice(0, SIGNAL_SCAN_LIMIT);
}

function scoreLength(rule: string): number {
  const length = rule.trim().length;
  if (length < LENGTH_MIN) {
    return 0;
  }
  if (length < LENGTH_GOOD_LO) {
    return clamp01((length - LENGTH_MIN) / (LENGTH_GOOD_LO - LENGTH_MIN));
  }
  if (length <= LENGTH_GOOD_HI) {
    return 1;
  }
  const overflow = clamp01(1 - (length - LENGTH_GOOD_HI) / (LENGTH_MAX - LENGTH_GOOD_HI));
  return LENGTH_LONG_FLOOR + (1 - LENGTH_LONG_FLOOR) * overflow;
}

function scoreActionable(combined: string): number {
  const window = scanWindow(combined);
  const hits = [CODE_FENCE, INLINE_CODE, COMMAND_WORD].filter((re) => re.test(window)).length;
  return hits / 3;
}

function scoreReference(combined: string): number {
  const window = scanWindow(combined);
  const hits = [FILE_EXTENSION, PATH_LIKE].filter((re) => re.test(window)).length;
  return hits / 2;
}

function scoreDirective(rule: string): number {
  return DIRECTIVE.test(scanWindow(rule)) ? 1 : 0;
}

function scoreMetadata(input: ScoreCardInput): number {
  const hits = [
    input.trigger.trim() !== '',
    input.evidence.trim() !== '',
    input.tags.length > 0,
  ].filter(Boolean).length;
  return hits / 3;
}

function scoreSpecificity(input: ScoreCardInput): number {
  const hasRichTags = input.tags.length >= 2;
  const hasDetailedContext = input.trigger.trim().length >= 6 && input.evidence.trim().length >= 10;
  if (hasRichTags || hasDetailedContext) {
    return 1;
  }
  return input.tags.length > 0 || input.evidence.trim() !== '' ? 0.5 : 0;
}

/**
 * 6 信号纯函数打分，返回值严格落在 [0.2, 0.9] 且保留两位小数。
 */
export function scoreCard(input: ScoreCardInput): number {
  const combined = `${input.rule}\n${input.evidence}`;
  const raw: Readonly<Record<ScoreSignalId, number>> = {
    length: scoreLength(input.rule),
    actionable: scoreActionable(combined),
    reference: scoreReference(combined),
    directive: scoreDirective(input.rule),
    metadata: scoreMetadata(input),
    specificity: scoreSpecificity(input),
  };

  let weighted = 0;
  for (const id of Object.keys(CONFIDENCE_WEIGHTS) as ScoreSignalId[]) {
    weighted += CONFIDENCE_WEIGHTS[id] * clamp01(raw[id]);
  }

  return roundConfidence(
    AUTO_SCORE_FLOOR + clamp01(weighted) * (AUTO_SCORE_CEILING - AUTO_SCORE_FLOOR),
  );
}

/**
 * 读时时间衰减：30 天宽限期、90 天半衰期、180 天标记 stale。
 */
export function applyTimeDecay(
  confidence: number,
  createdAt: string,
  now: Date = new Date(),
): TimeDecayResult {
  const base = clamp01(confidence);
  const then = Date.parse(createdAt);
  const ageDays = Number.isNaN(then) ? 0 : Math.max(0, (now.getTime() - then) / MS_PER_DAY);

  if (ageDays <= DECAY_GRACE_DAYS) {
    return { score: roundConfidence(base), stale: false };
  }

  const halfLives = (ageDays - DECAY_GRACE_DAYS) / DECAY_HALF_LIFE_DAYS;
  const retained = DECAY_FLOOR_RATIO + (1 - DECAY_FLOOR_RATIO) * 0.5 ** halfLives;

  return {
    score: roundConfidence(base * retained),
    stale: ageDays >= STALE_AFTER_DAYS,
  };
}

function normalizeForSimilarity(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function trigramSet(text: string): Set<string> {
  const normalized = normalizeForSimilarity(text);
  if (normalized === '') {
    return new Set();
  }
  const chars = [...normalized];
  if (chars.length < NGRAM_SIZE) {
    return new Set([normalized]);
  }
  const grams = new Set<string>();
  for (let i = 0; i + NGRAM_SIZE <= chars.length; i += 1) {
    grams.add(chars.slice(i, i + NGRAM_SIZE).join(''));
  }
  return grams;
}

/**
 * 计算两段文本（支持中英文与 CJK 混排）的字符 3-gram Jaccard 相似度 [0, 1]。
 */
export function trigramJaccard(a: string, b: string): number {
  const left = trigramSet(a);
  const right = trigramSet(b);
  if (left.size === 0 || right.size === 0) {
    return left.size === right.size ? 1 : 0;
  }

  let intersection = 0;
  for (const gram of left) {
    if (right.has(gram)) {
      intersection += 1;
    }
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

/**
 * 在既有条目中查找相似度达到阈值的最高分重复项（无命中返回 null）。
 */
export function findDuplicate(
  candidate: string,
  existing: readonly DuplicateCandidate[],
  threshold: number = SIMILARITY_SIMILAR,
): DuplicateMatch | null {
  let best: DuplicateMatch | null = null;
  for (const item of existing) {
    const score = trigramJaccard(candidate, item.text);
    if (score < threshold) {
      continue;
    }
    if (best === null || score > best.score) {
      best = { id: item.id, score };
    }
  }
  return best;
}

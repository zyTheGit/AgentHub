/**
 * 经验提纯器：将 .local/state/harvested/ 中的脱敏会话片段提纯为结构化 LearningCard。
 * 支持外委本机 CLI（claude / codex / pi / agy）或纯本地 heuristic 模式。
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  ensureDir,
  pathIdentityKey,
  readTextIfExists,
  writeTextAtomic,
} from '../../infra/fsutil.js';
import { runProcess } from '../../infra/shell.js';
import {
  type HubKind,
  type LearningCard,
  LearningCardSchema,
  type MachineConfig,
  MachineConfigSchema,
} from '../../schema/index.js';
import { getHubPaths } from '../sot/home.js';
import type { HarvestedEvent } from './harvest.js';
import { redactText } from './redact.js';
import { type DuplicateCandidate, findDuplicate, scoreCard } from './scoring.js';

export type DistillProvider = 'claude' | 'codex' | 'pi' | 'agy' | 'heuristic';

export interface DistillOptions {
  readonly provider?: DistillProvider;
  readonly dryRun?: boolean;
  readonly now?: Date;
}

export interface DistillReport {
  readonly processedFiles: number;
  readonly cardsCreated: number;
  readonly duplicatesSkipped: number;
  readonly invalidSkipped: number;
  readonly providerUsed: DistillProvider;
  readonly createdCards: readonly LearningCard[];
  readonly dryRun: boolean;
}

interface RawCandidate {
  readonly title: string;
  readonly trigger: string;
  readonly rule: string;
  readonly evidence: string;
  readonly tags: readonly string[];
  readonly sourceTool: string;
  readonly sourceCwd?: string;
}

const DIRECTIVE_LINE_RE =
  /必须|禁止|不得|不要|一律|务必|应当|绝不|改用|统一使用|优先|\b(?:must|never|always|should|prefer|avoid|don't|do not|instead of)\b/i;

const TAG_KEYWORDS: readonly { tag: string; re: RegExp }[] = [
  { tag: 'typescript', re: /\b(?:typescript|ts|tsc|tsconfig)\b/i },
  { tag: 'git', re: /\bgit\b/i },
  { tag: 'testing', re: /\b(?:vitest|jest|test|spec)\b/i },
  { tag: 'pnpm', re: /\bpnpm\b/i },
  { tag: 'security', re: /\b(?:secret|token|key|redact|auth|security)\b|脱敏|密钥|隔离/i },
  { tag: 'windows', re: /\b(?:windows|win32|powershell|pwsh|junction)\b/i },
];

function isSubOrEqualPath(childPath: string, parentPath: string): boolean {
  const child = pathIdentityKey(childPath);
  const parent = pathIdentityKey(parentPath);
  return child === parent || child.startsWith(`${parent}/`);
}

async function loadOptionalMachineConfig(machineConfigPath: string): Promise<MachineConfig | null> {
  const raw = await readTextIfExists(machineConfigPath);
  if (!raw) {
    return null;
  }
  try {
    const parsed = MachineConfigSchema.safeParse(parseYaml(raw) ?? {});
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function inferHubAndProfile(
  cwd: string | undefined,
  machine: MachineConfig | null,
): { hub: HubKind; profile?: string } {
  if (cwd && machine) {
    for (const binding of Object.values(machine.projects)) {
      if (binding.path && isSubOrEqualPath(cwd, binding.path)) {
        return { hub: binding.hub, profile: binding.profile };
      }
    }
  }
  return { hub: 'personal' };
}

function extractTags(text: string, project: string): string[] {
  const tags = new Set<string>();
  for (const item of TAG_KEYWORDS) {
    if (item.re.test(text)) {
      tags.add(item.tag);
    }
  }
  if (project.trim() !== '') {
    tags.add(project.trim().toLowerCase());
  }
  return [...tags].slice(0, 5);
}

function extractHeuristicCandidates(events: readonly HarvestedEvent[]): RawCandidate[] {
  const candidates: RawCandidate[] = [];
  for (const ev of events) {
    const lines = ev.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 16 && DIRECTIVE_LINE_RE.test(l));

    for (const line of lines.slice(0, 3)) {
      const cleanRule = line.replace(/^[-*]\s+/, '').slice(0, 280);
      const title = cleanRule.slice(0, 60);
      const trigger = ev.project ? `在 ${ev.project} 开发或排障时` : '遇到同类工程规范场景时';
      const evidence = `${ev.source}:${path.basename(ev.file)}#${ev.line}`;
      candidates.push({
        title,
        trigger,
        rule: cleanRule,
        evidence,
        tags: extractTags(cleanRule, ev.project),
        sourceTool: ev.source,
        sourceCwd: ev.cwd,
      });
    }
  }
  return candidates;
}

function buildCliPrompt(events: readonly HarvestedEvent[]): string {
  const sample = events
    .slice(0, 12)
    .map((e, i) => `[${i + 1}] (${e.source}/${e.project}) ${e.text.slice(0, 400)}`)
    .join('\n---\n');
  return [
    '从以下脱敏后的工程会话片段中提纯出可复用的经验规则，仅输出 JSON 数组，每项包含 title, trigger, rule, evidence, tags 字段：',
    sample,
  ].join('\n');
}

async function tryCliDistill(
  provider: Exclude<DistillProvider, 'heuristic'>,
  events: readonly HarvestedEvent[],
): Promise<RawCandidate[] | null> {
  if (events.length === 0) {
    return [];
  }
  const prompt = buildCliPrompt(events);
  const argsMap: Record<Exclude<DistillProvider, 'heuristic'>, readonly string[]> = {
    claude: ['-p', prompt],
    codex: ['exec', prompt],
    pi: ['-p', prompt],
    agy: ['-p', prompt],
  };

  const result = await runProcess(provider, argsMap[provider], { timeoutMs: 30_000 });
  if (result.code !== 0 || result.stdout.trim() === '') {
    return null;
  }

  const jsonMatch = /\[[\s\S]*\]/.exec(result.stdout);
  if (!jsonMatch) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const base = events[0];
    const out: RawCandidate[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      const trigger = typeof rec.trigger === 'string' ? rec.trigger.trim() : '';
      const rule = typeof rec.rule === 'string' ? rec.rule.trim() : '';
      const evidence = typeof rec.evidence === 'string' ? rec.evidence.trim() : '';
      const tags = Array.isArray(rec.tags)
        ? rec.tags.filter((t): t is string => typeof t === 'string')
        : [];
      if (title && trigger && rule) {
        out.push({
          title,
          trigger,
          rule,
          evidence,
          tags,
          sourceTool: base?.source ?? provider,
          sourceCwd: base?.cwd,
        });
      }
    }
    return out;
  } catch {
    return null;
  }
}

async function loadExistingPending(pendingDir: string): Promise<DuplicateCandidate[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(pendingDir);
  } catch {
    return [];
  }

  const list: DuplicateCandidate[] = [];
  for (const name of entries) {
    if (!name.endsWith('.yaml') && !name.endsWith('.yml')) {
      continue;
    }
    const raw = await readTextIfExists(path.join(pendingDir, name));
    if (!raw) {
      continue;
    }
    try {
      const parsed = LearningCardSchema.safeParse(parseYaml(raw));
      if (parsed.success && parsed.data.status !== 'discarded') {
        list.push({ id: parsed.data.id, text: `${parsed.data.trigger} ${parsed.data.rule}` });
      }
    } catch {
      // 忽略损坏卡片
    }
  }
  return list;
}

async function loadProcessedFiles(stateFile: string): Promise<Set<string>> {
  const raw = await readTextIfExists(stateFile);
  if (!raw) {
    return new Set();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch {
    // ignore
  }
  return new Set();
}

function generateCardId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14);
  return `learn-${stamp}-${randomBytes(3).toString('hex')}`;
}

/**
 * 提纯 .local/state/harvested/ 中的收割片段，校验 + 判重 + 打分后写入 .local/pending/<id>.yaml。
 */
export async function distillHarvested(
  homeDir: string,
  opts: DistillOptions = {},
): Promise<DistillReport> {
  const paths = getHubPaths(homeDir);
  const now = opts.now ?? new Date();
  const dryRun = Boolean(opts.dryRun);
  const requestedProvider: DistillProvider = opts.provider ?? 'heuristic';

  const harvestedDir = path.join(paths.stateDir, 'harvested');
  const distilledStateFile = path.join(paths.stateDir, 'distilled-files.json');
  const processedSet = await loadProcessedFiles(distilledStateFile);
  const machine = await loadOptionalMachineConfig(paths.machineConfigPath);
  const existing = await loadExistingPending(paths.pendingDir);

  let fileNames: string[] = [];
  try {
    fileNames = (await fs.readdir(harvestedDir)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    fileNames = [];
  }

  let processedFiles = 0;
  let cardsCreated = 0;
  let duplicatesSkipped = 0;
  let invalidSkipped = 0;
  let providerUsed: DistillProvider = requestedProvider;
  const createdCards: LearningCard[] = [];

  for (const fileName of fileNames) {
    if (processedSet.has(fileName)) {
      continue;
    }
    const raw = await readTextIfExists(path.join(harvestedDir, fileName));
    if (!raw) {
      continue;
    }

    let events: HarvestedEvent[] = [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        events = parsed as HarvestedEvent[];
      }
    } catch {
      continue;
    }

    processedFiles += 1;
    let candidates: RawCandidate[] | null = null;
    if (requestedProvider !== 'heuristic') {
      candidates = await tryCliDistill(requestedProvider, events);
      if (candidates === null) {
        providerUsed = 'heuristic';
      }
    }
    if (candidates === null) {
      candidates = extractHeuristicCandidates(events);
    }

    for (const cand of candidates) {
      const title = redactText(cand.title).text;
      const trigger = redactText(cand.trigger).text;
      const rule = redactText(cand.rule).text;
      const evidence = redactText(cand.evidence).text;
      const candidateText = `${trigger} ${rule}`;

      if (findDuplicate(candidateText, existing) !== null) {
        duplicatesSkipped += 1;
        continue;
      }

      const hubInfo = inferHubAndProfile(cand.sourceCwd, machine);
      const confidence = scoreCard({ trigger, rule, evidence, tags: cand.tags });
      const isoNow = now.toISOString();
      const cardData = {
        id: generateCardId(now),
        title,
        trigger,
        rule,
        evidence,
        source_tool: cand.sourceTool,
        source_cwd: cand.sourceCwd,
        suggested_hub: hubInfo.hub,
        suggested_profile: hubInfo.profile,
        tags: [...cand.tags],
        confidence,
        status: 'pending' as const,
        valid_from: isoNow,
        created_at: isoNow,
      };

      const validated = LearningCardSchema.safeParse(cardData);
      if (!validated.success) {
        invalidSkipped += 1;
        continue;
      }

      existing.push({ id: validated.data.id, text: candidateText });
      createdCards.push(validated.data);
      cardsCreated += 1;

      if (!dryRun) {
        await ensureDir(paths.pendingDir);
        const cardPath = path.join(paths.pendingDir, `${validated.data.id}.yaml`);
        await writeTextAtomic(cardPath, stringifyYaml(validated.data));
      }
    }

    if (!dryRun) {
      processedSet.add(fileName);
    }
  }

  if (!dryRun && processedFiles > 0) {
    await ensureDir(paths.stateDir);
    await writeTextAtomic(distilledStateFile, `${JSON.stringify([...processedSet], null, 2)}\n`);
  }

  return {
    processedFiles,
    cardsCreated,
    duplicatesSkipped,
    invalidSkipped,
    providerUsed,
    createdCards,
    dryRun,
  };
}

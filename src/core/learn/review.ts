/**
 * 经验卡片人工录入、待审列表、安全晋升（含跨库拦截）与 Skill 锻造。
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
import {
  type HubKind,
  type LearningCard,
  LearningCardSchema,
  type MachineConfig,
  MachineConfigSchema,
} from '../../schema/index.js';
import { AgentHubError } from '../errors.js';
import { getHubPaths } from '../sot/home.js';
import { redactText } from './redact.js';
import { scoreCard } from './scoring.js';

export interface AddLearningCardInput {
  readonly title: string;
  readonly trigger: string;
  readonly rule: string;
  readonly evidence?: string;
  readonly scope?: HubKind;
  readonly profile?: string;
  readonly tags?: readonly string[];
  readonly sourceTool?: string;
  readonly sourceCwd?: string;
}

export interface PromoteCardOptions {
  readonly hub: HubKind;
  readonly profile?: string;
  readonly allowCrossHub?: boolean;
}

export interface PromoteCardResult {
  readonly targetFile: string;
  readonly card: LearningCard;
}

export interface ForgeSkillOptions {
  readonly topic: string;
  readonly hub: HubKind;
  readonly minCards?: number;
}

export interface ForgeSkillResult {
  readonly skillPath: string;
  readonly cardCount: number;
}

export interface RemoveLearningCardResult {
  readonly id: string;
  readonly title: string;
  readonly filePath: string;
}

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

async function loadCardById(
  pendingDir: string,
  cardId: string,
): Promise<{ filePath: string; card: LearningCard }> {
  const filePath = path.join(pendingDir, `${cardId}.yaml`);
  const raw = await readTextIfExists(filePath);
  if (raw === undefined) {
    throw new AgentHubError('CARD_NOT_FOUND', `未找到经验卡片: ${cardId}`, 1);
  }
  const parsed = LearningCardSchema.safeParse(parseYaml(raw));
  if (!parsed.success) {
    throw new AgentHubError('CONFIG_VALIDATION_ERROR', `经验卡片格式无效: ${cardId}`, 2);
  }
  return { filePath, card: parsed.data };
}

async function loadAllCards(pendingDir: string): Promise<LearningCard[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(pendingDir);
  } catch {
    return [];
  }

  const cards: LearningCard[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.yaml') && !name.endsWith('.yml')) {
      continue;
    }
    const raw = await readTextIfExists(path.join(pendingDir, name));
    if (!raw) {
      continue;
    }
    try {
      const parsed = LearningCardSchema.safeParse(parseYaml(raw));
      if (parsed.success) {
        cards.push(parsed.data);
      }
    } catch {
      // 跳过损坏文件
    }
  }
  return cards;
}

function generateCardId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 14);
  return `learn-${stamp}-${randomBytes(3).toString('hex')}`;
}

function slugifyTopic(topic: string): string {
  const slug = topic
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'learned-skill';
}

/**
 * 手动新增一张待审经验卡片并写入 .local/pending/<id>.yaml。
 */
export async function addLearningCard(
  homeDir: string,
  input: AddLearningCardInput,
): Promise<LearningCard> {
  const paths = getHubPaths(homeDir);
  const now = new Date();
  const isoNow = now.toISOString();

  const title = redactText(input.title.trim()).text;
  const trigger = redactText(input.trigger.trim()).text;
  const rule = redactText(input.rule.trim()).text;
  const evidence = redactText((input.evidence ?? '').trim()).text;
  const tags = (input.tags ?? []).map((t) => t.trim()).filter((t) => t !== '');

  const confidence = scoreCard({ trigger, rule, evidence, tags });
  const card = LearningCardSchema.parse({
    id: generateCardId(now),
    title,
    trigger,
    rule,
    evidence,
    source_tool: input.sourceTool?.trim() || 'manual',
    source_cwd: input.sourceCwd?.trim() || undefined,
    suggested_hub: input.scope ?? 'personal',
    suggested_profile: input.profile?.trim() || undefined,
    tags,
    confidence,
    status: 'pending',
    valid_from: isoNow,
    created_at: isoNow,
  });

  await ensureDir(paths.pendingDir);
  await writeTextAtomic(path.join(paths.pendingDir, `${card.id}.yaml`), stringifyYaml(card));
  return card;
}

/**
 * 列出所有待审（status === 'pending'）的经验卡片。
 */
export async function listPendingCards(homeDir: string): Promise<LearningCard[]> {
  const paths = getHubPaths(homeDir);
  const all = await loadAllCards(paths.pendingDir);
  return all.filter((c) => c.status === 'pending');
}

/**
 * 晋升经验卡片至目标 Hub 规则文件，强制执行公司项目 -> personal 跨库安全拦截。
 */
export async function promoteCard(
  homeDir: string,
  cardId: string,
  opts: PromoteCardOptions,
): Promise<PromoteCardResult> {
  const paths = getHubPaths(homeDir);
  const { filePath, card } = await loadCardById(paths.pendingDir, cardId);

  if (card.source_cwd && opts.hub === 'personal' && opts.allowCrossHub !== true) {
    const machine = await loadOptionalMachineConfig(paths.machineConfigPath);
    if (machine) {
      const matchedCompany = Object.entries(machine.projects).find(
        ([, binding]) =>
          binding.hub === 'company' &&
          binding.path &&
          isSubOrEqualPath(card.source_cwd as string, binding.path),
      );
      if (matchedCompany) {
        throw new AgentHubError(
          'CROSS_HUB_BLOCKED',
          `安全拦截：卡片 ${cardId} 源自公司项目 "${matchedCompany[0]}" (${card.source_cwd})，禁止直接晋升至 personal Hub`,
          1,
          { hint: '如确认不含公司敏感信息，请传入 allowCrossHub: true 进行二次确认' },
        );
      }
    }
  }

  const hubDir = opts.hub === 'personal' ? paths.personalDir : paths.companyDir;
  const profile = opts.profile?.trim();
  const targetFile =
    !profile || profile === 'global'
      ? path.join(hubDir, 'global', 'rules', 'learned-rules.md')
      : path.join(hubDir, 'profiles', profile, 'rules', 'learned-rules.md');

  const existingMd = await readTextIfExists(targetFile);
  const header = existingMd ? existingMd.trimEnd() : '# Learned Rules\n';
  const entryLines = [
    '',
    `## ${card.title} (${card.id})`,
    `- **Trigger**: ${card.trigger}`,
    `- **Rule**: ${card.rule}`,
    ...(card.evidence ? [`- **Evidence**: ${card.evidence}`] : []),
    '',
  ];
  await writeTextAtomic(targetFile, `${header}\n${entryLines.join('\n')}`);

  const updatedCard: LearningCard = { ...card, status: 'promoted' };
  await writeTextAtomic(filePath, stringifyYaml(updatedCard));

  return {
    targetFile: targetFile.replace(/\\/g, '/'),
    card: updatedCard,
  };
}

/**
 * 丢弃指定经验卡片（状态更新为 discarded）。
 */
export async function discardCard(homeDir: string, cardId: string): Promise<void> {
  const paths = getHubPaths(homeDir);
  const { filePath, card } = await loadCardById(paths.pendingDir, cardId);
  const updated: LearningCard = { ...card, status: 'discarded' };
  await writeTextAtomic(filePath, stringifyYaml(updated));
}

/**
 * 从 .local/pending/ 直接物理删除指定经验卡片文件（支持 .yaml / .yml / .json）。
 */
export async function removeLearningCard(
  homeDir: string,
  cardId: string,
): Promise<RemoveLearningCardResult> {
  const trimmedId = cardId.trim();
  if (
    !trimmedId ||
    trimmedId.includes('/') ||
    trimmedId.includes('\\') ||
    trimmedId.includes('..') ||
    path.basename(trimmedId) !== trimmedId
  ) {
    throw new AgentHubError('INVALID_CARD_ID', `无效的经验卡片 ID: ${cardId}`, 2);
  }

  const paths = getHubPaths(homeDir);
  let foundPath: string | undefined;
  let foundRaw: string | undefined;

  for (const ext of ['.yaml', '.yml', '.json']) {
    const candidate = path.join(paths.pendingDir, `${trimmedId}${ext}`);
    const raw = await readTextIfExists(candidate);
    if (raw !== undefined) {
      foundPath = candidate;
      foundRaw = raw;
      break;
    }
  }

  if (!foundPath || foundRaw === undefined) {
    throw new AgentHubError('CARD_NOT_FOUND', `未找到经验卡片: ${trimmedId}`, 1);
  }

  let title = trimmedId;
  try {
    const parsed: unknown = foundPath.endsWith('.json')
      ? JSON.parse(foundRaw)
      : parseYaml(foundRaw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'title' in parsed &&
      typeof (parsed as { title?: unknown }).title === 'string'
    ) {
      const parsedTitle = (parsed as { title: string }).title.trim();
      if (parsedTitle) {
        title = parsedTitle;
      }
    }
  } catch {
    // 即使卡片内容损坏也允许直接删除
  }

  await fs.unlink(foundPath);

  return {
    id: trimmedId,
    title,
    filePath: foundPath.replace(/\\/g, '/'),
  };
}

/**
 * 聚簇同标签/同主题卡片，生成 <= 120 行的合规 SKILL.md 草案至目标 Hub skills/<topic>/SKILL.md。
 */
export async function forgeSkill(
  homeDir: string,
  opts: ForgeSkillOptions,
): Promise<ForgeSkillResult> {
  const paths = getHubPaths(homeDir);
  const minCards = opts.minCards ?? 3;
  const topicLower = opts.topic.trim().toLowerCase();
  const allCards = await loadAllCards(paths.pendingDir);

  const matched = allCards.filter((card) => {
    if (card.status === 'discarded') {
      return false;
    }
    const tagHit = card.tags.some((t) => t.toLowerCase() === topicLower);
    const textHit =
      card.title.toLowerCase().includes(topicLower) ||
      card.trigger.toLowerCase().includes(topicLower) ||
      card.rule.toLowerCase().includes(topicLower);
    return tagHit || textHit;
  });

  if (matched.length < minCards) {
    throw new AgentHubError(
      'INSUFFICIENT_CARDS',
      `主题 "${opts.topic}" 匹配卡片仅 ${matched.length} 张，低于锻造阈值 ${minCards}`,
      1,
    );
  }

  const slug = slugifyTopic(opts.topic);
  const hubDir = opts.hub === 'personal' ? paths.personalDir : paths.companyDir;
  const skillPath = path.join(hubDir, 'skills', slug, 'SKILL.md');

  const lines: string[] = [
    '---',
    `name: ${slug}`,
    `description: 围绕 "${opts.topic.trim()}" 聚簇 ${matched.length} 条经验自动锻造的技能规范草案`,
    '---',
    '',
    `# ${opts.topic.trim()}`,
    '',
    '## 适用场景',
  ];

  for (const card of matched.slice(0, 12)) {
    lines.push(`- ${card.trigger}`);
  }

  lines.push('', '## 核心规则');
  for (const card of matched.slice(0, 15)) {
    lines.push(`- **${card.title}**: ${card.rule}`);
  }

  lines.push('', '## 来源卡片');
  for (const card of matched.slice(0, 15)) {
    lines.push(`- \`${card.id}\` (${card.source_tool}, confidence=${card.confidence})`);
  }

  const finalLines = lines.slice(0, 119);
  await writeTextAtomic(skillPath, `${finalLines.join('\n')}\n`);

  return {
    skillPath: skillPath.replace(/\\/g, '/'),
    cardCount: matched.length,
  };
}

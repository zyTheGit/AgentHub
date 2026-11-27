import { describe, expect, it } from 'vitest';
import { formatSkillSyncLines } from '../../src/commands/sync.js';
import type { SkillLinkResult } from '../../src/core/sync/index.js';

describe('formatSkillSyncLines', () => {
  it('returns empty lines when there are no skill results', () => {
    expect(formatSkillSyncLines([], false)).toEqual([]);
    expect(formatSkillSyncLines([], true)).toEqual([]);
  });

  it('summarizes all unchanged skill links without listing per-item paths', () => {
    const results: SkillLinkResult[] = [
      {
        skillName: 'daily-report',
        sourceDir: '/hub/skills/daily-report',
        targetDir: '/home/.claude/skills/daily-report',
        mode: 'junction',
        action: 'unchanged',
      },
      {
        skillName: 'agent-hub-workflow',
        sourceDir: '/hub/skills/agent-hub-workflow',
        targetDir: '/home/.claude/skills/agent-hub-workflow',
        mode: 'junction',
        action: 'unchanged',
      },
    ];

    expect(formatSkillSyncLines(results, true)).toEqual(['   * Skill 链接: 未变跳过 2 项']);
    expect(formatSkillSyncLines(results, false)).toEqual(['   * Skill 链接: 未变跳过 2 项']);
  });

  it('distinguishes changed and unchanged items and uses dry-run verb when dryRun is true', () => {
    const results: SkillLinkResult[] = [
      {
        skillName: 'daily-report',
        sourceDir: '/hub/skills/daily-report',
        targetDir: '/home/.claude/skills/daily-report',
        mode: 'junction',
        action: 'dry-run',
      },
      {
        skillName: 'agent-hub-workflow',
        sourceDir: '/hub/skills/agent-hub-workflow',
        targetDir: '/home/.claude/skills/agent-hub-workflow',
        mode: 'junction',
        action: 'unchanged',
      },
    ];

    expect(formatSkillSyncLines(results, true)).toEqual([
      '   * Skill 链接: 待更新 1 项, 未变跳过 1 项',
      '     + 链接: /home/.claude/skills/daily-report',
    ]);
  });

  it('prints copied and missing-skipped skill items with details', () => {
    const results: SkillLinkResult[] = [
      {
        skillName: 'daily-report',
        sourceDir: '/hub/skills/daily-report',
        targetDir: '/home/.codex/skills/daily-report',
        mode: 'copy',
        action: 'copied',
      },
      {
        skillName: 'missing-skill',
        sourceDir: '/hub/skills/missing-skill',
        targetDir: '/home/.codex/skills/missing-skill',
        mode: 'skipped',
        action: 'unchanged',
        reason: 'Source skill directory not found: /hub/skills/missing-skill',
      },
    ];

    expect(formatSkillSyncLines(results, false)).toEqual([
      '   * Skill 链接: 已更新 1 项, 缺失跳过 1 项',
      '     + 复制: /home/.codex/skills/daily-report',
      '     ! 跳过: /home/.codex/skills/missing-skill (Source skill directory not found: /hub/skills/missing-skill)',
    ]);
  });
});

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import { redactText } from '../../src/core/learn/redact.js';
import { addLearningCard, forgeSkill, promoteCard } from '../../src/core/learn/review.js';
import {
  applyTimeDecay,
  findDuplicate,
  scoreCard,
  trigramJaccard,
} from '../../src/core/learn/scoring.js';
import { getHubPaths } from '../../src/core/sot/home.js';

describe('learn module', () => {
  describe('redactText', () => {
    it('redacts OpenAI and Anthropic API keys', () => {
      const input = 'Call api with sk-proj-abc1234567890123 or sk-ant-api03-abcdef1234567890_test';
      const result = redactText(input);
      expect(result.text).not.toContain('sk-proj-abc1234567890123');
      expect(result.text).not.toContain('sk-ant-api03-');
      expect(result.text).toContain('[REDACTED]');
      expect(result.redactedCount).toBeGreaterThanOrEqual(2);
    });

    it('redacts Google API keys, AWS access keys, and GitHub tokens', () => {
      const input = [
        'AIzaSyD-1234567890abcdefghijklmnopqrst',
        'AKIAIOSFODNN7EXAMPLE',
        'ghp_abcdefghijklmnopqrstuvwxyz123456',
        'github_pat_11AAAAAA_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      ].join(' ');

      const result = redactText(input);
      expect(result.text).not.toContain('AIzaSyD-');
      expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(result.text).not.toContain('ghp_');
      expect(result.redactedCount).toBe(4);
    });

    it('redacts Bearer tokens and Authorization headers', () => {
      const input = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-ID';
      const result = redactText(input);
      expect(result.text).not.toContain('eyJhbGci');
      expect(result.text).toContain('[REDACTED]');
    });

    it('redacts private key blocks', () => {
      const keyBlock = [
        '-----BEGIN RSA PRIVATE KEY-----',
        'MIIEowIBAAKCAQEA0Yk3mQ...',
        '-----END RSA PRIVATE KEY-----',
      ].join('\n');

      const result = redactText(`Here is the key:\n${keyBlock}\nKeep it safe.`);
      expect(result.text).not.toContain('MIIEowIBAAKCAQEA0Yk3mQ');
      expect(result.text).toContain('[REDACTED]');
      expect(result.redactedCount).toBe(1);
    });

    it('redacts passwords and secret key assignments', () => {
      const input = 'db password = "mySuperSecretPass!" and client_secret: \'abcSecret\'';
      const result = redactText(input);
      expect(result.text).not.toContain('mySuperSecretPass!');
      expect(result.text).not.toContain('abcSecret');
      expect(result.redactedCount).toBeGreaterThanOrEqual(2);
    });

    it('redacts private IP addresses', () => {
      const input = 'Connecting to 192.168.1.100:8080 and 10.0.0.12 and 172.16.5.4';
      const result = redactText(input);
      expect(result.text).not.toContain('192.168.1.100');
      expect(result.text).not.toContain('10.0.0.12');
      expect(result.text).not.toContain('172.16.5.4');
      expect(result.redactedCount).toBe(3);
    });

    it('supports custom extra regex patterns', () => {
      const input = 'User phone: 13800138000, internal ticket: INT-99482';
      const result = redactText(input, ['\\b1[3-9]\\d{9}\\b', 'INT-\\d+']);
      expect(result.text).not.toContain('13800138000');
      expect(result.text).not.toContain('INT-99482');
      expect(result.redactedCount).toBe(2);
    });

    it('handles empty string gracefully', () => {
      const result = redactText('');
      expect(result).toEqual({ text: '', redactedCount: 0 });
    });
  });

  describe('scoreCard', () => {
    it('returns score strictly clamped within [0.2, 0.9]', () => {
      const minimalCard = {
        trigger: '',
        rule: 'short',
        evidence: '',
        tags: [],
      };
      const lowScore = scoreCard(minimalCard);
      expect(lowScore).toBeGreaterThanOrEqual(0.2);
      expect(lowScore).toBeLessThanOrEqual(0.9);
      expect(lowScore).toBe(0.2);

      const richCard = {
        trigger: '在排查微前端子应用构建异常时遇到 Webpack 与 Sass 冲突',
        rule: '必须使用 pnpm 安装依赖，禁止混用 npm；配置文件 `vue.config.js` 位于 `src/config/vue.config.js`。\n```bash\npnpm vitest run\n```',
        evidence: 'pms-biz-materials-web:deploy.sh#L42',
        tags: ['typescript', 'pnpm', 'vitest', 'frontend'],
      };
      const highScore = scoreCard(richCard);
      expect(highScore).toBeGreaterThanOrEqual(0.8);
      expect(highScore).toBeLessThanOrEqual(0.9);
    });

    it('rounds score to two decimal places', () => {
      const card = {
        trigger: '开发排查',
        rule: '必须改用 pathIdentityKey 进行 Windows 路径归一化',
        evidence: 'src/infra/fsutil.ts#L10',
        tags: ['windows'],
      };
      const score = scoreCard(card);
      const decimalPlaces = (score.toString().split('.')[1] || '').length;
      expect(decimalPlaces).toBeLessThanOrEqual(2);
    });
  });

  describe('applyTimeDecay', () => {
    const fixedNow = new Date('2026-06-01T12:00:00Z');

    it('retains full confidence within 30-day grace period and marks stale: false', () => {
      const created20DaysAgo = new Date('2026-05-15T12:00:00Z').toISOString();
      const decay = applyTimeDecay(0.85, created20DaysAgo, fixedNow);
      expect(decay.score).toBe(0.85);
      expect(decay.stale).toBe(false);
    });

    it('decays score after 30-day grace period based on 90-day half-life', () => {
      // 30 days grace + 90 days = 120 days ago (exact 1 half-life)
      const created120DaysAgo = new Date('2026-02-01T12:00:00Z').toISOString();
      const decay = applyTimeDecay(0.8, created120DaysAgo, fixedNow);
      // Floor ratio is 0.25; retained = 0.25 + 0.75 * 0.5 = 0.625; 0.8 * 0.625 = 0.50
      expect(decay.score).toBeCloseTo(0.5, 1);
      expect(decay.score).toBeLessThan(0.8);
      expect(decay.stale).toBe(false);
    });

    it('marks card as stale when age exceeds 180 days', () => {
      const created200DaysAgo = new Date('2025-11-10T12:00:00Z').toISOString();
      const decay = applyTimeDecay(0.8, created200DaysAgo, fixedNow);
      expect(decay.stale).toBe(true);
      expect(decay.score).toBeLessThan(0.5);
    });

    it('handles invalid date string gracefully', () => {
      const decay = applyTimeDecay(0.75, 'invalid-date', fixedNow);
      expect(decay.score).toBe(0.75);
      expect(decay.stale).toBe(false);
    });
  });

  describe('CJK trigramJaccard & findDuplicate', () => {
    it('calculates 3-gram Jaccard similarity for Chinese and mixed texts', () => {
      const text1 = '必须统一使用 pnpm 安装依赖';
      const text2 = '必须统一使用 pnpm 安装依赖';
      expect(trigramJaccard(text1, text2)).toBe(1);

      const text3 = '必须改用 pnpm 安装依赖';
      const sim = trigramJaccard(text1, text3);
      expect(sim).toBeGreaterThan(0.5);
      expect(sim).toBeLessThan(1);

      const disjoint = '完全无关的内容无重复字样';
      expect(trigramJaccard(text1, disjoint)).toBe(0);
    });

    it('handles short text less than 3 characters', () => {
      expect(trigramJaccard('ok', 'ok')).toBe(1);
      expect(trigramJaccard('ab', 'cd')).toBe(0);
    });

    it('finds best matching duplicate from candidate list', () => {
      const existing = [
        { id: 'card-1', text: '禁止在 Controller 中手写 Bean 拷贝' },
        { id: 'card-2', text: '微前端子应用必须注入 publicPath' },
      ];

      const match = findDuplicate('禁止在 Controller 层手写 Bean 拷贝对象', existing, 0.5);
      expect(match).not.toBeNull();
      expect(match?.id).toBe('card-1');
      expect(match?.score).toBeGreaterThanOrEqual(0.5);

      const noMatch = findDuplicate('完全不相干的个人脚本配置', existing, 0.7);
      expect(noMatch).toBeNull();
    });
  });

  describe('promoteCard & forgeSkill with temp hub', () => {
    let tmpHome: string;

    beforeEach(async () => {
      tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-learn-test-'));
    });

    afterEach(async () => {
      await fs.rm(tmpHome, { recursive: true, force: true });
    });

    it('blocks promoting company-sourced card to personal hub without allowCrossHub', async () => {
      const paths = getHubPaths(tmpHome);
      const companyProjDir = path.join(tmpHome, 'company-proj');
      await fs.mkdir(companyProjDir, { recursive: true });

      // Setup machine config with company project binding
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {
            'biz-materials': {
              hub: 'company',
              profile: 'company-fe-subapp',
              path: companyProjDir,
            },
          },
        }),
      );

      // Add a card originating from company project cwd
      const card = await addLearningCard(tmpHome, {
        title: '公司业务接口签名约定',
        trigger: '调用业务中台 API 时',
        rule: '必须使用统一网关密钥加签',
        sourceCwd: path.join(companyProjDir, 'src'),
        scope: 'personal',
      });

      // Attempt to promote to personal hub without allowCrossHub
      await expect(promoteCard(tmpHome, card.id, { hub: 'personal' })).rejects.toThrowError(
        expect.objectContaining({
          code: 'CROSS_HUB_BLOCKED',
          exitCode: 1,
        }),
      );

      // Promotion succeeds when allowCrossHub: true is provided
      const result = await promoteCard(tmpHome, card.id, {
        hub: 'personal',
        allowCrossHub: true,
      });

      expect(result.card.status).toBe('promoted');
      const promotedFileContent = await fs.readFile(
        path.join(paths.personalDir, 'global', 'rules', 'learned-rules.md'),
        'utf8',
      );
      expect(promotedFileContent).toContain('公司业务接口签名约定');
      expect(promotedFileContent).toContain(card.id);
    });

    it('promotes regular card to specified profile rules', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.localDir, { recursive: true });
      await fs.writeFile(
        paths.machineConfigPath,
        stringifyYaml({
          version: 1,
          home: tmpHome,
          hubs: { personal: './personal', company: './company' },
          targets: ['claude'],
          skill_link_mode: 'junction',
          projects: {},
        }),
      );

      const card = await addLearningCard(tmpHome, {
        title: 'Vitest 测试隔离规范',
        trigger: '编写单元测试时',
        rule: '每个测试文件使用独立临时目录',
        scope: 'personal',
      });

      const result = await promoteCard(tmpHome, card.id, {
        hub: 'personal',
        profile: 'web',
      });

      expect(result.card.status).toBe('promoted');
      const profileRulesPath = path.join(
        paths.personalDir,
        'profiles',
        'web',
        'rules',
        'learned-rules.md',
      );
      const content = await fs.readFile(profileRulesPath, 'utf8');
      expect(content).toContain('Vitest 测试隔离规范');
    });

    it('forgeSkill requires at least 3 matching cards and generates <= 120 lines SKILL.md', async () => {
      const paths = getHubPaths(tmpHome);
      await fs.mkdir(paths.pendingDir, { recursive: true });

      // Add 2 cards with topic 'git-flow'
      await addLearningCard(tmpHome, {
        title: 'Git Commit 规范 1',
        trigger: '提交代码时',
        rule: '遵循 Conventional Commits',
        tags: ['git-flow'],
      });
      await addLearningCard(tmpHome, {
        title: 'Git Branch 规范 2',
        trigger: '新建分支时',
        rule: '使用 feature/ 或 fix/ 前缀',
        tags: ['git-flow'],
      });

      // Only 2 cards -> forgeSkill throws INSUFFICIENT_CARDS
      await expect(
        forgeSkill(tmpHome, { topic: 'git-flow', hub: 'personal' }),
      ).rejects.toThrowError(
        expect.objectContaining({
          code: 'INSUFFICIENT_CARDS',
          exitCode: 1,
        }),
      );

      // Add 3rd and 4th card
      await addLearningCard(tmpHome, {
        title: 'Git Rebase 规范 3',
        trigger: '合并分支前',
        rule: '务必 rebase 主干避免分叉',
        tags: ['git-flow'],
      });
      await addLearningCard(tmpHome, {
        title: 'Git Tag 规范 4',
        trigger: '发版上线时',
        rule: '打带注释的语义化版本 tag',
        tags: ['git-flow'],
      });

      const forgeResult = await forgeSkill(tmpHome, {
        topic: 'git-flow',
        hub: 'personal',
      });

      expect(forgeResult.cardCount).toBe(4);
      expect(forgeResult.skillPath).toContain('skills/git-flow/SKILL.md');

      const generated = await fs.readFile(forgeResult.skillPath, 'utf8');
      const lines = generated.split('\n');
      expect(lines.length).toBeLessThanOrEqual(120);
      expect(generated).toContain('name: git-flow');
      expect(generated).toContain('## 适用场景');
      expect(generated).toContain('## 核心规则');
      expect(generated).toContain('## 来源卡片');
    });
  });
});

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import {
  type AssetPoolRoots,
  globToRegExp,
  resolveAssetPool,
} from '../../src/core/sot/asset-pool.js';

describe('unified asset pool resolution', () => {
  let tmpRoot: string;
  let home: string;
  let roots: AssetPoolRoots;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ahub-asset-pool-'));
    home = path.join(tmpRoot, 'hub');
    roots = {
      rootDir: home,
      rulesDir: path.join(home, 'rules'),
      skillsDir: path.join(home, 'skills'),
      agentsDir: path.join(home, 'agents'),
      mcpPath: path.join(home, 'mcp.yaml'),
    };

    await mkdir(path.join(home, 'rules', 'core'), { recursive: true });
    await mkdir(path.join(home, 'rules', 'ts', 'nested'), { recursive: true });
    await writeFile(path.join(home, 'rules', 'root.md'), '# Root Rule\n', 'utf8');
    await writeFile(path.join(home, 'rules', 'empty.md'), '\n   \n', 'utf8');
    await writeFile(
      path.join(home, 'rules', 'core', '00-core-habits.md'),
      '# Core Habits\nRead before edit.\n',
      'utf8',
    );
    await writeFile(
      path.join(home, 'rules', 'ts', 'strict.md'),
      [
        '---',
        'description: TypeScript strict rules',
        'globs:',
        '  - "src/**/*.ts"',
        '---',
        '# TS Strict',
        'Never use any.',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(home, 'rules', 'ts', 'nested', 'deep.md'),
      '# Deep Rule\nNested subdirectory.\n',
      'utf8',
    );

    for (const rel of ['code-review', 'team/lint', 'a/shared', 'b/shared']) {
      const dir = path.join(home, 'skills', rel);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${path.basename(rel)}\ndescription: ${rel}\n---\n# ${rel}\n`,
        'utf8',
      );
    }

    await mkdir(path.join(home, 'agents', 'team'), { recursive: true });
    await writeFile(
      path.join(home, 'agents', 'reviewer.md'),
      '# Reviewer Agent\nReview carefully.',
      'utf8',
    );
    await writeFile(
      path.join(home, 'agents', 'team', 'qa.md'),
      '# QA Agent\nRun checks.',
      'utf8',
    );

    await writeFile(
      roots.mcpPath,
      stringifyYaml({
        servers: {
          'postgres-prod': { command: 'npx', args: ['-y', 'pg-prod'], enabled: true },
          context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], enabled: true },
          'postgres-dev': { command: 'npx', args: ['-y', 'pg-dev'], enabled: true },
        },
      }),
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('resolves exact names, subdirectory relative paths, and rule frontmatter deterministically', async () => {
    const result = await resolveAssetPool(roots, {
      rules: ['core/00-core-habits.md', 'ts/strict', 'root'],
    });

    expect(result.unmatched).toEqual([]);
    expect(result.ruleSegments.map((s) => s.name)).toEqual([
      'core/00-core-habits.md',
      'ts/strict.md',
      'root.md',
    ]);
    expect(result.ruleSegments.every((s) => s.layer === 'global')).toBe(true);
    expect(result.ruleSegments.every((s) => s.source === 'config.yaml')).toBe(true);
    expect(result.ruleSegments[1]).toMatchObject({
      activation: 'scoped',
      trigger: { globs: ['src/**/*.ts'] },
      content: '# TS Strict\nNever use any.',
    });
    expect(result.ruleSegments[0]?.sourcePath).toBe(
      path.join(roots.rulesDir, 'core', '00-core-habits.md'),
    );
  });

  it('expands *, dir/*, and dir/** wildcards with sorted results and path dedupe', async () => {
    expect(globToRegExp('dir/**').test('dir/a/b.md')).toBe(true);
    expect(globToRegExp('dir/*').test('dir/a/b.md')).toBe(false);
    expect(globToRegExp('**/*.md').test('root.md')).toBe(true);

    const result = await resolveAssetPool(roots, {
      rules: ['ts/**', 'core/*', '*.md', 'core/*'],
    });

    expect(result.ruleSegments.map((s) => s.name)).toEqual([
      'ts/nested/deep.md',
      'ts/strict.md',
      'core/00-core-habits.md',
      'root.md',
    ]);
    expect(result.unmatched).toEqual([]);

    const emptyMatch = await resolveAssetPool(roots, { rules: ['empty'] });
    expect(emptyMatch.ruleSegments).toEqual([]);
    expect(emptyMatch.unmatched).toEqual([]);
  });

  it('resolves skills with exact/wildcard names, preserves builtin:* and lets later declarations override', async () => {
    const exact = await resolveAssetPool(roots, { skills: ['code-review'] });
    expect(exact.skills).toHaveLength(1);
    expect(exact.skills[0]).toMatchObject({
      name: 'code-review',
      sourceHub: 'global',
      sourceDir: path.join(roots.skillsDir, 'code-review'),
    });

    const nested = await resolveAssetPool(roots, { skills: ['team/*'] });
    expect(nested.skills.map((s) => s.name)).toEqual(['lint']);
    expect(nested.skills[0]?.sourceDir).toBe(path.join(roots.skillsDir, 'team', 'lint'));

    const overridden = await resolveAssetPool(roots, { skills: ['a/*', 'b/*'] });
    expect(overridden.skills.map((s) => s.name)).toEqual(['shared']);
    expect(overridden.skills[0]?.sourceDir).toBe(path.join(roots.skillsDir, 'b', 'shared'));

    const builtin = await resolveAssetPool(roots, {
      skills: ['builtin:agent-hub-workflow', '*'],
    });
    expect(builtin.unmatched).toEqual([]);
    expect(builtin.skills.map((s) => `${s.sourceHub}:${s.name}`)).toEqual([
      'builtin:agent-hub-workflow',
      'global:code-review',
    ]);

    const missingBuiltin = await resolveAssetPool(roots, {
      skills: ['builtin:does-not-exist'],
    });
    expect(missingBuiltin.skills).toEqual([]);
    expect(missingBuiltin.unmatched).toEqual([
      { kind: 'skill', ref: 'builtin:does-not-exist', reason: 'builtin-not-found' },
    ]);

    await mkdir(path.join(roots.skillsDir, 'legacy-skill'), { recursive: true });
    const exactWithoutSkillMd = await resolveAssetPool(roots, { skills: ['legacy-skill'] });
    expect(exactWithoutSkillMd.skills).toEqual([]);
    expect(exactWithoutSkillMd.unmatched).toEqual([
      { kind: 'skill', ref: 'legacy-skill', reason: 'no-match' },
    ]);
    const wildcardSkipsBareDir = await resolveAssetPool(roots, { skills: ['*'] });
    expect(wildcardSkipsBareDir.skills.map((s) => s.name)).toEqual(['code-review']);
  });

  it('resolves agents by exact names, wildcard patterns, and normalized names', async () => {
    const result = await resolveAssetPool(roots, {
      agents: ['reviewer', 'team/*'],
    });
    expect(result.unmatched).toEqual([]);
    expect(result.agents.map((a) => a.name)).toEqual(['reviewer', 'team/qa']);
    expect(result.agents[0]).toMatchObject({
      sourceHub: 'global',
      sourcePath: path.join(roots.agentsDir, 'reviewer.md'),
      content: '# Reviewer Agent\nReview carefully.',
    });
    expect(result.agents[1]?.content).toBe('# QA Agent\nRun checks.');

    const topOnly = await resolveAssetPool(roots, { agents: ['*'] });
    expect(topOnly.agents.map((a) => a.name)).toEqual(['reviewer']);

    const recursive = await resolveAssetPool(roots, { agents: ['**/*.md'] });
    expect(recursive.agents.map((a) => a.name)).toEqual(['reviewer', 'team/qa']);
  });

  it('resolves MCP servers by name/wildcard, defaults undefined to all, and honors explicit empty', async () => {
    const allByDefault = await resolveAssetPool(roots, {});
    expect(Object.keys(allByDefault.mcpServers)).toEqual([
      'context7',
      'postgres-dev',
      'postgres-prod',
    ]);

    const explicitEmpty = await resolveAssetPool(roots, { mcp: [] });
    expect(explicitEmpty.mcpServers).toEqual({});

    const wildcard = await resolveAssetPool(roots, { mcp: ['postgres-*', 'context7'] });
    expect(Object.keys(wildcard.mcpServers)).toEqual([
      'postgres-dev',
      'postgres-prod',
      'context7',
    ]);
    expect(wildcard.mcpServers['postgres-dev']?.args).toEqual(['-y', 'pg-dev']);
    expect(wildcard.unmatched).toEqual([]);
  });

  it('records empty matches without crashing and rejects legacy hub prefixes and path escapes', async () => {
    const empty = await resolveAssetPool(roots, {
      rules: ['missing/*'],
      skills: ['ghost'],
      agents: ['ghost'],
      mcp: ['missing-*'],
    });
    expect(empty.ruleSegments).toEqual([]);
    expect(empty.skills).toEqual([]);
    expect(empty.agents).toEqual([]);
    expect(empty.mcpServers).toEqual({});
    expect(empty.unmatched).toEqual([
      { kind: 'rule', ref: 'missing/*', reason: 'no-match' },
      { kind: 'skill', ref: 'ghost', reason: 'no-match' },
      { kind: 'agent', ref: 'ghost', reason: 'no-match' },
      { kind: 'mcp', ref: 'missing-*', reason: 'no-match' },
    ]);

    await expect(resolveAssetPool(roots, { skills: ['work:code-review'] })).rejects.toMatchObject({
      code: 'CONFIG_VALIDATION_ERROR',
      exitCode: 2,
    });
    await expect(resolveAssetPool(roots, { rules: ['builtin:x'] })).rejects.toMatchObject({
      code: 'CONFIG_VALIDATION_ERROR',
    });
    await expect(resolveAssetPool(roots, { rules: ['../outside.md'] })).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
      exitCode: 1,
    });
    await expect(resolveAssetPool(roots, { rules: ['/etc/passwd'] })).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
    });
    await expect(resolveAssetPool(roots, { agents: ['team/../../escape'] })).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
    });
  });

  it('treats an exact skill ref to a directory lacking SKILL.md as unmatched', async () => {
    const noManifestDir = path.join(home, 'skills', 'dir-without-skill-md');
    await mkdir(noManifestDir, { recursive: true });
    await writeFile(path.join(noManifestDir, 'README.md'), '# Not a skill\n', 'utf8');

    const result = await resolveAssetPool(roots, {
      skills: ['dir-without-skill-md', 'code-review'],
    });

    expect(result.skills.map((s) => s.name)).toEqual(['code-review']);
    expect(result.unmatched).toEqual([
      { kind: 'skill', ref: 'dir-without-skill-md', reason: 'no-match' },
    ]);
  });

  it('rejects symlinked rule files escaping the pool directory fail-closed', async () => {
    const outsideFile = path.join(tmpRoot, 'outside.md');
    await writeFile(outsideFile, '# Outside Secret\n', 'utf8');
    const linkPath = path.join(roots.rulesDir, 'link.md');
    try {
      await symlink(outsideFile, linkPath);
    } catch {
      return;
    }
    await expect(resolveAssetPool(roots, { rules: ['link'] })).rejects.toMatchObject({
      code: 'ISOLATION_VIOLATION',
      exitCode: 1,
    });
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCli } from '../../src/cli.js';
import { BUILTIN_TARGET_IDS } from '../../src/core/sync/target-registry.js';
import { DEFAULT_TARGETS } from '../../src/schema/index.js';

describe('ahub targets command', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('outputs default and all builtin targets in JSON mode without Global Home', async () => {
    const missingHome = path.join(os.tmpdir(), `ahub-missing-home-${Date.now()}`);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(['node', 'ahub', '--home', missingHome, 'targets', '--json']);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      default_targets: string[];
      targets: Array<{ id: string; builtin: boolean; isDefault: boolean }>;
    };

    expect(payload.default_targets).toEqual([...DEFAULT_TARGETS]);
    expect(payload.targets.map((t) => t.id)).toEqual([...BUILTIN_TARGET_IDS]);
    expect(
      payload.targets
        .filter((t) => t.isDefault)
        .map((t) => t.id)
        .sort(),
    ).toEqual([...DEFAULT_TARGETS].sort());
  });

  it('filters to DEFAULT_TARGETS when --default is specified', async () => {
    const missingHome = path.join(os.tmpdir(), `ahub-missing-home-${Date.now()}`);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const program = buildCli();
    program.exitOverride();
    await program.parseAsync([
      'node',
      'ahub',
      '--home',
      missingHome,
      'target',
      '--default',
      '--json',
    ]);

    const payload = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      targets: Array<{ id: string; isDefault: boolean }>;
    };
    expect(payload.targets.map((t) => t.id).sort()).toEqual([...DEFAULT_TARGETS].sort());
    expect(payload.targets.every((t) => t.isDefault)).toBe(true);
  });

  it('includes custom-targets.yaml and machine.yaml global_targets when Global Home exists', async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), 'ahub-targets-home-'));
    tempDirs.push(homeDir);
    mkdirSync(path.join(homeDir, '.local'), { recursive: true });
    writeFileSync(
      path.join(homeDir, '.local', 'machine.yaml'),
      'version: 1\nglobal_targets:\n  - claude\n  - cursor\nprojects: {}\n',
      'utf-8',
    );
    writeFileSync(
      path.join(homeDir, 'custom-targets.yaml'),
      [
        'version: 1',
        'targets:',
        '  claude-work:',
        '    extends: claude',
        '    home_root: ~/.claude-work',
        '    description: Work Claude profile',
      ].join('\n'),
      'utf-8',
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = buildCli();
    program.exitOverride();
    await program.parseAsync(['node', 'ahub', '--home', homeDir, 'targets']);

    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toContain('默认启用 (DEFAULT_TARGETS, 6 个)');
    expect(output).toContain('当前本机 global_targets (2 个): claude, cursor');
    expect(output).toContain('内置支持客户端 (共 14 个)');
    expect(output).toContain('claude-work');
    expect(output).toContain('Work Claude profile');
  });
});

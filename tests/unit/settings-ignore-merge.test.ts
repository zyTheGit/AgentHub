import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../../src/core/doctor/index.js';
import { initLegacyHub } from '../../src/core/sot/hub-init.js';
import { cleanProjectProjections } from '../../src/core/sync/cleaner.js';
import { syncProject } from '../../src/core/sync/engine.js';
import {
  buildManifestFromProjection,
  diffManifest,
  loadManifest,
  saveManifest,
} from '../../src/core/sync/manifest.js';
import {
  IGNORE_BLOCK_END,
  IGNORE_BLOCK_START,
  mergeJsonSettingsFile,
  removeManagedJsonSetItems,
} from '../../src/core/sync/settings-merger.js';

describe('Settings permissions/hooks & Ignore surgical merge', () => {
  let tmpDir: string;
  let homeDir: string;
  let projectDir: string;
  let prevConfigRoot: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ahub-settings-ignore-'));
    prevConfigRoot = process.env.AGENT_HUB_CONFIG_ROOT;
    process.env.AGENT_HUB_CONFIG_ROOT = path.join(tmpDir, 'config-root');
    homeDir = path.join(tmpDir, 'hub-home');
    projectDir = path.join(tmpDir, 'demo-project');
    await fs.mkdir(projectDir, { recursive: true });
    await initLegacyHub({ home: homeDir });
  });

  afterEach(async () => {
    if (prevConfigRoot === undefined) {
      delete process.env.AGENT_HUB_CONFIG_ROOT;
    } else {
      process.env.AGENT_HUB_CONFIG_ROOT = prevConfigRoot;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('tracks managedJsonSets in Manifest v1, normalizes legacy manifests, and diffs staleJsonSets', async () => {
    const legacyManifestPath = path.join(tmpDir, 'legacy-manifest.json');
    await fs.writeFile(
      legacyManifestPath,
      JSON.stringify({
        version: 1,
        scope: 'project',
        projectName: 'demo',
        updatedAt: '2026-01-01T00:00:00.000Z',
        managedFiles: [],
        managedBlocks: [],
        pluginDirs: [],
        skillLinks: [],
        managedJsonKeys: [],
      }),
      'utf8',
    );
    const loadedLegacy = await loadManifest(legacyManifestPath);
    expect(loadedLegacy?.managedJsonSets).toEqual([]);

    const settingsPath = path.join(projectDir, '.claude', 'settings.json');
    const prev = buildManifestFromProjection({
      scope: 'project',
      projectName: 'demo',
      projectPath: projectDir,
      projectedFiles: [
        {
          filePath: settingsPath,
          relativePath: '.claude/settings.json',
          strategy: 'overwrite',
          content: '{}',
          kind: 'settings',
          managedJsonSets: [
            {
              jsonPath: 'permissions.allow',
              items: ['Bash(npm test*)', 'Bash(npm run lint*)'],
              preserveFileWhenEmpty: true,
            },
          ],
        },
      ],
      blockHashes: new Map(),
      skillLinks: [],
    });

    const manifestPath = path.join(tmpDir, 'v1-manifest.json');
    await saveManifest(manifestPath, prev);
    const reloaded = await loadManifest(manifestPath);
    expect(reloaded?.managedJsonSets).toHaveLength(1);
    expect(reloaded?.managedJsonSets?.[0]?.items).toEqual([
      'Bash(npm run lint*)',
      'Bash(npm test*)',
    ]);

    const next = buildManifestFromProjection({
      scope: 'project',
      projectName: 'demo',
      projectPath: projectDir,
      projectedFiles: [
        {
          filePath: settingsPath,
          relativePath: '.claude/settings.json',
          strategy: 'overwrite',
          content: '{}',
          kind: 'settings',
          managedJsonSets: [
            {
              jsonPath: 'permissions.allow',
              items: ['Bash(npm test*)'],
              preserveFileWhenEmpty: true,
            },
          ],
        },
      ],
      blockHashes: new Map(),
      skillLinks: [],
    });

    const diff = diffManifest(reloaded, next);
    expect(diff.staleJsonSets).toEqual([
      {
        filePath: settingsPath,
        jsonPath: 'permissions.allow',
        items: ['Bash(npm run lint*)'],
        preserveFileWhenEmpty: true,
      },
    ]);
  });

  it('mergeJsonSettingsFile preserves env, model, and handwritten permissions while merging & shrinking', async () => {
    const existing = JSON.stringify(
      {
        env: { ANTHROPIC_MODEL: 'claude-sonnet-4-5', CUSTOM_FLAG: '1' },
        model: 'opus',
        permissions: {
          allow: ['Read(README.md)', 'Bash(npm run lint*)'],
          deny: ['Read(.env.local)'],
        },
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user' }] }],
        },
      },
      null,
      2,
    );

    const merged = mergeJsonSettingsFile({
      existingContent: existing,
      permissions: {
        allow: ['Bash(npm test*)', 'Bash(npm run lint*)'],
        ask: ['Bash(git push*)'],
        deny: ['Read(.env*)'],
      },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ahub' }] }],
      },
    });

    const parsed = JSON.parse(merged) as {
      env: Record<string, string>;
      model: string;
      permissions: { allow: string[]; ask: string[]; deny: string[] };
      hooks: Record<string, unknown>;
    };

    expect(parsed.env).toEqual({ ANTHROPIC_MODEL: 'claude-sonnet-4-5', CUSTOM_FLAG: '1' });
    expect(parsed.model).toBe('opus');
    expect(parsed.permissions.allow).toEqual([
      'Read(README.md)',
      'Bash(npm run lint*)',
      'Bash(npm test*)',
    ]);
    expect(parsed.permissions.ask).toEqual(['Bash(git push*)']);
    expect(parsed.permissions.deny).toEqual(['Read(.env.local)', 'Read(.env*)']);
    expect(Object.keys(parsed.hooks)).toEqual(['UserPromptSubmit', 'PreToolUse']);

    // Now shrink managed permissions: remove Bash(npm run lint*) via staleSets
    const shrunk = mergeJsonSettingsFile({
      existingContent: merged,
      permissions: {
        allow: ['Bash(npm test*)'],
      },
      staleSets: new Map([
        ['permissions.allow', ['Bash(npm run lint*)']],
        ['permissions.ask', ['Bash(git push*)']],
        ['permissions.deny', ['Read(.env*)']],
      ]),
      staleHookKeys: ['PreToolUse'],
    });

    const shrunkParsed = JSON.parse(shrunk) as typeof parsed;
    expect(shrunkParsed.env).toEqual({ ANTHROPIC_MODEL: 'claude-sonnet-4-5', CUSTOM_FLAG: '1' });
    expect(shrunkParsed.model).toBe('opus');
    expect(shrunkParsed.permissions.allow).toEqual(['Read(README.md)', 'Bash(npm test*)']);
    expect(shrunkParsed.permissions.ask).toBeUndefined();
    expect(shrunkParsed.permissions.deny).toEqual(['Read(.env.local)']);
    expect(Object.keys(shrunkParsed.hooks)).toEqual(['UserPromptSubmit']);
  });

  it('removeManagedJsonSetItems removes only tracked items and preserves non-empty user settings files', async () => {
    const settingsPath = path.join(projectDir, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify(
        {
          env: { MY_VAR: 'keep' },
          permissions: {
            allow: ['Read(docs/**)', 'Bash(npm test*)'],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const res = await removeManagedJsonSetItems(
      settingsPath,
      'permissions.allow',
      ['Bash(npm test*)'],
      { projectPath: projectDir },
    );
    expect(res.action).toBe('updated');
    expect(res.removedItems).toEqual(['Bash(npm test*)']);

    const after = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as {
      env: Record<string, string>;
      permissions: { allow: string[] };
    };
    expect(after.env).toEqual({ MY_VAR: 'keep' });
    expect(after.permissions.allow).toEqual(['Read(docs/**)']);
  });

  it('syncProject, shrink, doctor drift check, and detach preserve user settings & ignore lines end-to-end', async () => {
    const profileDir = path.join(homeDir, 'hubs', 'default', 'profiles', 'base');
    await fs.mkdir(path.join(profileDir, 'rules'), { recursive: true });
    await fs.writeFile(path.join(profileDir, 'rules', '00-base.md'), '# Base Rule\n', 'utf8');
    await fs.writeFile(
      path.join(profileDir, 'profile.yaml'),
      [
        'version: 1',
        'id: base',
        'rules:',
        '  - 00-base.md',
        'settings:',
        '  permissions:',
        '    allow:',
        '      - "Bash(npm test*)"',
        '      - "Bash(npm run lint*)"',
        '    ask:',
        '      - "Bash(git push*)"',
        '    deny:',
        '      - "Read(.env*)"',
        '  hooks:',
        '    PreToolUse:',
        '      - matcher: Bash',
        'ignore:',
        '  - "secrets/**"',
        '  - "*.pem"',
        '',
      ].join('\n'),
      'utf8',
    );

    await fs.writeFile(
      path.join(homeDir, '.local', 'machine.yaml'),
      [
        'version: 1',
        'global_targets:',
        '  - claude',
        '  - cursor',
        '  - gemini',
        'projects:',
        '  demo:',
        `    path: ${JSON.stringify(projectDir)}`,
        '    hub: default',
        '    profile: base',
        '    targets:',
        '      - claude',
        '      - cursor',
        '      - gemini',
        '    git_exclude: false',
        '',
      ].join('\n'),
      'utf8',
    );

    // Pre-populate user handwritten .claude/settings.json, .claudeignore, and .cursorignore
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          env: { ANTHROPIC_API_KEY_HINT: 'user-env' },
          model: 'claude-opus-4-1',
          permissions: {
            allow: ['Read(README.md)'],
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, '.claudeignore'),
      '# User claudeignore\ndist/\n*.log\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, '.cursorignore'),
      '# User cursorignore\nnode_modules/\n',
      'utf8',
    );

    // 1. Sync
    const firstSync = await syncProject(homeDir, 'demo');
    expect(firstSync.dryRun).toBe(false);

    const claudeSettings = JSON.parse(
      await fs.readFile(path.join(projectDir, '.claude', 'settings.json'), 'utf8'),
    ) as {
      env: Record<string, string>;
      model: string;
      permissions: { allow: string[]; ask: string[]; deny: string[] };
      hooks: Record<string, unknown>;
    };
    expect(claudeSettings.env).toEqual({ ANTHROPIC_API_KEY_HINT: 'user-env' });
    expect(claudeSettings.model).toBe('claude-opus-4-1');
    expect(claudeSettings.permissions.allow).toEqual([
      'Read(README.md)',
      'Bash(npm test*)',
      'Bash(npm run lint*)',
    ]);
    expect(claudeSettings.permissions.ask).toEqual(['Bash(git push*)']);
    expect(claudeSettings.permissions.deny).toEqual(['Read(.env*)']);
    expect(claudeSettings.hooks).toHaveProperty('PreToolUse');

    const geminiSettings = JSON.parse(
      await fs.readFile(path.join(projectDir, '.gemini', 'settings.json'), 'utf8'),
    ) as { permissions: { allow: string[] } };
    expect(geminiSettings.permissions.allow).toEqual([
      'Bash(npm test*)',
      'Bash(npm run lint*)',
    ]);

    const claudeIgnore = await fs.readFile(path.join(projectDir, '.claudeignore'), 'utf8');
    expect(claudeIgnore).toContain('# User claudeignore\ndist/\n*.log');
    expect(claudeIgnore).toContain(IGNORE_BLOCK_START);
    expect(claudeIgnore).toContain('secrets/**\n*.pem');
    expect(claudeIgnore).toContain(IGNORE_BLOCK_END);

    const cursorIgnore = await fs.readFile(path.join(projectDir, '.cursorignore'), 'utf8');
    expect(cursorIgnore).toContain('# User cursorignore\nnode_modules/');
    expect(cursorIgnore).toContain(IGNORE_BLOCK_START);

    const fakeUserHome = path.join(tmpDir, 'user-home');
    // Doctor should report no settings/ignore drift right after sync
    const cleanDoctor = await runDoctor(homeDir, { project: 'demo', userHomeDir: fakeUserHome });
    expect(
      cleanDoctor.issues.filter((i) => i.code.startsWith('SETTINGS_') || i.code.startsWith('IGNORE_')),
    ).toEqual([]);

    // 2. Tamper settings & ignore -> Doctor detects drift
    await fs.writeFile(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_API_KEY_HINT: 'user-env' },
        model: 'claude-opus-4-1',
        permissions: { allow: ['Read(README.md)'] },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(projectDir, '.claudeignore'),
      `# User claudeignore\ndist/\n*.log\n${IGNORE_BLOCK_START}\ntampered\n${IGNORE_BLOCK_END}\n`,
      'utf8',
    );
    const driftDoctor = await runDoctor(homeDir, { project: 'demo', userHomeDir: fakeUserHome });
    expect(driftDoctor.issues.some((i) => i.code === 'SETTINGS_DRIFT')).toBe(true);
    expect(driftDoctor.issues.some((i) => i.code === 'IGNORE_DRIFT')).toBe(true);

    // Re-sync to restore, then shrink permissions in profile.yaml
    await syncProject(homeDir, 'demo', { force: true });
    await fs.writeFile(
      path.join(profileDir, 'profile.yaml'),
      [
        'version: 1',
        'id: base',
        'rules:',
        '  - 00-base.md',
        'settings:',
        '  permissions:',
        '    allow:',
        '      - "Bash(npm test*)"',
        'ignore:',
        '  - "secrets/**"',
        '',
      ].join('\n'),
      'utf8',
    );

    await syncProject(homeDir, 'demo');
    const shrunkClaude = JSON.parse(
      await fs.readFile(path.join(projectDir, '.claude', 'settings.json'), 'utf8'),
    ) as {
      env: Record<string, string>;
      model: string;
      permissions: { allow: string[]; ask?: string[]; deny?: string[] };
      hooks?: Record<string, unknown>;
    };
    expect(shrunkClaude.permissions.allow).toEqual(['Read(README.md)', 'Bash(npm test*)']);
    expect(shrunkClaude.permissions.ask).toBeUndefined();
    expect(shrunkClaude.permissions.deny).toBeUndefined();
    expect(shrunkClaude.hooks).toBeUndefined();

    // 3. Detach cleanup removes only managed entries and preserves user content
    await cleanProjectProjections(projectDir, ['claude', 'cursor', 'gemini'], undefined, {
      homeDir,
      projectName: 'demo',
    });

    const detachedClaude = JSON.parse(
      await fs.readFile(path.join(projectDir, '.claude', 'settings.json'), 'utf8'),
    ) as {
      env: Record<string, string>;
      model: string;
      permissions: { allow: string[] };
    };
    expect(detachedClaude.env).toEqual({ ANTHROPIC_API_KEY_HINT: 'user-env' });
    expect(detachedClaude.model).toBe('claude-opus-4-1');
    expect(detachedClaude.permissions.allow).toEqual(['Read(README.md)']);

    const detachedClaudeIgnore = await fs.readFile(path.join(projectDir, '.claudeignore'), 'utf8');
    expect(detachedClaudeIgnore).toContain('# User claudeignore\ndist/\n*.log');
    expect(detachedClaudeIgnore).not.toContain(IGNORE_BLOCK_START);

    const detachedCursorIgnore = await fs.readFile(path.join(projectDir, '.cursorignore'), 'utf8');
    expect(detachedCursorIgnore).toContain('# User cursorignore\nnode_modules/');
    expect(detachedCursorIgnore).not.toContain(IGNORE_BLOCK_START);
  });
});

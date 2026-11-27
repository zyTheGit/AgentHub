import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { buildCli } from '../../src/cli.js';
import { VERSION } from '../../src/version.js';

describe('CLI Version and Aliases', () => {
  it('VERSION matches package.json', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '../../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version: string };

    expect(VERSION).toBe(pkg.version);
    expect(VERSION).toBe('1.1.2');
  });

  it('supports version command and alias v', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const programVersion = buildCli();
    programVersion.exitOverride();
    await programVersion.parseAsync(['node', 'ahub', 'version']);
    expect(logSpy).toHaveBeenCalledWith(VERSION);

    logSpy.mockClear();

    const programV = buildCli();
    programV.exitOverride();
    await programV.parseAsync(['node', 'ahub', 'v']);
    expect(logSpy).toHaveBeenCalledWith(VERSION);

    logSpy.mockRestore();
  });

  it('supports -v, -V, and --version options', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // -v
    const programShortV = buildCli();
    programShortV.exitOverride();
    expect(() => programShortV.parse(['node', 'ahub', '-v'])).toThrow();

    // -V
    const programCapV = buildCli();
    programCapV.exitOverride();
    expect(() => programCapV.parse(['node', 'ahub', '-V'])).toThrow();
    expect(logSpy).toHaveBeenCalledWith(VERSION);

    // --version
    const programLong = buildCli();
    programLong.exitOverride();
    expect(() => programLong.parse(['node', 'ahub', '--version'])).toThrow();

    logSpy.mockRestore();
  });
});

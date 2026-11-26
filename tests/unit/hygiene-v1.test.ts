import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCli } from '../../src/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FORBIDDEN_TERM_RE = /离职|公司|企业|雇主|\bcompany\b/i;

async function collectFiles(dir: string, exts: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full, exts)));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe('v1.x repository hygiene, license & CLI alignment', () => {
  it('provides root MIT LICENSE and valid SemVer version in package.json', async () => {
    const license = await fs.readFile(path.join(ROOT, 'LICENSE'), 'utf8');
    expect(license).toContain('MIT License');

    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
      license: string;
    };
    expect(pkg.license).toBe('MIT');
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it('contains zero forbidden non-neutral terms across src/, tests/, README.md, and docs/PRD.md', async () => {
    const files = [
      ...(await collectFiles(path.join(ROOT, 'src'), ['.ts'])),
      ...(await collectFiles(path.join(ROOT, 'tests'), ['.ts'])),
      path.join(ROOT, 'README.md'),
      path.join(ROOT, 'docs', 'PRD.md'),
    ];
    const violations: string[] = [];
    for (const file of files) {
      if (file.endsWith('hygiene-v1.test.ts')) {
        continue;
      }
      const content = await fs.readFile(file, 'utf8');
      const m = FORBIDDEN_TERM_RE.exec(content);
      if (m) {
        violations.push(`${path.relative(ROOT, file)} matched "${m[0]}"`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('aligns README.md command list with registered CLI commands', async () => {
    const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
    const registered = new Set(buildCli().commands.map((c) => c.name()));
    for (const cmd of ['init', 'adopt', 'sync', 'diff', 'revert', 'doctor', 'detach']) {
      expect(registered.has(cmd)).toBe(true);
      expect(readme).toContain(`ahub ${cmd}`);
    }
  });
});

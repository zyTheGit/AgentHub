import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

declare const __AHUB_VERSION__: string | undefined;

function resolveVersion(): string {
  if (typeof __AHUB_VERSION__ !== 'undefined' && __AHUB_VERSION__) {
    return __AHUB_VERSION__;
  }
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, '../package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
    if (pkg.version) {
      return pkg.version;
    }
  } catch {
    // 忽略读取异常，回退默认版本
  }
  return '0.2.2';
}

export const VERSION = resolveVersion();

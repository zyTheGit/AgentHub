/**
 * 源码文件体积卡口：src/ 下任一 .ts 文件不得超过 MAX_LINES 行。
 *
 * 用法：node scripts/check-file-size.mjs [--max N | --max=N] [--report [N]]
 * 退出码：0 = 全部合规（可能带 warn）；1 = 有超标文件（打印清单与行数）。
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_LINES = 500;
const WARN_RATIO = 0.9;
const DEFAULT_REPORT_TOP_N = 10;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = path.join(repoRoot, 'src');

function parseMaxLines(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const matched = /^--max(?:=(.*))?$/.exec(argv[i]);
    if (matched === null) {
      continue;
    }
    return Number.parseInt(matched[1] ?? argv[i + 1], 10);
  }
  return DEFAULT_MAX_LINES;
}

const maxLines = parseMaxLines(process.argv);
if (!Number.isInteger(maxLines) || maxLines <= 0) {
  console.error('check-file-size: --max 需要正整数');
  process.exit(1);
}

function parseReportTopN(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const matched = /^--report(?:=(.*))?$/.exec(argv[i]);
    if (matched === null) {
      continue;
    }
    const parsed = Number.parseInt(matched[1] ?? argv[i + 1], 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_REPORT_TOP_N;
  }
  return null;
}

const reportTopN = parseReportTopN(process.argv);
const warnLines = Math.ceil(maxLines * WARN_RATIO);

function flagOf(lines) {
  if (lines > maxLines) {
    return '  <- 超标';
  }
  if (lines >= warnLines) {
    return '  <- 接近上限';
  }
  return '';
}

async function collectTsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

function lineCountOf(content) {
  const lines = content.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

const files = await collectTsFiles(srcRoot);
const measured = [];
for (const file of files) {
  measured.push({
    file: path.relative(repoRoot, file),
    lines: lineCountOf(await readFile(file, 'utf8')),
  });
}
measured.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));

if (reportTopN !== null) {
  console.log(`check-file-size: 行数 Top ${reportTopN}（上限 ${maxLines}，预警线 ${warnLines}）`);
  for (const { file, lines } of measured.slice(0, reportTopN)) {
    console.log(`  ${String(lines).padStart(4)} 行  ${file}${flagOf(lines)}`);
  }
}

const offenders = measured.filter((entry) => entry.lines > maxLines);

if (offenders.length > 0) {
  console.error(`check-file-size: ${offenders.length} 个文件超过 ${maxLines} 行上限：`);
  for (const { file, lines } of offenders) {
    console.error(`  ${lines} 行  ${file}`);
  }
  console.error('按职责拆成多个模块（保持导出面不变），不要靠删注释凑行数。');
  process.exit(1);
}

const nearLimit = measured.filter((entry) => entry.lines >= warnLines);
if (nearLimit.length > 0) {
  console.warn(`check-file-size: ${nearLimit.length} 个文件接近上限（>= ${warnLines} 行）：`);
  for (const { file, lines } of nearLimit) {
    console.warn(`  ${lines} 行  ${file}`);
  }
}

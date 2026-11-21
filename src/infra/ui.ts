/**
 * 轻量控制台 UI / 日志输出工具
 */

const isColorSupported = Boolean(
  process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb',
);

const colors = {
  reset: '\u001B[0m',
  bold: '\u001B[1m',
  dim: '\u001B[2m',
  red: '\u001B[31m',
  green: '\u001B[32m',
  yellow: '\u001B[33m',
  cyan: '\u001B[36m',
} as const;

function colorize(color: keyof typeof colors, text: string): string {
  if (!isColorSupported) {
    return text;
  }
  return `${colors[color]}${text}${colors.reset}`;
}

export function info(msg: string): void {
  console.log(`${colorize('cyan', '[INFO]')} ${msg}`);
}

export function ok(msg: string): void {
  console.log(`${colorize('green', '[OK  ]')} ${msg}`);
}

export function warn(msg: string): void {
  console.warn(`${colorize('yellow', '[WARN]')} ${msg}`);
}

export function err(msg: string): void {
  console.error(`${colorize('red', '[ERR ]')} ${msg}`);
}

export const ui = {
  info,
  ok,
  warn,
  err,
};

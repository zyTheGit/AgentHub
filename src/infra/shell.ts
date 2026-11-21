/**
 * 子进程执行原语
 */
import { execFile } from 'node:child_process';

export interface ProcessResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunProcessOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

interface ExecError extends Error {
  code?: unknown;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

function resolveExitCode(err: ExecError): number {
  if (typeof err.code === 'number') {
    return err.code;
  }
  if (err.killed || err.signal) {
    return 124;
  }
  return 127;
}

/**
 * 执行子进程并返回结构化输出，非零退出码不抛异常而是返回到 result.code 中
 */
export function runProcess(
  cmd: string,
  args: readonly string[] = [],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as ExecError;
          resolve({
            code: resolveExitCode(e),
            stdout: stdout ?? '',
            stderr: stderr ?? e.message ?? '',
          });
          return;
        }
        resolve({
          code: 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        });
      },
    );
  });
}

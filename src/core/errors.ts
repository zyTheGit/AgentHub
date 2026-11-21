/**
 * AgentHub 错误体系与退出码
 */

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  CONFLICT: 3,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface AgentHubErrorOptions {
  /** 修复建议 */
  readonly hint?: string;
  /** 诊断或结构化上下文 */
  readonly details?: unknown;
}

export class AgentHubError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly hint: string | undefined;
  readonly details: unknown;

  constructor(
    code: string,
    message: string,
    exitCode: number = EXIT_CODES.ERROR,
    options: AgentHubErrorOptions = {},
  ) {
    super(message);
    this.name = 'AgentHubError';
    this.code = code;
    this.exitCode = exitCode;
    this.hint = options.hint;
    this.details = options.details;
  }
}

/**
 * 敏感凭据与内网信息脱敏引擎（融合 EvoKit redact）。
 * 所有收割与手动录入的经验文本必须先经 redactText() 处理后再落盘。
 */

const REDACTED = '[REDACTED]';

export interface RedactRule {
  readonly name: string;
  readonly pattern: RegExp;
}

export interface RedactResult {
  readonly text: string;
  readonly redactedCount: number;
}

/** 默认脱敏规则（按顺序执行，前一条的替换结果作为后一条输入）。 */
export const DEFAULT_REDACT_RULES: readonly RedactRule[] = [
  {
    name: 'private-key-block',
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    name: 'openai-key',
    pattern: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{8,}/g,
  },
  {
    name: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  {
    name: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{20,}/g,
  },
  {
    name: 'aws-key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    name: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  {
    name: 'auth-header',
    pattern: /\bauthorization\s*[:=]\s*(?!\[REDACTED\])[^,\r\n"']+/gi,
  },
  {
    name: 'jdbc-url',
    pattern: /\bjdbc:(?:mysql|postgres(?:ql)?)\s*:\s*\/\/[^\s'"<>]+/gi,
  },
  {
    name: 'db-credential-url',
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/@]+@[^\s'"<>]+/gi,
  },
  {
    name: 'secret-kv',
    pattern:
      /(?<![A-Za-z])(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\s*[:=]\s*["'`]?(?!\[REDACTED\])[^\s"',;)}\]]+/gi,
  },
  {
    name: 'private-ip',
    pattern:
      /(?<![\d.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2}(?::\d{1,5})?(?![\d.])/g,
  },
];

function compileExtraRules(extraPatterns: readonly string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const raw of extraPatterns) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      continue;
    }
    try {
      compiled.push(new RegExp(raw, 'g'));
    } catch {
      // 无效自定义正则静默跳过，避免中断收割流程
    }
  }
  return compiled;
}

/**
 * 对文本执行强力脱敏，返回脱敏后文本及命中替换次数。
 * 支持传入额外自定义正则字符串数组。
 */
export function redactText(text: string, extraPatterns: readonly string[] = []): RedactResult {
  if (text === '') {
    return { text: '', redactedCount: 0 };
  }

  const patterns: RegExp[] = DEFAULT_REDACT_RULES.map(
    (rule) => new RegExp(rule.pattern.source, rule.pattern.flags),
  );
  patterns.push(...compileExtraRules(extraPatterns));

  let output = text;
  let redactedCount = 0;

  for (const re of patterns) {
    const matches = output.match(re);
    if (matches && matches.length > 0) {
      redactedCount += matches.length;
      output = output.replace(re, REDACTED);
    }
  }

  return { text: output, redactedCount };
}

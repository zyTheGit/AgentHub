import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import {
  CONTEXT_BYTE_ERROR_LIMIT,
  CONTEXT_BYTE_WARN_LIMIT,
  CONTEXT_TOKEN_HIGH_WARN_LIMIT,
  CONTEXT_TOKEN_WARN_LIMIT,
  estimateRuleTokens,
} from './checks-budget.js';
import { PRIVATE_IP_RE, isSecretFileName, walkFiles } from './checks-isolation.js';
import type { DoctorIssue } from './checks.js';
import { MARKER_END, MARKER_START } from '../markers.js';
import { normalizeHubPath } from '../sot/home.js';

const ROOT_DOC_NAMES = ['AGENTS.md', 'CLAUDE.md', 'README.md'] as const;
// 仅匹配显式 `<pm> run <script>` 调用；`pnpm install/add/exec/dlx` 等内置子命令不是脚本引用。
const SCRIPT_RE = /(?:npm|yarn|pnpm)\s+run\s+([a-zA-Z0-9_\-:]+)/g;

interface AuditDoc {
  readonly rel: string;
  readonly content: string;
}

async function collectAuditDocs(projectDir: string): Promise<AuditDoc[]> {
  const out: AuditDoc[] = [];
  for (const name of ROOT_DOC_NAMES) {
    const content = await readTextIfExists(path.join(projectDir, name));
    if (content !== undefined) {
      out.push({ rel: name, content });
    }
  }
  for (const absPath of await walkFiles(path.join(projectDir, 'docs'), (name) =>
    name.endsWith('.md'),
  )) {
    const content = await readTextIfExists(absPath);
    if (content !== undefined) {
      const rel = path.relative(projectDir, absPath).replaceAll('\\', '/');
      out.push({ rel, content });
    }
  }
  return out;
}

async function auditDefinedScripts(
  projectDir: string,
  docs: readonly AuditDoc[],
  issues: DoctorIssue[],
): Promise<void> {
  const pkgRaw = await readTextIfExists(path.join(projectDir, 'package.json'));
  if (!pkgRaw) {
    return;
  }
  let defined: Record<string, string> = {};
  try {
    const parsed = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
    defined = parsed.scripts ?? {};
  } catch {
    issues.push({
      level: 'error',
      code: 'CI_PACKAGE_JSON_INVALID',
      message: '仓库 package.json 解析失败',
      hint: '请修正 package.json 的 JSON 语法',
    });
    return;
  }
  const checked = new Set<string>();
  for (const doc of docs) {
    SCRIPT_RE.lastIndex = 0;
    let match: RegExpExecArray | null = SCRIPT_RE.exec(doc.content);
    while (match !== null) {
      const script = match[1];
      if (script && !checked.has(script)) {
        checked.add(script);
        if (!defined[script]) {
          issues.push({
            level: 'error',
            code: 'CI_BROKEN_NPM_SCRIPT',
            message: `文档 ${doc.rel} 引用了未在 package.json 中定义的脚本 "${script}"`,
            hint: `请在 package.json scripts 中添加 "${script}"，或修改文档中的命令引用`,
          });
        }
      }
      match = SCRIPT_RE.exec(doc.content);
    }
  }
}

function auditAgentDocBudget(doc: AuditDoc, issues: DoctorIssue[]): void {
  const bytes = Buffer.byteLength(doc.content, 'utf8');
  if (bytes > CONTEXT_BYTE_ERROR_LIMIT) {
    issues.push({
      level: 'error',
      code: 'CI_CONTEXT_BYTE_LIMIT_EXCEEDED',
      message: `${doc.rel} 体积 (${bytes} bytes) 超过 ${CONTEXT_BYTE_ERROR_LIMIT} bytes 硬上限`,
      hint: '请精简该文档或将细节拆到独立参考文件',
    });
  } else if (bytes > CONTEXT_BYTE_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CI_CONTEXT_BYTE_LIMIT_WARN',
      message: `${doc.rel} 体积 (${bytes} bytes) 接近上限`,
    });
  }
  const tokens = estimateRuleTokens(doc.content);
  if (tokens > CONTEXT_TOKEN_HIGH_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CI_CONTEXT_TOKEN_HIGH_WARN',
      message: `${doc.rel} 估算 Token (~${tokens}) 超过 ${CONTEXT_TOKEN_HIGH_WARN_LIMIT}`,
    });
  } else if (tokens > CONTEXT_TOKEN_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CI_CONTEXT_TOKEN_WARN',
      message: `${doc.rel} 估算 Token (~${tokens}) 超过 ${CONTEXT_TOKEN_WARN_LIMIT}`,
    });
  }
  const hasStart = doc.content.includes(MARKER_START);
  const hasEnd = doc.content.includes(MARKER_END);
  if (hasStart !== hasEnd) {
    issues.push({
      level: 'error',
      code: 'CI_MANAGED_BLOCK_UNBALANCED',
      message: `${doc.rel} 的 AGENTHUB 托管标记不成对（缺少 BEGIN 或 END）`,
      hint: '请补全托管标记，或运行 "ahub sync --local" 重新生成',
    });
  }
}

/**
 * 未纳管仓库（`doctor --ci` 下无 `.agenthub/config.yaml`）的轻量门禁：
 * 不因缺少配置而报错，但仍执行敏感凭据、内网地址、npm 脚本引用与上下文预算审计，
 * 并校验仓库根 Agent 文档的托管标记结构完整性。
 */
export async function checkCiUnmanagedRepo(projectDir: string): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [
    {
      level: 'info',
      code: 'CI_REPO_LOCAL_CONFIG_ABSENT',
      message: '当前仓库未包含 .agenthub/config.yaml，已进入轻量审计模式（仅执行通用工作区门禁）',
      hint: '如需完整托管块/清单漂移校验，请运行 "ahub init" 并提交 .agenthub/ 配置与 manifest',
    },
  ];

  for (const secretPath of await walkFiles(projectDir, (_full, name) =>
    isSecretFileName(name),
  )) {
    issues.push({
      level: 'error',
      code: 'CI_SECRET_FILE',
      message: `仓库包含禁止入库的敏感凭据文件: ${normalizeHubPath(secretPath)}`,
      hint: `请移除该文件并改用 \${ENV_VAR} 环境变量引用`,
    });
  }

  const docs = await collectAuditDocs(projectDir);
  for (const doc of docs) {
    const ipMatch = PRIVATE_IP_RE.exec(doc.content);
    if (ipMatch) {
      issues.push({
        level: 'warn',
        code: 'CI_PRIVATE_IP_LEAK',
        message: `仓库文档 ${doc.rel} 命中未脱敏内网地址: ${ipMatch[0]}`,
        hint: `共享配置严禁混入内网 IP，请脱敏或改用 \${ENV_VAR} 占位符`,
      });
    }
  }
  await auditDefinedScripts(projectDir, docs, issues);
  for (const doc of docs) {
    if (doc.rel === 'AGENTS.md' || doc.rel === 'CLAUDE.md') {
      auditAgentDocBudget(doc, issues);
    }
  }
  return issues;
}

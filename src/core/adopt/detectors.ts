import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { normalizeLf, readTextIfExists } from '../../infra/fsutil.js';
import type { McpServerConfig, TargetId } from '../../schema/index.js';
import { extractManagedBlock } from '../markers.js';

export type AdoptSourceKind = 'auto' | 'agents' | 'ruler' | 'rulesync';

export interface MarkdownSection {
  readonly id: string;
  readonly heading: string;
  readonly content: string;
  readonly rawBlock: string;
}

export interface DetectedRuleItem {
  readonly id: string;
  readonly sourceFile: string;
  readonly fileName: string;
  readonly title: string;
  readonly content: string;
  readonly sectionId?: string;
}

export interface DetectedMcpItem {
  readonly name: string;
  readonly sourceFile: string;
  readonly config: McpServerConfig;
}

export interface DetectedPermissionItem {
  readonly id: string;
  readonly category: 'allow' | 'ask' | 'deny';
  readonly rule: string;
}

export interface HandwrittenAgentsInfo {
  readonly filePath: string;
  readonly preamble: string;
  readonly sections: MarkdownSection[];
  readonly hadManagedBlock: boolean;
  readonly existingBefore: string;
}

export interface AdoptScanResult {
  readonly projectDir: string;
  readonly detectedSources: string[];
  readonly detectedTargets: TargetId[];
  readonly rules: DetectedRuleItem[];
  readonly mcpServers: DetectedMcpItem[];
  readonly permissions: DetectedPermissionItem[];
  readonly ignorePatterns: string[];
  readonly handwrittenAgents?: HandwrittenAgentsInfo;
}

function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function safeParseJsonc(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw || raw.trim() === '') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(stripJsoncComments(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed jsonc
  }
  return undefined;
}

function slugifyHeading(text: string, fallbackIndex: number): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/[^a-z0-9-]+/g, '');
  return slug || `section-${fallbackIndex}`;
}

export function splitMarkdownSections(raw: string): {
  preamble: string;
  sections: MarkdownSection[];
} {
  const normalized = normalizeLf(raw);
  const lines = normalized.split('\n');
  const preambleLines: string[] = [];
  const sections: MarkdownSection[] = [];
  let currentHeading: string | undefined;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentHeading === undefined) {
      return;
    }
    const rawBlock = currentLines.join('\n').trimEnd();
    const content = currentLines.slice(1).join('\n').trim();
    const idx = sections.length + 1;
    sections.push({
      id: `agents-sec-${idx}`,
      heading: currentHeading,
      content: content || currentHeading,
      rawBlock,
    });
  };

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const heading = h2?.[1];
    if (heading) {
      flush();
      currentHeading = heading;
      currentLines = [line];
    } else if (currentHeading !== undefined) {
      currentLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  flush();

  return {
    preamble: preambleLines.join('\n').trimEnd(),
    sections,
  };
}

function toMcpServerConfig(raw: unknown): McpServerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const command = typeof obj.command === 'string' ? obj.command : undefined;
  const url = typeof obj.url === 'string' ? obj.url : undefined;
  if (!command && !url) {
    return undefined;
  }
  const args = Array.isArray(obj.args)
    ? obj.args.filter((a): a is string => typeof a === 'string')
    : undefined;
  const env =
    obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
      ? Object.fromEntries(
          Object.entries(obj.env as Record<string, unknown>).filter(
            (e): e is [string, string] => typeof e[1] === 'string',
          ),
        )
      : undefined;
  return {
    enabled: true,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(url ? { url } : {}),
    ...(env ? { env } : {}),
  };
}

function collectMcpFromObject(
  obj: Record<string, unknown> | undefined,
  sourceFile: string,
  out: Map<string, DetectedMcpItem>,
): void {
  if (!obj) {
    return;
  }
  const map =
    (obj.mcpServers as Record<string, unknown> | undefined) ??
    (obj.servers as Record<string, unknown> | undefined) ??
    (obj.mcp as Record<string, unknown> | undefined);
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return;
  }
  for (const [name, rawCfg] of Object.entries(map)) {
    const cfg = toMcpServerConfig(rawCfg);
    if (cfg) {
      out.set(name, { name, sourceFile, config: cfg });
    }
  }
}

async function listMdFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && (e.name.endsWith('.md') || e.name.endsWith('.mdc')))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function scanAdoptCandidates(
  projectDir: string,
  from: AdoptSourceKind = 'auto',
): Promise<AdoptScanResult> {
  const absProject = path.resolve(projectDir);
  const detectedSources: string[] = [];
  const targetSet = new Set<TargetId>();
  const rules: DetectedRuleItem[] = [];
  const mcpMap = new Map<string, DetectedMcpItem>();
  const permissions: DetectedPermissionItem[] = [];
  const ignoreSet = new Set<string>();
  let handwrittenAgents: HandwrittenAgentsInfo | undefined;

  const useRuler =
    from === 'ruler' || (from === 'auto' && existsSync(path.join(absProject, '.ruler')));
  const useRulesync =
    from === 'rulesync' || (from === 'auto' && existsSync(path.join(absProject, '.rulesync')));
  const useAgents = from === 'agents' || from === 'auto';

  if (useRuler && existsSync(path.join(absProject, '.ruler'))) {
    detectedSources.push('ruler');
    const rulerDir = path.join(absProject, '.ruler');
    const rulerToml = await readTextIfExists(path.join(rulerDir, 'ruler.toml'));
    if (rulerToml) {
      const m = /default_agents\s*=\s*\[([\s\S]*?)\]/.exec(rulerToml);
      const rawAgents = m?.[1];
      if (rawAgents) {
        for (const item of rawAgents.split(',')) {
          const cleaned = item.trim().replace(/^['"]|['"]$/g, '');
          if (cleaned) {
            targetSet.add(cleaned);
          }
        }
      }
    }
    for (const fname of await listMdFiles(rulerDir)) {
      const content = await readTextIfExists(path.join(rulerDir, fname));
      if (content?.trim()) {
        rules.push({
          id: `ruler:${fname}`,
          sourceFile: `.ruler/${fname}`,
          fileName: fname.endsWith('.md') ? fname : `${fname}.md`,
          title: fname.replace(/\.md$/i, ''),
          content: normalizeLf(content).trimEnd(),
        });
      }
    }
    const rulerMcp = safeParseJsonc(await readTextIfExists(path.join(rulerDir, 'mcp.json')));
    collectMcpFromObject(rulerMcp, '.ruler/mcp.json', mcpMap);
  }

  if (useRulesync && existsSync(path.join(absProject, '.rulesync'))) {
    detectedSources.push('rulesync');
    const rsDir = path.join(absProject, '.rulesync');
    for (const fname of await listMdFiles(path.join(rsDir, 'rules'))) {
      const content = await readTextIfExists(path.join(rsDir, 'rules', fname));
      if (content?.trim()) {
        rules.push({
          id: `rulesync:${fname}`,
          sourceFile: `.rulesync/rules/${fname}`,
          fileName: fname,
          title: fname.replace(/\.md$/i, ''),
          content: normalizeLf(content).trimEnd(),
        });
      }
    }
    for (const mcpName of ['mcp.jsonc', 'mcp.json']) {
      const parsed = safeParseJsonc(await readTextIfExists(path.join(rsDir, mcpName)));
      if (parsed) {
        collectMcpFromObject(parsed, `.rulesync/${mcpName}`, mcpMap);
      }
    }
    for (const permName of ['permissions.jsonc', 'permissions.json']) {
      const parsed = safeParseJsonc(await readTextIfExists(path.join(rsDir, permName)));
      if (parsed) {
        for (const cat of ['allow', 'ask', 'deny'] as const) {
          const arr = parsed[cat];
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (typeof item === 'string' && item.trim()) {
                permissions.push({ id: `perm:${cat}:${item}`, category: cat, rule: item });
              }
            }
          }
        }
      }
    }
    const rsIgnore = await readTextIfExists(path.join(rsDir, '.aiignore'));
    if (rsIgnore) {
      for (const line of normalizeLf(rsIgnore).split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          ignoreSet.add(trimmed);
        }
      }
    }
  }

  if (useAgents) {
    const agentsPath = path.join(absProject, 'AGENTS.md');
    const agentsRaw = await readTextIfExists(agentsPath);
    if (agentsRaw?.trim()) {
      detectedSources.push('AGENTS.md');
      targetSet.add('agy');
      const block = extractManagedBlock(agentsRaw);
      const outside = block.found
        ? [block.before.trimEnd(), block.after.trimStart()].filter(Boolean).join('\n\n')
        : agentsRaw;
      const { preamble, sections } = splitMarkdownSections(outside);
      handwrittenAgents = {
        filePath: agentsPath,
        preamble,
        sections,
        hadManagedBlock: block.found,
        existingBefore: agentsRaw,
      };
      if (sections.length > 0) {
        for (let i = 0; i < sections.length; i += 1) {
          const sec = sections[i];
          if (!sec) {
            continue;
          }
          const slug = slugifyHeading(sec.heading, i + 1);
          rules.push({
            id: sec.id,
            sourceFile: 'AGENTS.md',
            fileName: `${String(i + 1).padStart(2, '0')}-${slug}.md`,
            title: `AGENTS.md ## ${sec.heading}`,
            content: `## ${sec.heading}\n\n${sec.content}`,
            sectionId: sec.id,
          });
        }
      } else if (preamble.trim()) {
        rules.push({
          id: 'agents-preamble',
          sourceFile: 'AGENTS.md',
          fileName: '00-project-rules.md',
          title: 'AGENTS.md (全量正文)',
          content: preamble.trim(),
        });
      }
    }

    const claudePath = path.join(absProject, 'CLAUDE.md');
    if (existsSync(claudePath)) {
      targetSet.add('claude');
    }

    const cursorRulesDir = path.join(absProject, '.cursor', 'rules');
    for (const fname of await listMdFiles(cursorRulesDir)) {
      targetSet.add('cursor');
      const content = await readTextIfExists(path.join(cursorRulesDir, fname));
      if (content?.trim()) {
        detectedSources.push(`.cursor/rules/${fname}`);
        const mdName = fname.replace(/\.mdc$/i, '.md');
        rules.push({
          id: `cursor:${fname}`,
          sourceFile: `.cursor/rules/${fname}`,
          fileName: mdName,
          title: `.cursor/rules/${fname}`,
          content: normalizeLf(content).trimEnd(),
        });
      }
    }

    const mcpJson = safeParseJsonc(await readTextIfExists(path.join(absProject, '.mcp.json')));
    if (mcpJson) {
      detectedSources.push('.mcp.json');
      collectMcpFromObject(mcpJson, '.mcp.json', mcpMap);
    }

    const claudeSettings = safeParseJsonc(
      await readTextIfExists(path.join(absProject, '.claude', 'settings.json')),
    );
    if (claudeSettings) {
      targetSet.add('claude');
      detectedSources.push('.claude/settings.json');
      const perms = claudeSettings.permissions as Record<string, unknown> | undefined;
      if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
        for (const cat of ['allow', 'ask', 'deny'] as const) {
          const arr = perms[cat];
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (typeof item === 'string' && item.trim()) {
                permissions.push({ id: `perm:${cat}:${item}`, category: cat, rule: item });
              }
            }
          }
        }
      }
    }
  }

  if (targetSet.size === 0) {
    targetSet.add('claude');
    targetSet.add('agy');
    targetSet.add('cursor');
  }

  return {
    projectDir: absProject,
    detectedSources: Array.from(new Set(detectedSources)),
    detectedTargets: Array.from(targetSet),
    rules,
    mcpServers: Array.from(mcpMap.values()),
    permissions,
    ignorePatterns: Array.from(ignoreSet),
    ...(handwrittenAgents ? { handwrittenAgents } : {}),
  };
}

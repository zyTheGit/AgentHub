import path from 'node:path';
import type { CustomTargetDefinition, TargetId } from '../../schema/index.js';
import type { ResolvedProjectConfig, RuleSegment } from '../sot/resolver.js';
import type { ProjectedFile } from './types.js';

function sanitizeRuleFileName(seq: number, rawName: string): string {
  const prefix = String(seq).padStart(2, '0');
  const base = rawName
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const safeBase = base === '' ? 'rule' : base;
  return `${prefix}-${safeBase}.md`;
}

function buildAgentsMarkdownBody(resolved: ResolvedProjectConfig): string {
  const lines: string[] = [
    `# AgentHub Managed Rules (${resolved.projectName})`,
    '',
    `- Hub: \`${resolved.hub}\``,
    `- Profile: \`${resolved.profile}\``,
  ];

  if (resolved.skills.length > 0) {
    lines.push(`- Skills: ${resolved.skills.map((s) => `\`${s.name}\``).join(', ')}`);
  }

  for (const seg of resolved.ruleSegments) {
    lines.push('');
    lines.push(`## [${seg.layer}] ${seg.name} (${seg.source})`);
    lines.push('');
    lines.push(seg.content);
  }

  return lines.join('\n');
}

function formatRuleFileContent(seg: RuleSegment): string {
  return `<!-- Source: ${seg.layer}:${seg.source}/${seg.name} -->\n\n${seg.content}\n`;
}

function buildTraeProjectRulesBody(
  resolved: ResolvedProjectConfig,
  ruleFileNames: string[],
): string {
  const lines: string[] = [
    `# Project Rules (${resolved.projectName})`,
    '',
    'See `AGENTS.md` for the unified project specification.',
  ];

  if (ruleFileNames.length > 0) {
    lines.push('', '## Modular Rules');
    for (const fileName of ruleFileNames) {
      lines.push(`- \`.trae/rules/${fileName}\``);
    }
  }

  if (resolved.skills.length > 0) {
    lines.push('', '## Available Skills');
    for (const skill of resolved.skills) {
      lines.push(`- \`${skill.name}\``);
    }
  }

  return lines.join('\n');
}

function pushModularRules(
  out: ProjectedFile[],
  projectPath: string,
  target: TargetId,
  relDir: string,
  segments: RuleSegment[],
): string[] {
  const fileNames: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const fileName = sanitizeRuleFileName(i + 1, seg.name);
    const relativePath = `${relDir}/${fileName}`;
    fileNames.push(fileName);
    out.push({
      filePath: path.join(projectPath, relativePath),
      relativePath,
      strategy: 'overwrite',
      content: formatRuleFileContent(seg),
      target,
    });
  }
  return fileNames;
}

/**
 * 根据三层合并后的项目配置，生成各目标端规则与角色投影文件清单。
 */
export function buildProjectFiles(
  resolved: ResolvedProjectConfig,
  customTargets?: Record<string, CustomTargetDefinition>,
): ProjectedFile[] {
  const files: ProjectedFile[] = [];
  const targetSet = new Set<string>(resolved.targets);

  // 1. 共享主规则文件 AGENTS.md（含 <!-- BEGIN AGENTHUB --> 托管块）
  const agentsBody = buildAgentsMarkdownBody(resolved);
  files.push({
    filePath: path.join(resolved.projectPath, 'AGENTS.md'),
    relativePath: 'AGENTS.md',
    strategy: 'managed-block',
    content: agentsBody,
    target: 'shared',
  });

  // 2. Claude Code: CLAUDE.md 薄壳 (@AGENTS.md) + .claude/rules/<seq>-<name>.md
  if (targetSet.has('claude')) {
    files.push({
      filePath: path.join(resolved.projectPath, 'CLAUDE.md'),
      relativePath: 'CLAUDE.md',
      strategy: 'managed-block',
      content: '@AGENTS.md',
      target: 'claude',
    });
    pushModularRules(files, resolved.projectPath, 'claude', '.claude/rules', resolved.ruleSegments);
  }

  // 3. Antigravity (agy): .agents/rules/<seq>-<name>.md
  if (targetSet.has('agy')) {
    pushModularRules(files, resolved.projectPath, 'agy', '.agents/rules', resolved.ruleSegments);
  }

  // 4. Qoder: .qoder/rules/<seq>-<name>.md + .qoder/agents/<name>.md
  if (targetSet.has('qoder')) {
    pushModularRules(files, resolved.projectPath, 'qoder', '.qoder/rules', resolved.ruleSegments);
    for (const agent of resolved.agents) {
      const fileName = agent.name.endsWith('.md') ? agent.name : `${agent.name}.md`;
      const relativePath = `.qoder/agents/${fileName}`;
      files.push({
        filePath: path.join(resolved.projectPath, relativePath),
        relativePath,
        strategy: 'overwrite',
        content: `${agent.content}\n`,
        target: 'qoder',
      });
    }
  }

  // 5. Trae: .trae/rules/project_rules.md + .trae/rules/<seq>-<name>.md
  if (targetSet.has('trae')) {
    const ruleFileNames = pushModularRules(
      files,
      resolved.projectPath,
      'trae',
      '.trae/rules',
      resolved.ruleSegments,
    );
    const projectRulesRel = '.trae/rules/project_rules.md';
    files.push({
      filePath: path.join(resolved.projectPath, projectRulesRel),
      relativePath: projectRulesRel,
      strategy: 'managed-block',
      content: buildTraeProjectRulesBody(resolved, ruleFileNames),
      target: 'trae',
    });
  }

  // 6. 声明式自定义 Target (custom-targets.yaml) 免编译投影支持
  if (customTargets) {
    for (const [targetName, def] of Object.entries(customTargets)) {
      if (!targetSet.has(targetName)) {
        continue;
      }
      if (def.rules?.single_file) {
        files.push({
          filePath: path.join(resolved.projectPath, def.rules.single_file),
          relativePath: def.rules.single_file,
          strategy: 'managed-block',
          content: agentsBody,
          target: targetName,
        });
      }
      if (def.rules?.dir) {
        const ext = def.rules.ext || '.md';
        let seq = 1;
        for (const seg of resolved.ruleSegments) {
          const fileName = `${String(seq).padStart(2, '0')}-${seg.name.replace(/\.md$/i, '')}${ext}`;
          const rel = path.join(def.rules.dir, fileName).replace(/\\/g, '/');
          files.push({
            filePath: path.join(resolved.projectPath, rel),
            relativePath: rel,
            strategy: 'overwrite',
            content: formatRuleFileContent(seg),
            target: targetName,
          });
          seq++;
        }
      }
    }
  }

  return files;
}

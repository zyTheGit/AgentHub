import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { ensureDir, writeTextAtomic } from '../../infra/fsutil.js';
import type { BundleSettings, McpServerConfig, TargetId } from '../../schema/index.js';
import { getRepoLocalPaths, hasRepoLocalConfig } from '../sot/local-resolver.js';
import { syncLocalProject } from '../sync/local-sync.js';
import { SnapshotRecorder } from '../sync/snapshot.js';
import type { AdoptScanResult, AdoptSourceKind } from './detectors.js';
import { scanAdoptCandidates } from './detectors.js';

export interface AdoptOptions {
  readonly from?: AdoptSourceKind;
  readonly snapshotHomeDir?: string;
  readonly selectedRuleIds?: readonly string[];
  readonly selectedMcpNames?: readonly string[];
  readonly selectedPermissionIds?: readonly string[];
  readonly targets?: readonly TargetId[];
}

export interface AdoptReport {
  readonly projectDir: string;
  readonly adoptedRules: string[];
  readonly adoptedMcp: string[];
  readonly adoptedPermissionsCount: number;
  readonly preservedAgentsSections: number;
  readonly txId?: string;
}

export async function executeAdopt(
  projectDir: string,
  scan: AdoptScanResult,
  opts: AdoptOptions = {},
): Promise<AdoptReport> {
  const absProject = path.resolve(projectDir);
  const localPaths = getRepoLocalPaths(absProject);
  const snapshotHome = opts.snapshotHomeDir ?? localPaths.configDir;
  const recorder = new SnapshotRecorder(snapshotHome, 'adopt', {
    scope: 'project',
    projectName: path.basename(absProject),
  });

  const ruleSet = opts.selectedRuleIds ? new Set(opts.selectedRuleIds) : undefined;
  const mcpSet = opts.selectedMcpNames ? new Set(opts.selectedMcpNames) : undefined;
  const permSet = opts.selectedPermissionIds ? new Set(opts.selectedPermissionIds) : undefined;

  const chosenRules = scan.rules.filter((r) => !ruleSet || ruleSet.has(r.id));
  const chosenMcp = scan.mcpServers.filter((m) => !mcpSet || mcpSet.has(m.name));
  const chosenPerms = scan.permissions.filter((p) => !permSet || permSet.has(p.id));

  // 1. Capture pre-adoption state for .agenthub/* and handwritten files
  await recorder.captureBefore(localPaths.configPath);
  await recorder.captureBefore(localPaths.mcpPath);
  await recorder.captureBefore(localPaths.fingerprintsPath);
  await recorder.captureManifestBefore(localPaths.manifestPath);
  await recorder.captureBefore(path.join(absProject, 'AGENTS.md'));
  await recorder.captureBefore(path.join(absProject, 'CLAUDE.md'));
  await recorder.captureBefore(path.join(absProject, '.mcp.json'));
  await recorder.captureBefore(path.join(absProject, '.claude', 'settings.json'));
  for (const rule of chosenRules) {
    await recorder.captureBefore(path.join(localPaths.rulesDir, rule.fileName));
  }

  // 2. Write .agenthub/rules/*
  await ensureDir(localPaths.rulesDir);
  const ruleNames: string[] = [];
  for (const rule of chosenRules) {
    const dest = path.join(localPaths.rulesDir, rule.fileName);
    await writeTextAtomic(dest, `${rule.content}\n`);
    ruleNames.push(rule.fileName);
  }

  // 3. Write .agenthub/mcp.yaml if any MCP adopted
  const mcpRefs: string[] = [];
  if (chosenMcp.length > 0) {
    const servers: Record<string, McpServerConfig> = {};
    for (const item of chosenMcp) {
      servers[item.name] = item.config;
    }
    await writeTextAtomic(
      localPaths.mcpPath,
      stringifyYaml({ version: 1, servers }),
    );
    mcpRefs.push('mcp.yaml');
  }

  // 4. Build settings & ignore
  const allow = chosenPerms.filter((p) => p.category === 'allow').map((p) => p.rule);
  const ask = chosenPerms.filter((p) => p.category === 'ask').map((p) => p.rule);
  const deny = chosenPerms.filter((p) => p.category === 'deny').map((p) => p.rule);
  const settings: BundleSettings | undefined =
    allow.length > 0 || ask.length > 0 || deny.length > 0
      ? {
          permissions: {
            ...(allow.length > 0 ? { allow } : {}),
            ...(ask.length > 0 ? { ask } : {}),
            ...(deny.length > 0 ? { deny } : {}),
          },
        }
      : undefined;

  const targets = opts.targets ? [...opts.targets] : scan.detectedTargets;
  await writeTextAtomic(
    localPaths.configPath,
    stringifyYaml({
      version: 1,
      targets,
      rules: ruleNames,
      skills: [],
      agents: [],
      mcp: mcpRefs,
      ...(settings ? { settings } : {}),
      ...(scan.ignorePatterns.length > 0 ? { ignore: scan.ignorePatterns } : {}),
    }),
  );

  // 5. Partial in-place adoption on AGENTS.md: keep ONLY unselected sections outside managed block
  let preservedAgentsSections = 0;
  if (scan.handwrittenAgents) {
    const adoptedSectionIds = new Set(
      chosenRules.map((r) => r.sectionId).filter((id): id is string => Boolean(id)),
    );
    const adoptedPreamble = chosenRules.some((r) => r.id === 'agents-preamble');
    const keptParts: string[] = [];
    if (!adoptedPreamble && scan.handwrittenAgents.preamble.trim()) {
      keptParts.push(scan.handwrittenAgents.preamble.trimEnd());
    }
    for (const sec of scan.handwrittenAgents.sections) {
      if (!adoptedSectionIds.has(sec.id)) {
        keptParts.push(sec.rawBlock);
        preservedAgentsSections += 1;
      }
    }
    const nextOutside = keptParts.join('\n\n').trim();
    await writeTextAtomic(scan.handwrittenAgents.filePath, nextOutside ? `${nextOutside}\n` : '');
  }

  // 6. Project via syncLocalProject (passes recorder so all newly created targets are recorded!)
  if (await hasRepoLocalConfig(absProject)) {
    await syncLocalProject(absProject, { recorder });
  }

  const txId = await recorder.commitIfChanged();
  return {
    projectDir: absProject,
    adoptedRules: ruleNames,
    adoptedMcp: chosenMcp.map((m) => m.name),
    adoptedPermissionsCount: chosenPerms.length,
    preservedAgentsSections,
    ...(txId ? { txId } : {}),
  };
}

export { scanAdoptCandidates };

import path from 'node:path';
import { pathIdentityKey } from '../../infra/fsutil.js';
import { DEFAULT_TARGETS } from '../../schema/index.js';
import { AgentHubError, EXIT_CODES } from '../errors.js';
import {
  detectProjectStack,
  getHubPaths,
  loadCustomTargets,
  loadMachineConfig,
  normalizeHubPath,
  resolveSystem,
} from '../sot/index.js';
import { createTargetRegistry, estimateTokens } from '../sync/index.js';
import { DEFAULT_DUPLICATE_THRESHOLD, extractMarkdownSections } from './content-dedup.js';
import { dirExists, listAvailableProfiles, listUnregisteredOverlays } from './helpers.js';
import { type AnalyzeItemInput, analyzeSingleProject } from './project-advisor.js';
import type { AdviseOptions, AdviseReport, ProjectAdvice, TextSection } from './types.js';

/** 只读分析双层配置与真实项目，输出配置校准与跨层提示词去重建议（不修改任何文件）。 */
export async function runAdvise(homeDir: string, opts: AdviseOptions = {}): Promise<AdviseReport> {
  const paths = getHubPaths(homeDir);
  const threshold = opts.threshold ?? DEFAULT_DUPLICATE_THRESHOLD;
  if (Number.isNaN(threshold) || threshold < 0.3 || threshold > 0.95) {
    throw new AgentHubError(
      'CONFIG_VALIDATION_ERROR',
      `重复检测阈值 threshold 必须在 0.3 ~ 0.95 之间（当前: ${threshold}）`,
      EXIT_CODES.USAGE,
    );
  }

  const machine = await loadMachineConfig(paths.machineConfigPath);
  const customTargets = await loadCustomTargets(homeDir);
  const registry = createTargetRegistry({ customTargets: customTargets.targets });
  const system = await resolveSystem(homeDir);
  const availableProfiles = await listAvailableProfiles(paths);

  const globalTargets = Array.isArray(machine.targets)
    ? [...machine.targets]
    : [...machine.targets.global];

  const systemAlwaysOnText = system.ruleSegments
    .filter((s) => s.activation !== 'scoped')
    .map((s) => s.content)
    .join('\n\n');
  const systemTokens = estimateTokens(systemAlwaysOnText);

  const systemSections: TextSection[] = [];
  for (const seg of system.ruleSegments) {
    systemSections.push(
      ...extractMarkdownSections(seg.rawContent ?? seg.content, 'system', `[System] ${seg.name}`),
    );
  }

  const items: AnalyzeItemInput[] = [];
  let scanUnregistered = false;

  const trimmedTarget = opts.target?.trim();
  if (!trimmedTarget) {
    scanUnregistered = true;
    for (const name of Object.keys(machine.projects).sort((a, b) => a.localeCompare(b))) {
      const binding = machine.projects[name];
      if (!binding) {
        continue;
      }
      items.push({
        name,
        projectPath: binding.path,
        registered: true,
        hub: binding.hub,
        profile: binding.profile,
        targets: [...binding.targets],
        gitExclude: binding.git_exclude,
      });
    }
  } else if (machine.projects[trimmedTarget]) {
    const binding = machine.projects[trimmedTarget];
    if (binding) {
      items.push({
        name: trimmedTarget,
        projectPath: binding.path,
        registered: true,
        hub: binding.hub,
        profile: binding.profile,
        targets: [...binding.targets],
        gitExclude: binding.git_exclude,
      });
    }
  } else if (await dirExists(trimmedTarget)) {
    const targetKey = pathIdentityKey(trimmedTarget);
    const matched = Object.entries(machine.projects).find(
      ([, binding]) => binding.path && pathIdentityKey(binding.path) === targetKey,
    );
    if (matched) {
      const [name, binding] = matched;
      items.push({
        name,
        projectPath: binding.path,
        registered: true,
        hub: binding.hub,
        profile: binding.profile,
        targets: [...binding.targets],
        gitExclude: binding.git_exclude,
      });
    } else {
      const absDir = normalizeHubPath(trimmedTarget);
      const detected = await detectProjectStack(absDir, { paths });
      const defaultTargets = globalTargets.length > 0 ? [...globalTargets] : [...DEFAULT_TARGETS];
      items.push({
        name: path.basename(absDir) || 'project',
        projectPath: absDir,
        registered: false,
        hub: detected.hub,
        profile: detected.profile,
        targets: defaultTargets,
        gitExclude: detected.hub === 'company' ? true : detected.gitExclude,
      });
    }
  } else {
    throw new AgentHubError(
      'PROJECT_NOT_FOUND',
      `未找到已纳管项目 "${trimmedTarget}"，且该路径不是有效的本地目录`,
      EXIT_CODES.USAGE,
    );
  }

  const projects: ProjectAdvice[] = [];
  for (const item of items) {
    projects.push(
      await analyzeSingleProject(
        homeDir,
        paths,
        item,
        system,
        systemSections,
        systemTokens,
        globalTargets,
        availableProfiles,
        registry,
        threshold,
        opts.maxDuplicatesPerProject,
      ),
    );
  }

  const includeOverlays = Boolean(opts.includeOverlays) && scanUnregistered;
  const registeredNames = new Set(Object.keys(machine.projects));
  const unregisteredOverlays = includeOverlays
    ? await listUnregisteredOverlays(paths, registeredNames)
    : undefined;

  return {
    timestamp: new Date().toISOString(),
    homeDir: normalizeHubPath(homeDir),
    threshold,
    globalTargets,
    systemSummary: {
      ruleCount: system.ruleSegments.length,
      skillCount: system.skills.length,
      mcpCount: Object.keys(system.mcpServers).length,
      tokens: systemTokens,
    },
    projects,
    ...(unregisteredOverlays !== undefined ? { unregisteredOverlays } : {}),
  };
}

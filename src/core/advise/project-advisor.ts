import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind, TargetId } from '../../schema/index.js';
import { upsertManagedBlock } from '../markers.js';
import {
  detectProjectStack,
  type HubPaths,
  hubDirOf,
  loadOverlayConfig,
  loadOverlayMarkdown,
  loadProfileConfig,
  normalizeHubPath,
  type ResolvedProjectConfig,
  type ResolvedSystemConfig,
  resolveProject,
} from '../sot/index.js';
import {
  COMBINED_TOKENS_HIGH_WARN_THRESHOLD,
  COMBINED_TOKENS_WARN_THRESHOLD,
  estimateTokens,
  planProjectProjections,
  RULE_BYTES_ERROR_THRESHOLD,
  RULE_BYTES_WARN_THRESHOLD,
  type TargetRegistry,
} from '../sync/index.js';
import { detectDuplicateSections, extractMarkdownSections } from './content-dedup.js';
import {
  buildSuggestedBindingYaml,
  buildSuggestedOverlayYaml,
  collectHandwrittenProjectDocs,
  dirExists,
  emptyDetectedStack,
  fileExists,
  findIrrelevantAlwaysOnRules,
  pickFallbackProfile,
  resolveSimulatedConfig,
  targetsEqual,
} from './helpers.js';
import type {
  AdviseFinding,
  ProjectAdvice,
  RecommendedProjectConfig,
  TextSection,
} from './types.js';

export interface AnalyzeItemInput {
  readonly name: string;
  readonly projectPath: string;
  readonly registered: boolean;
  readonly hub: HubKind;
  readonly profile: string;
  readonly targets: TargetId[];
  readonly gitExclude: boolean;
}

/** 针对单个已纳管项目或未纳管候选目录执行只读配置评估与重复提示词扫描。 */
export async function analyzeSingleProject(
  homeDir: string,
  paths: HubPaths,
  item: AnalyzeItemInput,
  system: ResolvedSystemConfig,
  systemSections: readonly TextSection[],
  systemTokens: number,
  globalTargets: readonly TargetId[],
  availableProfiles: Record<HubKind, ReadonlySet<string>>,
  registry: TargetRegistry,
  threshold: number,
  maxDuplicates?: number,
): Promise<ProjectAdvice> {
  const findings: AdviseFinding[] = [];
  const existsOnDisk = await dirExists(item.projectPath);
  const detected = existsOnDisk
    ? await detectProjectStack(item.projectPath, { paths })
    : emptyDetectedStack(`项目目录不存在: ${item.projectPath}`);

  if (!existsOnDisk) {
    findings.push({
      severity: 'warn',
      code: 'PROFILE_NOT_FOUND',
      message: `项目物理目录不存在: ${item.projectPath}`,
      suggestion: '请检查 machine.local.yaml 中的 path 字段或使用 ahub remove 解绑失效项目',
    });
  }

  const ownerHubDir = hubDirOf(paths, item.hub);
  const overlayYamlPath = path.join(ownerHubDir, 'overlays', item.name, 'overlay.yaml');
  const overlayMdPath = path.join(ownerHubDir, 'overlays', item.name, 'overlay.md');
  const overlayYamlRaw = await readTextIfExists(overlayYamlPath);
  let overlayCfg: Awaited<ReturnType<typeof loadOverlayConfig>> | undefined;
  if (overlayYamlRaw !== undefined) {
    try {
      overlayCfg = await loadOverlayConfig(overlayYamlPath);
    } catch {
      // overlay.yaml 格式错误由后续校验兜底
    }
  }

  const effectiveProfile = overlayCfg?.profile ?? item.profile;
  const effectiveTargets =
    item.targets && item.targets.length > 0
      ? [...item.targets]
      : overlayCfg?.targets
        ? [...overlayCfg.targets]
        : [...globalTargets];
  const effectiveGitExclude = item.gitExclude ?? overlayCfg?.git_exclude;

  let recHub: HubKind = item.registered ? item.hub : detected.hub;
  if (item.registered && detected.confidence === 'high' && item.hub !== detected.hub) {
    findings.push({
      severity: 'warn',
      code: 'HUB_MISMATCH',
      message: `项目归属 Hub 为 "${item.hub}"，但特征高置信指向 "${detected.hub}"（${detected.reason}）`,
      suggestion: `建议将 hub 调整为 "${detected.hub}"，避免公司规则或系统边界误配`,
    });
    recHub = detected.hub;
  }

  const currentProfileExists = availableProfiles[item.hub].has(effectiveProfile);
  let recProfile = effectiveProfile;
  if (item.registered && !currentProfileExists) {
    const fallback = pickFallbackProfile(
      recHub,
      availableProfiles,
      availableProfiles[recHub].has(detected.profile) ? detected.profile : undefined,
    );
    findings.push({
      severity: 'warn',
      code: 'PROFILE_NOT_FOUND',
      message: `配置的 Profile "${item.hub}:${effectiveProfile}" 在 Hub 中不存在`,
      suggestion: `建议改用已存在的 Profile "${fallback}"`,
    });
    recProfile = fallback;
  } else if (
    item.registered &&
    detected.confidence === 'high' &&
    effectiveProfile !== detected.profile &&
    availableProfiles[recHub].has(detected.profile)
  ) {
    findings.push({
      severity: 'warn',
      code: 'PROFILE_MISMATCH',
      message: `当前绑定 Profile 为 "${effectiveProfile}"，但真实项目特征指向 "${detected.profile}"（${detected.reason}）`,
      suggestion: `建议将 profile 切换为 "${detected.profile}"`,
    });
    recProfile = detected.profile;
  } else if (!item.registered) {
    recProfile = pickFallbackProfile(recHub, availableProfiles, detected.profile);
    findings.push({
      severity: 'info',
      code: 'UNMANAGED_PROJECT_HINT',
      message: `未纳管目录，技术栈探测建议: hub=${recHub}, profile=${recProfile}（置信度: ${detected.confidence}，依据: ${detected.reason}）`,
      suggestion: `运行 ahub project add "${normalizeHubPath(item.projectPath)}" --hub ${recHub} --profile ${recProfile}`,
    });
  }

  let recTargets = [...effectiveTargets];
  if (globalTargets.length > 0 && !targetsEqual(effectiveTargets, globalTargets)) {
    findings.push({
      severity: 'suggest',
      code: 'TARGETS_DRIFT',
      message: `项目 targets=[${effectiveTargets.join(', ')}] 与全局 targets.global=[${globalTargets.join(', ')}] 不一致`,
      suggestion: `建议收敛为 [${globalTargets.join(', ')}]，避免为停用客户端多生成冗余目录`,
    });
    recTargets = [...globalTargets];
  }

  let recGitExclude = effectiveGitExclude;
  if (recHub === 'company' && !effectiveGitExclude) {
    findings.push({
      severity: 'warn',
      code: 'GIT_EXCLUDE_MISMATCH',
      message: 'company 项目未开启 git_exclude: true，投影文件可能污染团队 Git 状态',
      suggestion: '建议将 git_exclude 设为 true',
    });
    recGitExclude = true;
  }

  if (
    item.registered &&
    overlayCfg &&
    (overlayCfg.profile !== item.profile ||
      (overlayCfg.targets !== undefined && !targetsEqual(overlayCfg.targets, item.targets)))
  ) {
    findings.push({
      severity: 'suggest',
      code: 'OVERLAY_BINDING_DIVERGENCE',
      message: `overlay.yaml（profile=${overlayCfg.profile}${overlayCfg.targets ? `, targets=[${overlayCfg.targets.join(', ')}]` : ''}）与 machine.local.yaml（profile=${item.profile}, targets=[${item.targets.join(', ')}]）声明不一致`,
      suggestion: '建议统一两端配置，消除维护期误判',
    });
  }

  if (item.registered && overlayYamlRaw !== undefined && !(await fileExists(overlayMdPath))) {
    findings.push({
      severity: 'info',
      code: 'MISSING_OVERLAY',
      message: '已配置 overlay.yaml 但缺少 overlay.md',
      suggestion: '如项目有端口/构建命令/目录边界等特有事实，可补充简洁的 overlay.md（≤ 60 行）',
    });
  }

  const currentExtraSkills = overlayCfg?.extra_skills ? [...overlayCfg.extra_skills] : [];
  let recExtraSkills: string[] | undefined;
  const targetHubDir = hubDirOf(paths, recHub);
  const recProfileCfg = await loadProfileConfig(
    path.join(targetHubDir, 'profiles', recProfile, 'profile.yaml'),
  ).catch(() => undefined);
  for (const recSkill of recProfileCfg?.recommended_extra_skills ?? []) {
    if (!currentExtraSkills.includes(recSkill)) {
      const skillMd = path.join(targetHubDir, 'skills', recSkill, 'SKILL.md');
      if (await fileExists(skillMd)) {
        findings.push({
          severity: 'suggest',
          code: 'RECOMMENDED_EXTRA_SKILL',
          message: `Profile "${recProfile}" 建议将 skill "${recSkill}" 挂入 overlay.yaml extra_skills`,
          suggestion: `在 overlay.yaml 中补充 extra_skills: [${recSkill}]`,
        });
        recExtraSkills = [...(recExtraSkills ?? currentExtraSkills), recSkill];
      }
    }
  }

  let resolvedForInspect: ResolvedProjectConfig | undefined;
  if (item.registered && currentProfileExists) {
    try {
      resolvedForInspect = await resolveProject(homeDir, item.name);
    } catch {
      resolvedForInspect = undefined;
    }
  } else if (!item.registered && availableProfiles[recHub].has(recProfile)) {
    try {
      resolvedForInspect = await resolveSimulatedConfig(
        paths,
        item.name,
        item.projectPath,
        recHub,
        recProfile,
        recTargets,
        recGitExclude,
        system,
      );
    } catch {
      resolvedForInspect = undefined;
    }
  }

  if (resolvedForInspect) {
    findings.push(
      ...findIrrelevantAlwaysOnRules(resolvedForInspect.ruleSegments, detected.signals),
    );
  }

  const existingAgentsMd = existsOnDisk
    ? await readTextIfExists(path.join(item.projectPath, 'AGENTS.md'))
    : undefined;
  let alwaysOnBytes = 0;
  let projectTokens = 0;
  if (resolvedForInspect) {
    const plan = planProjectProjections(resolvedForInspect, registry);
    let simulatedAgents = plan.alwaysOnBody;
    try {
      simulatedAgents = upsertManagedBlock(existingAgentsMd ?? '', plan.alwaysOnBody, {
        force: true,
      });
    } catch {
      simulatedAgents = plan.alwaysOnBody;
    }
    alwaysOnBytes = Buffer.byteLength(simulatedAgents, 'utf8');
    projectTokens = estimateTokens(simulatedAgents);
  } else if (existingAgentsMd) {
    alwaysOnBytes = Buffer.byteLength(existingAgentsMd, 'utf8');
    projectTokens = estimateTokens(existingAgentsMd);
  }

  const combinedTokens = systemTokens + projectTokens;
  if (alwaysOnBytes > RULE_BYTES_ERROR_THRESHOLD) {
    findings.push({
      severity: 'warn',
      code: 'BUDGET_EXCEEDED',
      message: `预期 AGENTS.md 体积 ${alwaysOnBytes} bytes 超过 ${RULE_BYTES_ERROR_THRESHOLD} bytes 硬上限（AGY 将截断）`,
      suggestion: '建议精简托管块外手写内容或把低频规范拆为 activation: scoped 条件规则',
    });
  } else if (alwaysOnBytes > RULE_BYTES_WARN_THRESHOLD) {
    findings.push({
      severity: 'suggest',
      code: 'BUDGET_WARN',
      message: `预期 AGENTS.md 体积 ${alwaysOnBytes} bytes 接近 24KB 上限`,
      suggestion: '建议提前拆分大段规范至按需 Skill 或 scoped 规则',
    });
  }

  if (combinedTokens > COMBINED_TOKENS_HIGH_WARN_THRESHOLD) {
    findings.push({
      severity: 'warn',
      code: 'BUDGET_EXCEEDED',
      message: `系统+项目合并常驻规则估算约 ${combinedTokens} tokens，逼近 20K 预算上限`,
      suggestion: '建议删减跨层重复段落并启用 scoped 规则',
    });
  } else if (combinedTokens > COMBINED_TOKENS_WARN_THRESHOLD) {
    findings.push({
      severity: 'suggest',
      code: 'BUDGET_WARN',
      message: `系统+项目合并常驻规则估算约 ${combinedTokens} tokens，超过 ${COMBINED_TOKENS_WARN_THRESHOLD} 预警线`,
      suggestion: '建议检查是否有与系统级重复或与当前技术栈无关的规则',
    });
  }

  const projectSections: TextSection[] = [...systemSections];
  if (resolvedForInspect) {
    for (const seg of resolvedForInspect.ruleSegments) {
      const bucket = seg.layer === 'overlay' ? 'overlay' : 'profile';
      const label =
        bucket === 'overlay' ? '[Overlay] overlay.md' : `[Profile:${seg.source}] ${seg.name}`;
      projectSections.push(
        ...extractMarkdownSections(seg.rawContent ?? seg.content, bucket, label),
      );
    }
  } else {
    const overlayMd = await loadOverlayMarkdown(overlayMdPath);
    if (overlayMd) {
      projectSections.push(
        ...extractMarkdownSections(overlayMd, 'overlay', '[Overlay] overlay.md'),
      );
    }
  }

  if (existsOnDisk) {
    const handwrittenDocs = await collectHandwrittenProjectDocs(
      item.projectPath,
      registry,
      effectiveTargets,
    );
    for (const doc of handwrittenDocs) {
      projectSections.push(...extractMarkdownSections(doc.content, 'handwritten', doc.label));
    }
  }

  const duplicates = detectDuplicateSections(projectSections, {
    threshold,
    maxHits: maxDuplicates,
  });
  for (const hit of duplicates) {
    findings.push({
      severity: 'suggest',
      code: 'DUPLICATE_RULE_CONTENT',
      message: `疑似重复提示词（相似度 ${(hit.similarity * 100).toFixed(0)}%）：${hit.leftSource} (${hit.leftLines}) ↔ ${hit.rightSource} (${hit.rightLines})`,
      suggestion: hit.recommendation,
    });
  }

  const recommended: RecommendedProjectConfig = {
    hub: recHub,
    profile: recProfile,
    targets: recTargets,
    gitExclude: recGitExclude,
    ...(recExtraSkills ? { extraSkills: recExtraSkills } : {}),
  };

  const bindingYaml = buildSuggestedBindingYaml(item.name, recommended, item.projectPath);
  const overlayNeedsUpdate =
    overlayCfg !== undefined &&
    (overlayCfg.profile !== recommended.profile ||
      (overlayCfg.targets !== undefined &&
        !targetsEqual(overlayCfg.targets, recommended.targets)) ||
      (recommended.extraSkills !== undefined &&
        recommended.extraSkills.length > currentExtraSkills.length));
  const overlayYaml = overlayNeedsUpdate
    ? buildSuggestedOverlayYaml(item.name, recommended, overlayCfg?.extra_mcp ?? [])
    : undefined;

  return {
    name: item.name,
    path: normalizeHubPath(item.projectPath),
    pathExists: existsOnDisk,
    registered: item.registered,
    ...(item.registered
      ? {
          current: {
            hub: item.hub,
            profile: item.profile,
            targets: [...item.targets],
            gitExclude: item.gitExclude,
            ...(overlayCfg ? { overlayProfile: overlayCfg.profile } : {}),
            ...(overlayCfg?.targets ? { overlayTargets: [...overlayCfg.targets] } : {}),
            extraSkills: currentExtraSkills,
            extraMcp: overlayCfg?.extra_mcp ? [...overlayCfg.extra_mcp] : [],
          },
        }
      : {}),
    detected,
    recommended,
    findings,
    duplicates,
    budget: {
      alwaysOnBytes,
      systemTokens,
      projectTokens,
      combinedTokens,
    },
    bindingYaml,
    ...(overlayYaml ? { overlayYaml } : {}),
  };
}

import os from 'node:os';
import path from 'node:path';
import { pathIdentityKey, readTextIfExists } from '../../infra/fsutil.js';
import { extractManagedBlock, normalizeLf, sha256 } from '../markers.js';
import { normalizeHubPath } from '../sot/home.js';
import {
  getRepoLocalPaths,
  hasRepoLocalConfig,
  resolveRepoLocalProject,
} from '../sot/local-resolver.js';
import type { ResolvedProjectConfig } from '../sot/resolver.js';
import { loadManifest } from '../sync/manifest.js';
import { planProjectMcpProjections } from '../sync/mcp-matrix.js';
import { planProjectProjections } from '../sync/projectors.js';
import { appendSettingsAndIgnoreProjections } from '../sync/settings-merger.js';
import { loadFingerprints } from '../sync/system-sync.js';
import { createTargetRegistry } from '../sync/target-registry.js';
import type { ProjectedFile } from '../sync/types.js';
import type { DoctorIssue, DoctorReport } from './checks.js';
import {
  CONTEXT_BYTE_ERROR_LIMIT,
  CONTEXT_BYTE_WARN_LIMIT,
  CONTEXT_TOKEN_HIGH_WARN_LIMIT,
  CONTEXT_TOKEN_WARN_LIMIT,
  estimateRuleTokens,
} from './checks-budget.js';
import { checkCiUnmanagedRepo } from './checks-ci-unmanaged.js';
import { isSecretFileName, walkFiles } from './checks-isolation.js';
import { checkRepoLocalUnmatchedAssets } from './checks-unmatched.js';

export interface RunDoctorCiOptions {
  readonly userHomeDir?: string;
}

function buildCiReport(projectDir: string, issues: DoctorIssue[]): DoctorReport {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const issue of issues) {
    if (issue.level === 'error') {
      errors += 1;
    } else if (issue.level === 'warn') {
      warnings += 1;
    } else {
      infos += 1;
    }
  }
  return {
    timestamp: new Date().toISOString(),
    homeDir: projectDir,
    issues,
    summary: {
      errors,
      warnings,
      infos,
      passed: errors === 0,
    },
  };
}

async function checkCiPackageScripts(
  projectDir: string,
  resolved: ResolvedProjectConfig,
  issues: DoctorIssue[],
): Promise<void> {
  const pkgRaw = await readTextIfExists(path.join(projectDir, 'package.json'));
  if (!pkgRaw) {
    return;
  }

  let definedScripts: Record<string, string> = {};
  try {
    const parsed = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
    definedScripts = parsed.scripts ?? {};
  } catch {
    issues.push({
      level: 'error',
      code: 'CI_PACKAGE_JSON_INVALID',
      project: resolved.projectName,
      message: '项目 package.json 解析失败',
    });
    return;
  }

  const scriptRegex = /(?:npm run|yarn run|pnpm run|pnpm)\s+([a-zA-Z0-9_\-:]+)/g;
  const ruleText = resolved.ruleSegments.map((s) => s.content).join('\n');
  const checked = new Set<string>();
  let match: RegExpExecArray | null = null;
  while ((match = scriptRegex.exec(ruleText)) !== null) {
    const scriptName = match[1];
    if (!scriptName || checked.has(scriptName)) {
      continue;
    }
    checked.add(scriptName);
    if (!definedScripts[scriptName]) {
      issues.push({
        level: 'error',
        code: 'CI_BROKEN_NPM_SCRIPT',
        project: resolved.projectName,
        message: `规则引用了未在 package.json 中定义的脚本: "${scriptName}"`,
        hint: `请在 package.json scripts 中添加 "${scriptName}"，或更新 .agenthub/rules/ 中的命令引用`,
      });
    }
  }
}

async function checkCiBudget(
  resolved: ResolvedProjectConfig,
  alwaysOnBody: string,
  projectedFiles: readonly ProjectedFile[],
  issues: DoctorIssue[],
): Promise<void> {
  for (const file of projectedFiles) {
    if (!file.filePath.endsWith('.md') && !file.filePath.endsWith('.mdc')) {
      continue;
    }
    const bytes = Buffer.byteLength(file.content, 'utf8');
    const rel = file.relativePath ?? file.filePath;
    if (bytes > CONTEXT_BYTE_ERROR_LIMIT) {
      issues.push({
        level: 'error',
        code: 'CI_CONTEXT_BYTE_LIMIT_EXCEEDED',
        project: resolved.projectName,
        message: `规则文件 ${rel} 体积 (${bytes} bytes) 超过 24KB 硬上限 (${CONTEXT_BYTE_ERROR_LIMIT} bytes)`,
        hint: '请精简规则正文或将非全局规则拆分到带 globs 的条件规则文件中',
      });
    } else if (bytes > CONTEXT_BYTE_WARN_LIMIT) {
      issues.push({
        level: 'warn',
        code: 'CI_CONTEXT_BYTE_LIMIT_WARN',
        project: resolved.projectName,
        message: `规则文件 ${rel} 体积 (${bytes} bytes) 接近 24KB 上限`,
      });
    }
  }

  const tokens = estimateRuleTokens(alwaysOnBody);
  if (tokens > CONTEXT_TOKEN_HIGH_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CI_CONTEXT_TOKEN_HIGH_WARN',
      project: resolved.projectName,
      message: `Always-On 规则估算 Token (~${tokens}) 超过 ${CONTEXT_TOKEN_HIGH_WARN_LIMIT}`,
    });
  } else if (tokens > CONTEXT_TOKEN_WARN_LIMIT) {
    issues.push({
      level: 'warn',
      code: 'CI_CONTEXT_TOKEN_WARN',
      project: resolved.projectName,
      message: `Always-On 规则估算 Token (~${tokens}) 超过 ${CONTEXT_TOKEN_WARN_LIMIT}`,
    });
  }
}

async function checkCiProjectedFile(
  projectDir: string,
  projectName: string,
  file: ProjectedFile,
  manifestBlockHash: string | undefined,
  fingerprintHash: string | undefined,
  issues: DoctorIssue[],
): Promise<void> {
  const relPath = file.relativePath ?? path.relative(projectDir, file.filePath);
  const absPath = path.resolve(projectDir, relPath);
  const actualRaw = await readTextIfExists(absPath);

  if (actualRaw === undefined) {
    issues.push({
      level: 'error',
      code: 'CI_PROJECTION_MISSING',
      project: projectName,
      message: `缺少期望的托管投影文件: ${relPath}`,
      hint: '请运行 "ahub sync --local" 生成工作区投影并提交更改',
    });
    return;
  }

  if (file.strategy === 'managed-block') {
    const block = extractManagedBlock(actualRaw, file.startMarker, file.endMarker);
    if (!block.found) {
      issues.push({
        level: 'error',
        code: 'CI_MANAGED_BLOCK_MISSING',
        project: projectName,
        message: `文件 ${relPath} 中未找到 AgentHub 托管块标记`,
        hint: '请运行 "ahub sync --local" 恢复托管块',
      });
      return;
    }

    const expectedHash = sha256(normalizeLf(file.content).trim());
    const recordedHash = manifestBlockHash ?? fingerprintHash;
    if (recordedHash && block.hash !== recordedHash) {
      issues.push({
        level: 'error',
        code: 'CI_MANUAL_EDIT_IN_MANAGED_BLOCK',
        project: projectName,
        message: `检测到 ${relPath} 的托管块内部被手工修改（与 Manifest SHA-256 不一致）`,
        hint: '请将手写内容移到 <!-- BEGIN/END AGENTHUB --> 之外，或修改 .agenthub/rules/ 后运行 "ahub sync --local"',
      });
      return;
    }

    if (block.hash !== expectedHash) {
      issues.push({
        level: 'error',
        code: 'CI_MANAGED_BLOCK_DRIFT',
        project: projectName,
        message: `文件 ${relPath} 的托管块与 .agenthub/ 源配置发生漂移`,
        hint: '请运行 "ahub sync --local" 更新工作区投影并提交',
      });
    }
    return;
  }

  if (file.managedJson) {
    try {
      const parsed = JSON.parse(actualRaw) as Record<string, unknown>;
      const expectedParsed = JSON.parse(file.content) as Record<string, unknown>;
      const rootObj = parsed[file.managedJson.rootKey];
      const expectedRoot = expectedParsed[file.managedJson.rootKey];
      if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) {
        issues.push({
          level: 'error',
          code: 'CI_JSON_DRIFT',
          project: projectName,
          message: `JSON 托管文件 ${relPath} 缺少根键 "${file.managedJson.rootKey}"`,
        });
        return;
      }
      const actualEntries = rootObj as Record<string, unknown>;
      const expectedEntries =
        expectedRoot && typeof expectedRoot === 'object' && !Array.isArray(expectedRoot)
          ? (expectedRoot as Record<string, unknown>)
          : {};
      for (const k of file.managedJson.keys) {
        if (JSON.stringify(actualEntries[k]) !== JSON.stringify(expectedEntries[k])) {
          issues.push({
            level: 'error',
            code: 'CI_JSON_DRIFT',
            project: projectName,
            message: `JSON 托管文件 ${relPath} 的键 "${file.managedJson.rootKey}.${k}" 发生漂移`,
            hint: '请运行 "ahub sync --local" 同步最新配置',
          });
          break;
        }
      }
    } catch {
      issues.push({
        level: 'error',
        code: 'CI_JSON_INVALID',
        project: projectName,
        message: `JSON 托管文件 ${relPath} 格式损坏`,
      });
    }
    return;
  }

  if (file.strategy === 'overwrite') {
    const actualNorm = normalizeLf(actualRaw).trimEnd();
    const expectedNorm = normalizeLf(file.content).trimEnd();
    if (actualNorm !== expectedNorm) {
      issues.push({
        level: 'error',
        code: 'CI_EXCLUSIVE_FILE_DRIFT',
        project: projectName,
        message: `独占托管文件 ${relPath} 与 .agenthub/ 源配置不一致`,
        hint: '请运行 "ahub sync --local" 同步最新文件',
      });
    }
  }
}

/**
 * CI 门禁模式（`ahub doctor --ci`）：
 * 零本机 `<AGENT_HUB_HOME>` 依赖，直接校验当前仓库 `.agenthub/`、`.agenthub/state/manifest.json`
 * 与工作区文件的一致性、预算门禁、脚本引用与敏感文件。
 */
export async function runDoctorCi(
  projectDir: string = process.cwd(),
  opts: RunDoctorCiOptions = {},
): Promise<DoctorReport> {
  const localPaths = getRepoLocalPaths(projectDir);
  const issues: DoctorIssue[] = [];

  // 仓库不含 .agenthub/config.yaml 时进入轻量审计模式：不误报配置失效，
  // 但仍执行凭据/内网地址/脚本引用/上下文预算与托管标记结构门禁。
  if (!(await hasRepoLocalConfig(localPaths.projectDir))) {
    issues.push(...(await checkCiUnmanagedRepo(localPaths.projectDir)));
    return buildCiReport(localPaths.projectDir, issues);
  }

  let resolved: ResolvedProjectConfig;
  try {
    resolved = await resolveRepoLocalProject(localPaths.projectDir);
  } catch (err) {
    issues.push({
      level: 'error',
      code: 'CI_CONFIG_INVALID',
      message: err instanceof Error ? err.message : '无法加载 .agenthub/config.yaml',
      hint: '请先运行 "ahub init" 初始化 .agenthub/config.yaml',
    });
    return buildCiReport(localPaths.projectDir, issues);
  }

  const manifest = await loadManifest(localPaths.manifestPath);
  if (!manifest) {
    issues.push({
      level: 'error',
      code: 'CI_MANIFEST_MISSING',
      project: resolved.projectName,
      message: '未找到 .agenthub/state/manifest.json',
      hint: '请运行 "ahub sync --local" 生成托管清单并提交到仓库',
    });
    return buildCiReport(localPaths.projectDir, issues);
  }

  const registry = createTargetRegistry({ userHomeDir: opts.userHomeDir ?? os.homedir() });
  const rulePlan = planProjectProjections(resolved, registry);
  const mcpPlan = await planProjectMcpProjections(
    resolved.mcpServers,
    resolved.projectPath,
    resolved.targets,
    registry,
    {
      hub: 'repo-local',
      projectName: resolved.projectName,
      gitExclude: false,
    },
  );

  const projectedFiles: ProjectedFile[] = [];
  const seenFiles = new Set<string>();
  for (const file of [...rulePlan.files, ...mcpPlan.files]) {
    const key = pathIdentityKey(file.filePath);
    if (!seenFiles.has(key)) {
      seenFiles.add(key);
      projectedFiles.push(file);
    }
  }
  await appendSettingsAndIgnoreProjections({
    resolved,
    allProjected: projectedFiles,
    seenFiles,
    staleSetsByFile: new Map(),
    staleKeysByFile: new Map(),
    assertInsideProject: () => {},
  });
  const fingerprints = await loadFingerprints(localPaths.fingerprintsPath);
  const manifestBlockHashes = new Map<string, string>();
  for (const block of manifest.managedBlocks) {
    const rel = block.relativePath ?? path.relative(localPaths.projectDir, block.filePath);
    if (block.hash) {
      manifestBlockHashes.set(rel.replaceAll('\\', '/'), block.hash);
    }
  }

  const expectedRelSet = new Set<string>();
  for (const file of projectedFiles) {
    const rel = (file.relativePath ?? path.relative(localPaths.projectDir, file.filePath)).replaceAll(
      '\\',
      '/',
    );
    expectedRelSet.add(rel);
    await checkCiProjectedFile(
      localPaths.projectDir,
      resolved.projectName,
      file,
      manifestBlockHashes.get(rel),
      fingerprints[rel],
      issues,
    );
  }

  for (const block of manifest.managedBlocks) {
    const rel = (
      block.relativePath ?? path.relative(localPaths.projectDir, block.filePath)
    ).replaceAll('\\', '/');
    if (!expectedRelSet.has(rel)) {
      issues.push({
        level: 'error',
        code: 'CI_STALE_MANIFEST_ENTRY',
        project: resolved.projectName,
        message: `Manifest 中存在已过期条目 ${rel}（当前配置不再投影该文件）`,
        hint: '请运行 "ahub sync --local" 清理过期投影并更新 Manifest',
      });
    }
  }

  await checkCiBudget(resolved, rulePlan.alwaysOnBody, projectedFiles, issues);
  await checkCiPackageScripts(localPaths.projectDir, resolved, issues);
  issues.push(...(await checkRepoLocalUnmatchedAssets(localPaths.projectDir)));

  for (const secretPath of await walkFiles(localPaths.configDir, (_f, fname) =>
    isSecretFileName(fname),
  )) {
    issues.push({
      level: 'error',
      code: 'CI_SECRET_FILE',
      project: resolved.projectName,
      message: `.agenthub/ 目录包含禁止入库的敏感凭据文件: ${normalizeHubPath(secretPath)}`,
      hint: '请移除该文件并改用 ${ENV_VAR} 环境变量引用',
    });
  }

  return buildCiReport(localPaths.projectDir, issues);
}

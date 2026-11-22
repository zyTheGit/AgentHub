import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind, ProfileDetectConfig } from '../../schema/index.js';
import { getHubPaths, type HubPaths } from './home.js';
import { loadProfileConfig } from './loader.js';

/** 浅层扫描采集到的通用项目技术栈信号（不含任何公司私有特征）。 */
export interface ProjectTechSignals {
  readonly markers: readonly string[];
  readonly hasPython: boolean;
  readonly hasTypeScript: boolean;
  readonly hasNode: boolean;
  readonly hasRust: boolean;
  readonly hasTauri: boolean;
  readonly hasJava: boolean;
  readonly hasGo: boolean;
  readonly hasFrontendWeb: boolean;
}

/** 技术栈自动探测结果。 */
export interface DetectedStack {
  readonly hub: HubKind;
  readonly profile: string;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly reason: string;
  readonly gitExclude: boolean;
  readonly signals: ProjectTechSignals;
}

export interface DetectStackOptions {
  readonly homeDir?: string;
  readonly paths?: HubPaths;
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const SHALLOW_SUBDIRS = ['src', 'src-tauri', 'scripts', 'app'] as const;
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  '.venv',
  'venv',
  '__pycache__',
]);

function collectDeps(pkg: PackageJsonShape): Record<string, string> {
  return {
    ...pkg.peerDependencies,
    ...pkg.dependencies,
    ...pkg.devDependencies,
  };
}

async function scanShallowExtensions(projectDir: string): Promise<{
  hasPyFile: boolean;
  hasTsFile: boolean;
  hasRsFile: boolean;
  hasJavaFile: boolean;
  hasGoFile: boolean;
}> {
  let hasPyFile = false;
  let hasTsFile = false;
  let hasRsFile = false;
  let hasJavaFile = false;
  let hasGoFile = false;

  const dirsToCheck = [projectDir, ...SHALLOW_SUBDIRS.map((sub) => path.join(projectDir, sub))];
  for (const dir of dirsToCheck) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const lower = entry.name.toLowerCase();
        if (lower.endsWith('.py')) {
          hasPyFile = true;
        } else if (
          lower.endsWith('.ts') ||
          lower.endsWith('.tsx') ||
          lower.endsWith('.mts') ||
          lower.endsWith('.cts')
        ) {
          hasTsFile = true;
        } else if (lower.endsWith('.rs')) {
          hasRsFile = true;
        } else if (lower.endsWith('.java')) {
          hasJavaFile = true;
        } else if (lower.endsWith('.go')) {
          hasGoFile = true;
        }
      }
    } catch {
      // 目录不存在或无权限时跳过
    }
  }

  return { hasPyFile, hasTsFile, hasRsFile, hasJavaFile, hasGoFile };
}

async function matchProfileDetectRule(
  projectDir: string,
  detect: ProfileDetectConfig,
  pkg: PackageJsonShape | undefined,
  deps: Record<string, string>,
): Promise<string | undefined> {
  if (detect.package_names?.length && pkg?.name && detect.package_names.includes(pkg.name)) {
    return `package.json name 匹配 "${pkg.name}"`;
  }
  if (detect.dependencies?.length) {
    const matchedDep = detect.dependencies.find((dep) => dep in deps);
    if (matchedDep) {
      return `package.json 依赖匹配 "${matchedDep}"`;
    }
  }
  if (detect.files?.length) {
    for (const relFile of detect.files) {
      if ((await readTextIfExists(path.join(projectDir, relFile))) !== undefined) {
        return `存在特征文件 "${relFile}"`;
      }
    }
  }
  if (detect.file_contains?.length) {
    for (const rule of detect.file_contains) {
      const text = await readTextIfExists(path.join(projectDir, rule.file));
      if (text?.includes(rule.contains)) {
        return `文件 "${rule.file}" 包含特征 "${rule.contains}"`;
      }
    }
  }
  return undefined;
}

async function matchConfiguredHubProfiles(
  projectDir: string,
  paths: HubPaths,
  pkg: PackageJsonShape | undefined,
  deps: Record<string, string>,
  signals: ProjectTechSignals,
): Promise<DetectedStack | undefined> {
  for (const [hub, hubDir] of [
    ['company', paths.companyDir],
    ['personal', paths.personalDir],
  ] as const) {
    const profilesRoot = path.join(hubDir, 'profiles');
    let entries: string[] = [];
    try {
      entries = (await readdir(profilesRoot, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }

    for (const dirName of entries) {
      try {
        const cfg = await loadProfileConfig(path.join(profilesRoot, dirName, 'profile.yaml'));
        if (!cfg.detect) {
          continue;
        }
        const hitReason = await matchProfileDetectRule(projectDir, cfg.detect, pkg, deps);
        if (hitReason) {
          return {
            hub,
            profile: cfg.id,
            confidence: 'high',
            reason: `${hitReason}，命中 ${hub}:${cfg.id} 声明的 detect 规则`,
            gitExclude: hub === 'company',
            signals,
          };
        }
      } catch {
        // 忽略无效的 profile.yaml
      }
    }
  }
  return undefined;
}

/**
 * 通用项目技术栈自动探测（零公司硬编码）：
 * 1. 若提供了 Hub 路径且 Profile 在 `profile.yaml` 中配置了 `detect` 规则，优先按配置匹配；
 * 2. 否则按通用语言/框架标记识别（Rust/Tauri、Node/TS、Python、Java、Go 等）。
 */
export async function detectProjectStack(
  projectPath: string,
  opts: DetectStackOptions = {},
): Promise<DetectedStack> {
  const resolved = path.resolve(projectPath);

  const [
    pkgText,
    tsconfigText,
    pyprojectText,
    requirementsText,
    setupPyText,
    pomText,
    goModText,
    rootCargoText,
    tauriCargoText,
    tauriConfText,
    extScan,
  ] = await Promise.all([
    readTextIfExists(path.join(resolved, 'package.json')),
    readTextIfExists(path.join(resolved, 'tsconfig.json')),
    readTextIfExists(path.join(resolved, 'pyproject.toml')),
    readTextIfExists(path.join(resolved, 'requirements.txt')),
    readTextIfExists(path.join(resolved, 'setup.py')),
    readTextIfExists(path.join(resolved, 'pom.xml')),
    readTextIfExists(path.join(resolved, 'go.mod')),
    readTextIfExists(path.join(resolved, 'Cargo.toml')),
    readTextIfExists(path.join(resolved, 'src-tauri', 'Cargo.toml')),
    readTextIfExists(path.join(resolved, 'src-tauri', 'tauri.conf.json')),
    scanShallowExtensions(resolved),
  ]);

  const markers: string[] = [];
  let pkg: PackageJsonShape | undefined;
  let deps: Record<string, string> = {};

  if (pkgText !== undefined) {
    markers.push('package.json');
    try {
      pkg = JSON.parse(pkgText) as PackageJsonShape;
      deps = collectDeps(pkg);
    } catch {
      // package.json 解析失败时仍保留 hasNode 信号
    }
  }
  if (tsconfigText !== undefined) {
    markers.push('tsconfig.json');
  }
  if (pyprojectText !== undefined) {
    markers.push('pyproject.toml');
  }
  if (requirementsText !== undefined) {
    markers.push('requirements.txt');
  }
  if (setupPyText !== undefined) {
    markers.push('setup.py');
  }
  if (pomText !== undefined) {
    markers.push('pom.xml');
  }
  if (goModText !== undefined) {
    markers.push('go.mod');
  }
  if (rootCargoText !== undefined) {
    markers.push('Cargo.toml');
  }
  if (tauriCargoText !== undefined) {
    markers.push('src-tauri/Cargo.toml');
  }
  if (tauriConfText !== undefined) {
    markers.push('src-tauri/tauri.conf.json');
  }

  const hasNode = pkgText !== undefined;
  const hasTypeScript = tsconfigText !== undefined || Boolean(deps.typescript) || extScan.hasTsFile;
  const hasPython =
    pyprojectText !== undefined ||
    requirementsText !== undefined ||
    setupPyText !== undefined ||
    extScan.hasPyFile;
  const hasRust = rootCargoText !== undefined || tauriCargoText !== undefined || extScan.hasRsFile;
  const hasTauri =
    tauriCargoText !== undefined ||
    tauriConfText !== undefined ||
    Boolean(deps['@tauri-apps/api'] || deps['@tauri-apps/cli']);
  const hasJava = pomText !== undefined || extScan.hasJavaFile;
  const hasGo = goModText !== undefined || extScan.hasGoFile;
  const hasFrontendWeb = Boolean(deps.vue || deps.react || deps.next || deps.nuxt || deps.svelte);

  const signals: ProjectTechSignals = {
    markers,
    hasPython,
    hasTypeScript,
    hasNode,
    hasRust,
    hasTauri,
    hasJava,
    hasGo,
    hasFrontendWeb,
  };

  const hubPaths = opts.paths ?? (opts.homeDir ? getHubPaths(opts.homeDir) : undefined);
  if (hubPaths) {
    const matched = await matchConfiguredHubProfiles(resolved, hubPaths, pkg, deps, signals);
    if (matched) {
      return matched;
    }
  }

  if (hasTauri) {
    return {
      hub: 'personal',
      profile: 'personal-rust-tauri',
      confidence: 'high',
      reason: '检测到 Tauri 桌面端特征（src-tauri 或 @tauri-apps 依赖），匹配 Rust/Tauri 规范',
      gitExclude: false,
      signals,
    };
  }

  if (hasNode) {
    return {
      hub: 'personal',
      profile: 'personal-dev',
      confidence: 'medium',
      reason: '检测到 package.json，归类为通用开发项目',
      gitExclude: false,
      signals,
    };
  }

  if (hasPython) {
    return {
      hub: 'personal',
      profile: 'personal-dev',
      confidence: 'medium',
      reason: '检测到 Python 项目标记文件，归类为通用 Python 开发项目',
      gitExclude: false,
      signals,
    };
  }

  return {
    hub: 'personal',
    profile: 'personal-dev',
    confidence: 'low',
    reason: '未检测到特定技术栈标记文件，默认归类为 personal-dev',
    gitExclude: false,
    signals,
  };
}

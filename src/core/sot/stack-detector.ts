import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind } from '../../schema/index.js';

/** 浅层扫描采集到的项目技术栈信号。 */
export interface ProjectTechSignals {
  readonly markers: readonly string[];
  readonly hasPython: boolean;
  readonly hasTypeScript: boolean;
  readonly hasNode: boolean;
  readonly hasRust: boolean;
  readonly hasTauri: boolean;
  readonly hasJava: boolean;
  readonly hasVue2: boolean;
  readonly hasCompanyFeMarker: boolean;
  readonly hasPmsBoot: boolean;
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

function isVue2Version(versionSpec: string | undefined): boolean {
  if (!versionSpec) {
    return false;
  }
  return /(?:^|[^\d])2(?:\.\d+|\.x|\*|$)/.test(versionSpec.trim());
}

async function scanShallowExtensions(
  projectDir: string,
): Promise<{ hasPyFile: boolean; hasTsFile: boolean; hasRsFile: boolean }> {
  let hasPyFile = false;
  let hasTsFile = false;
  let hasRsFile = false;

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
        }
      }
    } catch {
      // 目录不存在或无权限时跳过
    }
  }

  return { hasPyFile, hasTsFile, hasRsFile };
}

/**
 * 自动探测项目技术栈并推荐 Hub 与 Profile（浅层扫描，不递归进入依赖目录）：
 * - company-fe-lib：@custom/element-ui 组件库源码仓
 * - company-fe-subapp：package.json 含 vue 2 + (@custom/element-ui 或 qiankun)
 * - company-be-java：pom.xml 含 pms-boot
 * - personal-rust-tauri：含 src-tauri/Cargo.toml、tauri.conf.json 或 @tauri-apps/* 依赖
 * - personal-dev：package.json、pyproject.toml / Python 或通用项目
 */
export async function detectProjectStack(projectPath: string): Promise<DetectedStack> {
  const resolved = path.resolve(projectPath);

  const [
    pkgText,
    tsconfigText,
    pyprojectText,
    requirementsText,
    setupPyText,
    pomText,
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
  const hasJava = pomText !== undefined;
  const hasVue2 = isVue2Version(deps.vue);
  const hasCompanyFeMarker = Boolean(deps['@custom/element-ui'] || deps.qiankun);
  const hasPmsBoot = pomText?.includes('pms-boot') ?? false;

  const signals: ProjectTechSignals = {
    markers,
    hasPython,
    hasTypeScript,
    hasNode,
    hasRust,
    hasTauri,
    hasJava,
    hasVue2,
    hasCompanyFeMarker,
    hasPmsBoot,
  };

  if (pkg?.name === '@custom/element-ui' || pkg?.name === 'pms-base-element') {
    return {
      hub: 'company',
      profile: 'company-fe-lib',
      confidence: 'high',
      reason: `package.json name 为 ${pkg.name}，匹配公司前端组件库规范`,
      gitExclude: true,
      signals,
    };
  }

  if (hasVue2 && hasCompanyFeMarker) {
    return {
      hub: 'company',
      profile: 'company-fe-subapp',
      confidence: 'high',
      reason: '检测到 Vue 2 与 @custom/element-ui/qiankun 依赖，匹配公司微前端子应用规范',
      gitExclude: true,
      signals,
    };
  }

  if (hasPmsBoot) {
    return {
      hub: 'company',
      profile: 'company-be-java',
      confidence: 'high',
      reason: '检测到 pom.xml 包含 pms-boot，匹配公司 Java 后端规范',
      gitExclude: true,
      signals,
    };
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
      reason: '检测到 package.json，未命中公司前端特征，归类为个人开发项目',
      gitExclude: false,
      signals,
    };
  }

  if (hasPython) {
    return {
      hub: 'personal',
      profile: 'personal-dev',
      confidence: 'medium',
      reason: '检测到 Python 项目标记文件，归类为个人 Python 开发项目',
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

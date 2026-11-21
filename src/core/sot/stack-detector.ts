import path from 'node:path';
import { readTextIfExists } from '../../infra/fsutil.js';
import type { HubKind } from '../../schema/index.js';

/** 技术栈自动探测结果。 */
export interface DetectedStack {
  readonly hub: HubKind;
  readonly profile: string;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly reason: string;
  readonly gitExclude: boolean;
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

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

/**
 * 自动探测项目技术栈并推荐 Hub 与 Profile：
 * - company-fe-lib：@custom/element-ui 组件库源码仓
 * - company-fe-subapp：package.json 含 vue 2 + (@custom/element-ui 或 qiankun)
 * - company-be-java：pom.xml 含 pms-boot
 * - personal-dev：pyproject.toml 或 package.json
 */
export async function detectProjectStack(projectPath: string): Promise<DetectedStack> {
  const resolved = path.resolve(projectPath);

  const pkgText = await readTextIfExists(path.join(resolved, 'package.json'));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as PackageJsonShape;
      const deps = collectDeps(pkg);

      if (pkg.name === '@custom/element-ui' || pkg.name === 'pms-base-element') {
        return {
          hub: 'company',
          profile: 'company-fe-lib',
          confidence: 'high',
          reason: `package.json name 为 ${pkg.name}，匹配公司前端组件库规范`,
          gitExclude: true,
        };
      }

      const hasVue2 = isVue2Version(deps.vue);
      const hasCompanyFeMarker = Boolean(deps['@custom/element-ui'] || deps.qiankun);
      if (hasVue2 && hasCompanyFeMarker) {
        return {
          hub: 'company',
          profile: 'company-fe-subapp',
          confidence: 'high',
          reason: '检测到 Vue 2 与 @custom/element-ui/qiankun 依赖，匹配公司微前端子应用规范',
          gitExclude: true,
        };
      }

      return {
        hub: 'personal',
        profile: 'personal-dev',
        confidence: 'medium',
        reason: '检测到 package.json，未命中公司前端特征，归类为个人开发项目',
        gitExclude: false,
      };
    } catch {
      // package.json 解析失败时继续检查其他标记文件
    }
  }

  const pomText = await readTextIfExists(path.join(resolved, 'pom.xml'));
  if (pomText?.includes('pms-boot')) {
    return {
      hub: 'company',
      profile: 'company-be-java',
      confidence: 'high',
      reason: '检测到 pom.xml 包含 pms-boot，匹配公司 Java 后端规范',
      gitExclude: true,
    };
  }

  const pyprojectText = await readTextIfExists(path.join(resolved, 'pyproject.toml'));
  if (pyprojectText !== undefined) {
    return {
      hub: 'personal',
      profile: 'personal-dev',
      confidence: 'medium',
      reason: '检测到 pyproject.toml，归类为个人 Python 开发项目',
      gitExclude: false,
    };
  }

  return {
    hub: 'personal',
    profile: 'personal-dev',
    confidence: 'low',
    reason: '未检测到特定技术栈标记文件，默认归类为 personal-dev',
    gitExclude: false,
  };
}

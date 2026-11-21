/**
 * 运行环境探测与默认路径解析
 */
import os from 'node:os';
import path from 'node:path';

/** 判定是否运行在 Windows 原生环境 */
export function isWindows(): boolean {
  return process.platform === 'win32';
}

/** 判定是否运行在 WSL (Windows Subsystem for Linux) 环境 */
export function isWsl(): boolean {
  if (process.platform !== 'linux') {
    return false;
  }
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
    return true;
  }
  return os.release().toLowerCase().includes('microsoft');
}

/**
 * 获取用户级配置根目录（~/.config/agent-hub）
 * 支持通过 AGENT_HUB_CONFIG_ROOT 环境变量覆盖
 */
export function getConfigRoot(): string {
  const custom = process.env.AGENT_HUB_CONFIG_ROOT;
  if (custom && custom.trim() !== '') {
    return path.resolve(custom.trim());
  }
  return path.resolve(path.join(os.homedir(), '.config', 'agent-hub'));
}

import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { ensureDir, readTextIfExists, writeTextAtomic } from '../../infra/fsutil.js';
import type { TargetId } from '../../schema/index.js';
import { normalizeHubPath } from './home.js';

export interface InitRepoLocalOptions {
  readonly dir?: string;
  readonly force?: boolean;
  readonly targets?: TargetId[];
}

export interface RepoLocalInitResult {
  readonly projectDir: string;
  readonly configDir: string;
  readonly createdFiles: string[];
}

async function writeIfMissingOrForce(
  filePath: string,
  content: string,
  force: boolean,
  createdFiles: string[],
): Promise<void> {
  if (!force) {
    const existing = await readTextIfExists(filePath);
    if (existing !== undefined) {
      return;
    }
  }
  await writeTextAtomic(filePath, content);
  createdFiles.push(normalizeHubPath(filePath));
}

/** 在目标项目初始化单仓自包含 `.agenthub/` 骨架（`ahub init` 默认模式）。 */
export async function initRepoLocal(
  options: InitRepoLocalOptions = {},
): Promise<RepoLocalInitResult> {
  const projectDir = normalizeHubPath(options.dir ?? process.cwd());
  const force = Boolean(options.force);
  const targets = options.targets?.length
    ? [...options.targets]
    : ['agy', 'claude', 'cursor', 'codex'];
  const configDir = normalizeHubPath(path.join(projectDir, '.agenthub'));

  await ensureDir(path.join(configDir, 'rules'));
  await ensureDir(path.join(configDir, 'skills'));
  await ensureDir(path.join(configDir, 'agents'));

  const createdFiles: string[] = [];
  await writeIfMissingOrForce(
    path.join(configDir, 'config.yaml'),
    stringifyYaml({
      version: 1,
      targets,
      rules: ['00-project.md'],
      skills: [],
      agents: [],
      mcp: [],
      settings: {
        permissions: {
          allow: [],
        },
      },
      ignore: [],
    }),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(configDir, 'rules', '00-project.md'),
    [
      '# Project Rules',
      '',
      '- Describe project architecture, build/test commands, and conventions here.',
      '',
    ].join('\n'),
    force,
    createdFiles,
  );

  await writeIfMissingOrForce(
    path.join(configDir, 'mcp.yaml'),
    stringifyYaml({ servers: {} }),
    force,
    createdFiles,
  );

  return { projectDir, configDir, createdFiles };
}

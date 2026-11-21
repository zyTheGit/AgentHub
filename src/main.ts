import { buildCli } from './cli.js';
import { AgentHubError, EXIT_CODES } from './core/errors.js';

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = buildCli();
  program.exitOverride();

  try {
    await program.parseAsync(argv);
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err) {
      const commanderErr = err as { code: string; exitCode?: number; message: string };
      if (
        commanderErr.code === 'commander.helpDisplayed' ||
        commanderErr.code === 'commander.version'
      ) {
        process.exit(EXIT_CODES.OK);
      }
      if (commanderErr.code.startsWith('commander.')) {
        process.exit(EXIT_CODES.USAGE);
      }
    }

    if (err instanceof AgentHubError) {
      console.error(`✖ [AgentHub 错误] ${err.message}`);
      if (err.hint) {
        console.error(`💡 修复建议: ${err.hint}`);
      }
      process.exit(err.exitCode);
    }

    if (err instanceof Error) {
      console.error(`✖ [系统错误] ${err.message}`);
      if (process.env.DEBUG) {
        console.error(err.stack);
      }
      process.exit(EXIT_CODES.ERROR);
    }

    console.error('✖ [未知异常]', err);
    process.exit(EXIT_CODES.ERROR);
  }
}

const isTestEnv = process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
if (!isTestEnv && typeof process !== 'undefined') {
  main().catch(() => {
    process.exit(EXIT_CODES.ERROR);
  });
}

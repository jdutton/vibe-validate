/**
 * The command-line side of suites (spec 2.18): the `--suite` option, the
 * refusal of stray positional arguments, and the command to print when a
 * message tells the user to run a suite.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_SUITE, resolveSuite, UnknownSuiteError, type SuiteCommand, type VibeValidateConfig } from '@vibe-validate/config';
import chalk from 'chalk';
import type { Command } from 'commander';

import { getCommandName } from './command-name.js';
import { detectPackageManager, getValidateCommand } from './package-manager-commands.js';

/** Add `--suite <name>` to a command. */
export function addSuiteOption(cmd: Command): Command {
  return cmd.option('--suite <name>', 'Suite to use, from validation.suites in the config');
}

function exitWithUsageError(message: string): never {
  console.error(chalk.red(`❌ ${message}`));
  process.exit(1);
}

/** How to select a suite, for a user whose `--suite` came after `--`. */
function suiteUsage(script: 'validate' | 'pre-commit'): string {
  return (
    '--suite is read only before --; to select a suite pass --suite <S> ' +
    `(npm: npm run ${script} -- --suite <S>; pnpm, bun, yarn: pnpm ${script} --suite <S>)`
  );
}

/**
 * Exit 1 when a command that takes no positional arguments was given one.
 * `vv validate ci` and `pnpm validate -- --suite ci` would otherwise run the
 * default suite while the user believes another one ran.
 *
 * An explicit check, because commander's own default for excess arguments
 * changes between its major versions.
 */
export function rejectPositionalArgs(args: readonly string[]): void {
  if (args.length === 0) return;
  exitWithUsageError(`unexpected argument '${args[0]}'. ${suiteUsage('validate')}`);
}

/**
 * Exit 1 when `pre-commit` was given `--suite` among its positional arguments,
 * where commander does not read it. The commit gate must not run another suite
 * than the one asked for; file names stay accepted.
 */
export function rejectTrailingSuite(args: readonly string[]): void {
  if (args.some((arg) => arg === '--suite' || arg.startsWith('--suite='))) exitWithUsageError(suiteUsage('pre-commit'));
}

/**
 * The suite a command runs, or exit 1 listing the declared suites.
 *
 * @param config - The loaded config; `null` when there is no config file (`vv state`), where only `default` exists
 */
export function resolveSuiteOrExit(config: VibeValidateConfig | null, requested: string | undefined, command: SuiteCommand): string {
  try {
    if (config) return resolveSuite(config, requested, command);
    if (requested === undefined || requested === DEFAULT_SUITE) return DEFAULT_SUITE;
    throw new UnknownSuiteError(requested, [DEFAULT_SUITE]);
  } catch (error) {
    if (error instanceof UnknownSuiteError) exitWithUsageError(error.message);
    throw error;
  }
}

/** Whether package.json defines a `validate` script for a package manager to run. */
function hasValidateScript(projectDir: string): boolean {
  const packageJsonPath = join(projectDir, 'package.json');
  if (!existsSync(packageJsonPath)) return false;
  try {
    const { scripts } = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { scripts?: { validate?: unknown } };
    return typeof scripts?.validate === 'string';
  } catch {
    return false;
  }
}

function withSuite(command: string, suite: string): string {
  return suite === DEFAULT_SUITE ? command : `${command} --suite ${suite}`;
}

/** The command that shows what is recorded of `suite`, errors included. */
export function stateCommandFor(suite: string): string {
  return withSuite(`${getCommandName()} state`, suite);
}

/**
 * The command that validates `suite` in this project: its package manager's
 * form when there is a `validate` script to run, else vv itself (vv also runs
 * in projects with no package.json).
 */
export function validateCommandFor(suite: string, projectDir: string = process.cwd()): string {
  if (hasValidateScript(projectDir)) return getValidateCommand(detectPackageManager(projectDir), suite);
  return withSuite(`${getCommandName()} validate`, suite);
}

/** The command that runs every step of `suite` again. vv itself: npm would keep a `--force` meant for the script. */
export function forceCommandFor(suite: string): string {
  return withSuite(`${getCommandName()} validate --force`, suite);
}

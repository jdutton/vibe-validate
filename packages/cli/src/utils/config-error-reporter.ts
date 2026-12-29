/**
 * Shared configuration error reporting utility
 *
 * Provides consistent error formatting and suggestions across commands
 * (config, doctor, etc.)
 */

import { basename } from 'node:path';

import chalk from 'chalk';

import { getCommandName } from './command-name.js';
import { loadConfigWithErrors } from './config-loader.js';

export interface ConfigErrorDetails {
  fileName: string;
  errors: string[];
}

/** Every error of a config, one bullet each: the list `config --validate` and `doctor` both print. */
function listErrors({ errors }: ConfigErrorDetails, indent: string): string[] {
  return errors.map((error) => `${indent}• ${error}`);
}

/**
 * Display configuration validation errors with suggestions, on stderr
 */
export function displayConfigErrors(details: ConfigErrorDetails): void {
  const lines = [
    chalk.red(`❌ Configuration is invalid: ${details.fileName}`),
    '',
    chalk.yellow('Validation errors:'),
    ...listErrors(details, '  ').map((line) => chalk.gray(line)),
    '',
    chalk.blue('💡 Suggestions:'),
    chalk.gray('  • Check YAML syntax (indentation, colons, quotes)'),
    chalk.gray('  • See docs: https://github.com/jdutton/vibe-validate/blob/main/docs/skills/setting-up-projects/configuration-reference.md'),
    chalk.gray('  • View examples: https://github.com/jdutton/vibe-validate/tree/main/packages/cli/config-templates'),
    chalk.gray('  • Use JSON Schema in your IDE for autocomplete'),
  ];
  for (const line of lines) console.error(line);
}

/**
 * Print the errors of a config file that exists but does not load, to stderr
 *
 * `loadConfig` answers null for a missing file and for an invalid one; this
 * tells them apart.
 *
 * @returns Whether there was an invalid config to report
 */
export async function displayInvalidConfig(): Promise<boolean> {
  const { errors, filePath } = await loadConfigWithErrors();
  if (!errors || !filePath) return false;
  displayConfigErrors({ fileName: basename(filePath), errors });
  return true;
}

/**
 * Say why a command that needs a config has none: the file is invalid, with
 * its errors, or there is no file. Prints to stderr; the caller exits.
 */
export async function reportUnusableConfig(): Promise<void> {
  if (await displayInvalidConfig()) return;
  console.error(chalk.red('❌ No configuration found'));
  console.error(chalk.gray(`   Run: ${getCommandName()} init`));
}

/** The same errors as a `DoctorCheckResult`'s message and suggestion. */
export function formatDoctorConfigError(details: ConfigErrorDetails): { message: string; suggestion: string } {
  return {
    message: [`Found ${details.fileName} but it contains validation errors:`, ...listErrors(details, '     ')].join('\n'),
    suggestion: [
      'Fix validation errors shown above',
      'See configuration docs: https://github.com/jdutton/vibe-validate/blob/main/docs/skills/setting-up-projects/configuration-reference.md',
      'JSON Schema for IDE validation: https://raw.githubusercontent.com/jdutton/vibe-validate/main/packages/config/config.schema.json',
      'Example YAML configs: https://github.com/jdutton/vibe-validate/tree/main/packages/cli/config-templates',
    ].join('\n   '),
  };
}

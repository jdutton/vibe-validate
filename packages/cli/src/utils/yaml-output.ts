/**
 * YAML Output Utilities
 *
 * Shared utilities for outputting structured YAML results from CLI commands.
 * Ensures consistent formatting and proper stream flushing.
 *
 * @package @vibe-validate/cli
 */

import { stringify as stringifyYaml } from 'yaml';

/**
 * Write one YAML document to stdout, after its `---` line, and wait until it is
 * out: a caller that exits would otherwise cut it short.
 */
export async function outputYamlDocument(value: unknown): Promise<void> {
  // Small delay to ensure stderr is flushed
  await new Promise(resolve => setTimeout(resolve, 10));
  process.stdout.write('---\n');
  process.stdout.write(stringifyYaml(value));
  await flushStdout();
}

/** {@link outputYamlDocument}, with a closing `---` line. */
export async function outputYamlResult(result: unknown): Promise<void> {
  await outputYamlDocument(result);
  process.stdout.write('---\n');
  await flushStdout();
}

async function flushStdout(): Promise<void> {
  await new Promise<void>(resolve => {
    if (process.stdout.write('')) {
      resolve();
    } else {
      process.stdout.once('drain', resolve);
    }
  });
}

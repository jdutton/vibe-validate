/** The version of the running CLI, for `--version` and for the ledger records it writes. */

import { readFileSync } from 'node:fs';

/**
 * Read from package.json at runtime, which works from both `src` and `dist`.
 * In a development checkout (`VV_CONTEXT=dev`) it ends in `-dev`.
 */
export function readCliVersion(): string {
  try {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string };
    return process.env.VV_CONTEXT === 'dev' ? `${version}-dev` : version;
  } catch (error) {
    // package.json ships with the CLI, so this should not happen
    console.error(`Warning: Could not read package.json version (${error instanceof Error ? error.message : String(error)})`);
    return 'unknown';
  }
}

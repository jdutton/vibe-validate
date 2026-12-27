/**
 * Shared Test Helpers
 *
 * Common utilities for tests across all packages
 */

import { symlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir } from './path-helpers.js';

/**
 * Create a unique temporary test directory
 *
 * @returns Path to the created temporary directory
 *
 * @example
 * ```typescript
 * let testDir: string;
 * beforeEach(async () => {
 *   testDir = await createTempTestDir();
 * });
 * ```
 */
export async function createTempTestDir(): Promise<string> {
  // eslint-disable-next-line sonarjs/pseudo-random -- Safe for test directory uniqueness
  const testDir = join(normalizedTmpdir(), `vibe-validate-test-${Date.now()}-${Math.random()}`);
  await mkdir(testDir, { recursive: true });
  return testDir;
}

/**
 * Point the OS temp directory at a path until the test's environment is restored
 *
 * @param env - Vitest's `vi`; undo with `vi.unstubAllEnvs()`
 * @param path - The new temp directory; it need not exist
 */
export function useTempDirectory(env: { stubEnv(name: string, value: string): unknown }, path: string): void {
  // os.tmpdir() reads TMPDIR on POSIX, TEMP then TMP on Windows
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) env.stubEnv(name, path);
}

/**
 * Plant a directory link, as an attacker would where vibe-validate expects a folder
 *
 * @param path - Where the link goes
 * @param target - The directory it points at, created if missing
 * @returns The target, to check that nothing was written or deleted through the link
 */
export function plantDirectoryLink(path: string, target: string): string {
  mkdirSyncReal(target, { recursive: true, mode: 0o700 });
  // `junction` is ignored off Windows, and needs no privilege on Windows
  symlinkSync(target, path, 'junction');
  return target;
}

/**
 * Shared Test Helpers
 *
 * Common utilities for tests across all packages
 */

import { chmodSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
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
 * Fill directories with copies of what `build` made, on first use: starting git is slow on Windows
 *
 * @param afterAll - Vitest's `afterAll`, which removes the original
 * @param build - Fills an empty directory
 * @returns Copies the original into a directory
 */
export function directoryTemplate(afterAll: (remove: () => void) => void, build: (dir: string) => void): (dir: string) => void {
  let template: string | undefined;
  afterAll(() => {
    if (template !== undefined) rmSync(template, { recursive: true, force: true });
  });
  return (dir) => {
    if (template === undefined) {
      template = mkdtempSync(join(normalizedTmpdir(), 'vv-template-'));
      build(template);
    }
    cpSync(template, dir, { recursive: true });
  };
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

/** Damage the repository in `dir`: delete one loose object. */
export function deleteGitObject(dir: string, oid: string): void {
  const file = join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  // Git makes it read-only, and Windows deletes no such file
  chmodSync(file, 0o600);
  rmSync(file);
}

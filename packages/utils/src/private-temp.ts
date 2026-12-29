/**
 * The current user's private temp folder
 *
 * The OS temp directory may be shared by every local user, so anything under a
 * fixed name there can be created first by someone else, or be a planted
 * symlink. Everything vibe-validate writes to temp goes under one per-user
 * folder that is checked before use.
 *
 * @package @vibe-validate/utils
 */

import { lstatSync, type Stats } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir } from './path-helpers.js';

/**
 * A private temp folder cannot be created, or is not safe to use
 */
export class PrivateDirectoryError extends Error {
  /**
   * @param path - The folder level that was refused
   * @param reason - Why, phrased to follow the path
   */
  constructor(
    readonly path: string,
    reason: string,
  ) {
    // Where Node reads the temp directory from
    const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    super(`${path} ${reason}; set ${variable} to a directory only you can write`);
    this.name = 'PrivateDirectoryError';
  }
}

/**
 * Current user id, or undefined on Windows, which has none
 */
function getUserId(): number | undefined {
  return process.platform === 'win32' ? undefined : process.getuid?.();
}

/**
 * Windows username, reduced to characters that cannot add a path separator
 */
function getUserNamePart(): string {
  try {
    return userInfo().username.replaceAll(/[^A-Za-z0-9._-]/g, '_');
  } catch {
    // An account without a profile. The Windows temp directory is already per-user.
    return 'user';
  }
}

/**
 * Explain why an existing path is not a private directory of ours
 *
 * @param stats - `lstat` result, so a symlink (or Windows junction) shows as itself
 * @param uid - Expected owner; undefined skips the owner and mode checks (Windows,
 *   where the temp directory is already private to the user)
 * @returns The reason, or null when the directory is safe to use
 */
function findDirectoryProblem(stats: Stats, uid: number | undefined): string | null {
  if (stats.isSymbolicLink()) return 'is a symlink';
  if (!stats.isDirectory()) return 'is not a directory';
  if (uid === undefined) return null;
  if (stats.uid !== uid) return `is owned by another user (uid ${stats.uid})`;
  if ((stats.mode & 0o077) !== 0) {
    return `is open to other users (mode ${(stats.mode & 0o777).toString(8)}, expected 700)`;
  }
  return null;
}

/**
 * Create one directory level if missing, then check it is ours alone
 *
 * The check runs on the path we constructed. mkdirSyncReal's return value is a
 * realpath, which would hide a planted symlink. An existing directory is never
 * repaired: one that fails the check may not be ours to change.
 */
function ensurePrivateDirectory(path: string): void {
  let createError: Error | undefined;
  try {
    // Not recursive: that would accept whatever already sits at the path
    mkdirSyncReal(path, { mode: 0o700 });
  } catch (error) {
    // Usually EEXIST; the check below decides whether what exists is acceptable
    createError = error as Error;
  }

  let stats: Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    throw new PrivateDirectoryError(path, `cannot be used: ${(createError ?? (error as Error)).message}`);
  }

  const problem = findDirectoryProblem(stats, getUserId());
  if (problem) {
    throw new PrivateDirectoryError(path, problem);
  }
}

/**
 * Path of the current user's private temp folder, NOT created or checked
 *
 * `<tmpdir>/vibe-validate-<uid>` (the username on Windows). Only for naming
 * paths; call ensurePrivateTempDir before writing or deleting anything there.
 *
 * @returns Absolute path of the per-user folder
 */
export function privateTempRootPath(): string {
  return join(normalizedTmpdir(), `vibe-validate-${getUserId() ?? getUserNamePart()}`);
}

/**
 * Create and check the current user's private temp folder, or a folder inside it
 *
 * Each level is created with mode 0700 and must be a real directory that only
 * this user can access. That keeps other users out only if the temp directory
 * is private or has the sticky bit, as shared ones normally do. Without it,
 * another user could still replace the per-user folder after the check.
 *
 * @param levels - Folder names below the per-user folder; none for the folder itself
 * @returns The checked path
 * @throws PrivateDirectoryError naming the level that cannot be created or is not private
 */
export function ensurePrivateTempDir(...levels: string[]): string {
  let path = privateTempRootPath();
  // Parent first: nothing is created inside a level that has not been checked
  ensurePrivateDirectory(path);
  for (const level of levels) {
    path = join(path, level);
    ensurePrivateDirectory(path);
  }
  return path;
}

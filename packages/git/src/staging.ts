/**
 * Git Staging Detection
 *
 * Detects partially staged files to prevent validation mismatches.
 *
 * ## The Problem
 *
 * If a file has BOTH staged and unstaged changes:
 * 1. vibe-validate validates the FULL working tree state (staged + unstaged)
 * 2. git commit only commits the STAGED portion
 * 3. Result: Validated code != committed code
 *
 * ## Solution
 *
 * Pre-commit hook must detect and block partially staged files.
 * Users can:
 * - Stage all changes: `git add <file>`
 * - Unstage all changes: `git restore --staged <file>`
 * - Skip validation: `git commit --no-verify` (not recommended)
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { normalizePath } from '@vibe-validate/utils';

import { executeGitCommand } from './git-executor.js';
import { commitRepository } from './top-level.js';

const GIT_TIMEOUT = 30000;

/** What is being committed, wherever the process goes next. */
export interface Commit {
  /** Whether anything is staged, deletions and submodule pointers included */
  staged: boolean;
  /** The top level of the repository, absent outside one */
  topLevel?: string;
  /**
   * Absolute paths of the files whose staged content is committed: no deletions, submodule pointers or
   * symlinks to nowhere. One can be missing from the disk, as in a sparse checkout.
   */
  stagedFiles: string[];
  /** Files with both staged and unstaged changes, relative to their top level */
  partiallyStagedFiles: string[];
  /** Tracked files whose changes are all unstaged, relative to their top level: on disk, but not in the commit */
  unstagedFiles: string[];
  /** Files git neither tracks nor ignores, relative to their top level: on disk, but not in the commit */
  untrackedFiles: string[];
  /** The environment in which git answers for this commit from any directory */
  env: NodeJS.ProcessEnv;
}

/**
 * Read what is being committed. Call it where the command starts, before
 * anything changes the directory or git's variables.
 *
 * @returns Nothing staged outside a git repository
 * @throws Error if git cannot say inside a repository: that is not "none"
 */
export function readCommit(): Commit {
  try {
    const { topLevel: named, env } = commitRepository();
    const topLevel = normalizePath(named);
    const staged = listChanges(env, '--cached');
    const stagedNames = new Set(staged.map(({ file }) => file));
    // A conflicted file is listed twice
    const unstaged = [...new Set(listChanges(env).map(({ file }) => file))];
    return {
      staged: staged.length > 0,
      topLevel,
      stagedFiles: staged
        .map(({ file, mode }) => ({ path: join(topLevel, file), mode }))
        .filter(({ path, mode }) => mode !== DELETED && mode !== SUBMODULE && (mode !== SYMLINK || existsSync(path)))
        .map(({ path }) => path),
      partiallyStagedFiles: unstaged.filter((file) => stagedNames.has(file)),
      unstagedFiles: unstaged.filter((file) => !stagedNames.has(file)),
      untrackedFiles: listUntracked(env, topLevel),
      env,
    };
  } catch (error) {
    if (isOutsideRepository()) return { staged: false, stagedFiles: [], partiallyStagedFiles: [], unstagedFiles: [], untrackedFiles: [], env: process.env };
    throw error;
  }
}

const DELETED = '000000';
const SUBMODULE = '160000';
const SYMLINK = '120000';

const LISTING = {
  timeout: GIT_TIMEOUT,
  trimOutput: false,
  // Enumerating commands do not get to stop silently: at the 10 MiB default
  // a large staged changeset comes back truncated, and the shortfall reads
  // as "these files are not partially staged". Same ceiling and same reason
  // as the tree listing and the notes listing.
  maxBuffer: 256 * 1024 * 1024,
};

/** From the top level, since git lists only what is below the current directory. */
function listUntracked(env: NodeJS.ProcessEnv, topLevel: string): string[] {
  const { stdout } = executeGitCommand(['ls-files', '--others', '--exclude-standard', '-z'], { ...LISTING, env, cwd: topLevel });
  return stdout.split('\0').filter(Boolean);
}

/** Each changed path and its new mode, from `:<old mode> <mode> <old id> <id> <status>\0<path>\0`. */
function listChanges(env: NodeJS.ProcessEnv, ...options: string[]): Array<{ file: string; mode: string }> {
  // The user's diff.relative would drop files outside this folder, and a rename the name it had.
  // By setting: git before 2.28 rejects --no-relative, and ignores a setting it does not know.
  const { stdout } = executeGitCommand(['-c', 'diff.relative=false', 'diff', '--raw', '--no-renames', '-z', ...options], {
    ...LISTING,
    env,
  });
  return [...stdout.matchAll(/:\d+ (\d+) [^\0]*\0([^\0]+)\0/g)].map(([, mode = '', file = '']) => ({ file, mode }));
}

/** Whether git finds no repository at all, as opposed to one it cannot read. */
function isOutsideRepository(): boolean {
  // LC_ALL: the message is translated
  const { success, stderr } = executeGitCommand(['rev-parse', '--git-dir'], { ignoreErrors: true, env: { LC_ALL: 'C' } });
  return !success && stderr.includes('not a git repository (or any');
}

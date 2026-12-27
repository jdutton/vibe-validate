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

import { executeGitCommand } from './git-executor.js';
import { commitRepository } from './top-level.js';

const GIT_TIMEOUT = 30000;

/** What is being committed, wherever the process goes next. */
export interface Commit {
  /** Absolute paths of the staged files, without the deleted ones */
  stagedFiles: string[];
  /** Files with both staged and unstaged changes, relative to their top level */
  partiallyStagedFiles: string[];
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
    const { topLevel, env } = commitRepository();
    const staged = listChangedFiles(env, '--cached');
    const unstaged = new Set(staged.length > 0 ? listChangedFiles(env) : []);
    return {
      stagedFiles: staged.map((file) => join(topLevel, file)).filter((file) => existsSync(file)),
      partiallyStagedFiles: staged.filter((file) => unstaged.has(file)),
      env,
    };
  } catch (error) {
    if (isOutsideRepository()) return { stagedFiles: [], partiallyStagedFiles: [], env: process.env };
    throw error;
  }
}

function listChangedFiles(env: NodeJS.ProcessEnv, ...options: string[]): string[] {
  // The user's diff.relative would drop files outside this folder, and a rename the name it had
  const { stdout } = executeGitCommand(['diff', '--name-only', '--no-relative', '--no-renames', '-z', ...options], {
    env,
    timeout: GIT_TIMEOUT,
    trimOutput: false,
    // Enumerating commands do not get to stop silently: at the 10 MiB default
    // a large staged changeset comes back truncated, and the shortfall reads
    // as "these files are not partially staged". Same ceiling and same reason
    // as the tree listing and the notes listing.
    maxBuffer: 256 * 1024 * 1024
  });
  return stdout.split('\0').filter(Boolean);
}

/** Whether git finds no repository at all, as opposed to one it cannot read. */
function isOutsideRepository(): boolean {
  // LC_ALL: the message is translated
  const { success, stderr } = executeGitCommand(['rev-parse', '--git-dir'], { ignoreErrors: true, env: { LC_ALL: 'C' } });
  return !success && stderr.includes('not a git repository (or any');
}

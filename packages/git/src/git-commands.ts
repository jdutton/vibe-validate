/**
 * Git Command Utilities
 *
 * High-level git operations built on top of the secure git-executor.
 * These functions provide convenient access to common git commands.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { executeGitCommand, execGitCommand, tryGitCommand } from './git-executor.js';

/**
 * Check if the current directory is inside a git repository
 * @returns true if inside a git repository, false otherwise
 */
export function isGitRepository(): boolean {
  return tryGitCommand(['rev-parse', '--is-inside-work-tree']);
}

/**
 * Get the path to the .git directory
 * @returns The absolute path to the .git directory
 * @throws Error if not in a git repository
 */
export function getGitDir(): string {
  return execGitCommand(['rev-parse', '--git-dir']);
}

/**
 * Get the root directory of the git repository
 * @returns The absolute path to the repository root
 * @throws Error if not in a git repository
 */
export function getRepositoryRoot(): string {
  return execGitCommand(['rev-parse', '--show-toplevel']);
}

/**
 * Get the current branch name
 * @returns The name of the current branch, empty on a detached HEAD
 * @throws Error if git cannot say, as outside a repository
 */
export function getCurrentBranch(): string {
  // Not `rev-parse --abbrev-ref`: it answers `heads/<name>` when a tag has the name, too
  const { success, exitCode, error, stdout, stderr } = executeGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { ignoreErrors: true });
  const isDetached = exitCode === 1 && error === undefined;
  if (!success && !isDetached) throw new Error(`Cannot read the current branch: ${stderr}`);
  return stdout.replace(/^refs\/heads\//, '');
}

/**
 * Get the URL of a git remote
 * @param remote - The name of the remote (default: 'origin')
 * @returns The URL of the specified remote
 * @throws Error if remote doesn't exist
 */
export function getRemoteUrl(remote = 'origin'): string {
  return execGitCommand(['remote', 'get-url', remote]);
}

/**
 * Verify that a git reference exists
 * @param ref - The reference to verify (branch, tag, commit SHA, etc.)
 * @returns true if the reference exists, false otherwise
 */
export function verifyRef(ref: string): boolean {
  return tryGitCommand(['rev-parse', '--verify', ref]);
}

/**
 * Verify that a git reference exists (alternate form for backwards compatibility)
 * @param ref - The reference to verify
 * @returns The SHA of the reference if it exists
 * @throws Error if the reference doesn't exist
 */
export function verifyRefOrThrow(ref: string): string {
  return execGitCommand(['rev-parse', '--verify', ref]);
}

/**
 * Whether git is in the middle of a merge, of a rebase, or of both; neither
 * outside a repository.
 *
 * Git uses two different scratch directories depending on which rebase
 * backend is active: `rebase-merge` (interactive / default since git 2.26)
 * and `rebase-apply` (legacy `am`-based).
 */
export function operationsInProgress(): { merge: boolean; rebase: boolean } {
  const { success, stdout: gitDir } = executeGitCommand(['rev-parse', '--git-dir'], { ignoreErrors: true });
  const has = (name: string): boolean => success && existsSync(join(gitDir, name));
  return { merge: has('MERGE_HEAD'), rebase: has('rebase-merge') || has('rebase-apply') };
}

/**
 * Get diff statistics between two refs
 * @param baseRef - Base reference (e.g., 'origin/main')
 * @param headRef - Head reference (default: 'HEAD')
 * @returns Diff output from git diff --numstat
 */
export function getDiffStats(baseRef: string, headRef = 'HEAD'): string {
  return execGitCommand(['diff', '--numstat', `${baseRef}...${headRef}`]);
}

/**
 * Get commit count between two refs
 * @param baseRef - Base reference (e.g., 'origin/main')
 * @param headRef - Head reference (default: 'HEAD')
 * @returns Number of commits as string
 */
export function getCommitCount(baseRef: string, headRef = 'HEAD'): string {
  return execGitCommand(['rev-list', '--count', `${baseRef}...${headRef}`]);
}

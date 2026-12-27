/**
 * Two questions a git hook must not mix up, and the environment that answers each:
 * what is being committed ({@link commitRepository}), and what the checks test
 * ({@link projectGitEnv}).
 *
 * Git names the first through the variables it gives a hook. In the hooks of a
 * linked worktree or a separate git directory it sets `GIT_DIR` without
 * `GIT_WORK_TREE`, and then takes the current directory for the top level. For a
 * submodule it reads the top level from `core.worktree`.
 */

import { isAbsolute, resolve } from 'node:path';

import { normalizePath } from '@vibe-validate/utils';

import { stripGitEnv } from './git-env.js';
import { executeGitCommand } from './git-executor.js';
import { discoverRepository, type RepositoryLocation } from './temp-index.js';

const GIT_TIMEOUT = 30000;

/** The repository the inherited variables name, or without them the one around `dir`. */
function locate(dir?: string): RepositoryLocation {
  return discoverRepository({ timeout: GIT_TIMEOUT, cwd: dir, scrubGitEnv: dir !== undefined });
}

function isSameRepository(a: RepositoryLocation, b: RepositoryLocation): boolean {
  return normalizePath(a.gitDir) === normalizePath(b.gitDir);
}

/**
 * The environment that names `repository` from any directory. Git resolves the
 * relative paths in it against the current directory, except `GIT_INDEX_FILE`,
 * which it reads from what it takes for the top level.
 */
function envNaming(repository: RepositoryLocation, topLevel: string): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_DIR: repository.gitDir, GIT_WORK_TREE: topLevel };
  const bases = { GIT_COMMON_DIR: '', GIT_OBJECT_DIRECTORY: '', GIT_INDEX_FILE: repository.repoRoot };
  for (const [name, base] of Object.entries(bases)) {
    const value = process.env[name];
    if (value && !isAbsolute(value)) Object.assign(env, { [name]: resolve(base, value) });
  }
  return env;
}

const LOCATION_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];

/**
 * The environment for git commands about the project in `dir`: the repository
 * found around it, whatever repository the inherited variables name. The steps
 * run without those variables, so this is the repository they test.
 *
 * @returns The inherited environment when no variable names a repository, which
 *   costs no git command; with the variables made absolute when they name the
 *   project's repository; without them otherwise. Git then answers for `dir` by
 *   itself, or fails, as it would for a step.
 */
export function projectGitEnv(dir: string): NodeJS.ProcessEnv {
  if (LOCATION_VARIABLES.every((name) => process.env[name] === undefined)) return process.env;
  try {
    const named = locate();
    const around = locate(dir);
    if (isSameRepository(named, around)) return envNaming(named, around.repoRoot);
  } catch {
    // One of them has no answer, so they are not known to be the same
  }
  return stripGitEnv(process.env);
}

/**
 * The repository being committed: the one git's variables name here.
 *
 * @returns Its top level, and the environment that names it from any directory
 * @throws When git finds none, or would only guess its top level
 */
export function commitRepository(): { topLevel: string; env: NodeJS.ProcessEnv } {
  const named = locate();
  const topLevel = isGuess(named) ? lookUpTopLevel(named) : named.repoRoot;
  return { topLevel, env: envNaming(named, topLevel) };
}

/** Whether git only took the current directory for the top level. */
function isGuess({ gitDir, repoRoot }: RepositoryLocation): boolean {
  if (process.env['GIT_DIR'] === undefined || process.env['GIT_WORK_TREE'] !== undefined) return false;
  // Compared, not just read: git ignores the setting in a linked worktree
  const configured = executeGitCommand(['config', '--get', 'core.worktree'], { ignoreErrors: true }).stdout.trim();
  return !configured || normalizePath(resolve(gitDir, configured)) !== normalizePath(repoRoot);
}

function lookUpTopLevel(named: RepositoryLocation): string {
  let cause = 'another repository is there';
  try {
    const around = locate(process.cwd());
    if (isSameRepository(named, around)) return around.repoRoot;
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
  }
  throw new Error(`GIT_DIR is set without GIT_WORK_TREE, and its working tree was not found from ${process.cwd()}; set GIT_WORK_TREE to name it (${cause})`);
}

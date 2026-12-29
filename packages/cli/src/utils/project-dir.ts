/**
 * Where a command works: the directory of the config it found, wherever below
 * it the user stands, and the git repository around that directory, whatever
 * repository a git hook is committing to.
 */

import { projectGitEnv } from '@vibe-validate/git';

import { findConfigUp } from './config-loader.js';

/** Make the git variables of this process those of `env`. */
function setGitVariables(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('GIT_') && !(name in env)) delete process.env[name];
  }
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('GIT_')) process.env[name] = value;
  }
}

/**
 * Run a command in `dir` and on the repository around it, and return after it.
 * This comes before anything else that asks git about the project. What is being
 * committed is another question: ask it first (`readCommit`).
 */
export async function inRepository<T>(command: () => Promise<T>, dir: string = process.cwd()): Promise<T> {
  const startedIn = process.cwd();
  const inherited = { ...process.env };
  setGitVariables(projectGitEnv(dir));
  if (dir !== startedIn) process.chdir(dir);
  try {
    return await command();
  } finally {
    if (dir !== startedIn) process.chdir(startedIn);
    setGitVariables(inherited);
  }
}

/** {@link inRepository} from the config's directory; without a config the command stays where it is. */
export async function inProjectDir<T>(command: () => Promise<T>): Promise<T> {
  return inRepository(command, findConfigUp(process.cwd()) ?? process.cwd());
}

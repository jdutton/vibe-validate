/**
 * What the checks test: the repository around the project, in the environment
 * a command runs in, whatever repository the inherited variables name.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { normalizePath } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectGitEnv } from '../src/top-level.js';

import { createHookRepos, fixtureGit as git, type HookRepos, unsetEnv } from './helpers/hook-repos.js';

// Call-through spy, so every git process can be counted.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown> & { spawnSync: typeof spawnSync }>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

let repos: HookRepos;

function inherit(variables: Record<string, string>): void {
  for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value);
}

/** The names, not the values, of git's variables in the environment for `dir`. */
function gitVariables(dir: string): string[] {
  return Object.keys(projectGitEnv(dir)).filter((name) => name.startsWith('GIT_'));
}

beforeEach(() => {
  repos = createHookRepos();
});

afterEach(() => {
  repos.cleanup();
});

describe('projectGitEnv', () => {
  it('runs no git command when no variable names a repository', () => {
    process.chdir(repos.main);
    const spawned = vi.mocked(spawnSync);
    spawned.mockClear();
    expect(projectGitEnv(repos.main) === process.env).toBe(true);
    expect(spawned).not.toHaveBeenCalled();
  });

  it.each([
    // Git reads a relative index from what it takes for the top level
    ['GIT_DIR alone', { GIT_DIR: '../.git', GIT_INDEX_FILE: '../.git/index' }],
    ['GIT_WORK_TREE too', { GIT_DIR: '../.git', GIT_WORK_TREE: '..', GIT_INDEX_FILE: '.git/index' }],
    ['the index alone', { GIT_INDEX_FILE: '.git/index' }],
  ])("the project's own repository, in relative paths from a subfolder: made absolute (%s)", (_name, inherited) => {
    const { main } = repos;
    process.chdir(join(main, 'app'));
    inherit(inherited);
    const gitDir = join(main, '.git');
    const env = projectGitEnv(main);
    const paths = [env['GIT_DIR'], env['GIT_WORK_TREE'], env['GIT_INDEX_FILE']].map((path) => normalizePath(path ?? ''));
    expect(paths).toEqual([gitDir, main, join(gitDir, 'index')]);
  });

  it('another repository: none of its variables are left', () => {
    const { main, linked } = repos;
    const lib = join(main, 'lib');
    process.chdir(lib);
    const gitDir = git(lib, 'rev-parse', '--absolute-git-dir');
    inherit({ GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, 'index') });
    expect(gitVariables(main)).toEqual([]);
    expect(gitVariables(linked)).toEqual([]);
    // `git commit -a` in a repository inside the project names only its index
    unsetEnv('GIT_DIR');
    expect(gitVariables(main)).toEqual([]);
  });

  it('no repository around the project: git is left to say so', () => {
    process.chdir(repos.main);
    inherit({ GIT_DIR: join(repos.main, '.git') });
    expect(gitVariables(repos.scratch)).toEqual([]);
  });
});

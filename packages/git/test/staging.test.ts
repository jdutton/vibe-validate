/**
 * What is being committed. Real repositories: the answers depend on how git
 * itself reads the variables it gives a hook.
 */

import { appendFileSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalizePath } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCommit } from '../src/staging.js';

import { createHookRepos, fixtureGit as git, type HookRepos } from './helpers/hook-repos.js';

let repos: HookRepos;

beforeEach(() => {
  repos = createHookRepos();
});

afterEach(() => {
  repos.cleanup();
});

describe('readCommit', () => {
  it('lists staged files by absolute path, without deleted ones, and half-staged ones by name', () => {
    const { main } = repos;
    process.chdir(main);
    expect(readCommit()).toMatchObject({ stagedFiles: [], partiallyStagedFiles: [] });

    writeFileSync(join(main, 'na\u00efve name.txt'), 'new\n');
    appendFileSync(join(main, 'shared.txt'), 'staged\n');
    rmSync(join(main, 'app', 'source.txt'));
    git(main, 'add', '--all');
    const staged = [join(main, 'na\u00efve name.txt'), join(main, 'shared.txt')];
    expect(readCommit()).toMatchObject({ stagedFiles: staged, partiallyStagedFiles: [] });

    for (const file of staged) appendFileSync(file, 'not staged\n');
    expect(readCommit().partiallyStagedFiles).toEqual(['na\u00efve name.txt', 'shared.txt']);
  });

  it('finds a half-staged file outside the subfolder it starts in, whatever diff.relative says', () => {
    const { main } = repos;
    const shared = join(main, 'shared.txt');
    git(main, 'config', 'diff.relative', 'true');
    appendFileSync(shared, 'staged\n');
    git(main, 'add', '--all');
    appendFileSync(shared, 'not staged\n');
    process.chdir(join(main, 'app'));
    expect(readCommit()).toMatchObject({ stagedFiles: [shared], partiallyStagedFiles: ['shared.txt'] });
  });

  it('neither scans nor misses a file that leaves the repository but stays on disk', () => {
    const { main } = repos;
    process.chdir(main);
    git(main, 'rm', '-q', '--cached', 'shared.txt');
    expect(readCommit()).toMatchObject({ staged: true, stagedFiles: [], partiallyStagedFiles: [] });
  });

  it('lists a staged file that is not on disk and not deleted either', () => {
    const { main } = repos;
    process.chdir(main);
    appendFileSync('shared.txt', 'staged\n');
    git(main, 'add', '--all');
    git(main, 'update-index', '--skip-worktree', 'shared.txt');
    rmSync('shared.txt');
    expect(readCommit()).toMatchObject({ stagedFiles: [join(main, 'shared.txt')], partiallyStagedFiles: [] });
  });

  it('leaves out a symlink to nowhere, which has no content to scan', () => {
    const { main } = repos;
    process.chdir(main);
    // Staged as an object, since Windows may not let a test create a symlink
    writeFileSync('target.txt', 'nowhere');
    const target = git(main, 'hash-object', '-w', 'target.txt');
    rmSync('target.txt');
    git(main, 'update-index', '--add', '--cacheinfo', `120000,${target},link`);
    git(main, 'update-index', '--skip-worktree', 'link');
    expect(readCommit()).toMatchObject({ staged: true, stagedFiles: [], partiallyStagedFiles: [] });
  });

  it('counts a submodule pointer as staged, but not as a file to scan', () => {
    const { main } = repos;
    git(join(main, 'lib'), 'commit', '-q', '--allow-empty', '-m', 'next');
    git(main, 'add', 'lib');
    process.chdir(main);
    expect(readCommit()).toMatchObject({ staged: true, stagedFiles: [], partiallyStagedFiles: [] });
  });

  it('names files by one spelling of the top level, however GIT_WORK_TREE spells it', (context) => {
    const { main } = repos;
    const otherCase = join(repos.scratch, 'MAIN');
    // Only a file system that ignores case has the second spelling
    if (!existsSync(otherCase)) context.skip();
    appendFileSync(join(main, 'shared.txt'), 'staged\n');
    git(main, 'add', '--all');
    process.chdir(main);
    vi.stubEnv('GIT_DIR', join(main, '.git'));
    vi.stubEnv('GIT_WORK_TREE', otherCase);
    expect(readCommit()).toMatchObject({ topLevel: main, stagedFiles: [join(main, 'shared.txt')] });
  });

  it('finds a half-staged file that was moved', () => {
    const { main } = repos;
    process.chdir(main);
    appendFileSync('shared.txt', 'staged\n');
    git(main, 'add', '--all');
    renameSync('shared.txt', 'moved.txt');
    git(main, 'add', '--intent-to-add', 'moved.txt');
    expect(readCommit().partiallyStagedFiles).toEqual(['shared.txt']);
  });

  it.each([
    ['a linked worktree, from a subfolder', () => repos.linked, () => join(repos.linked, 'app')],
    ['a submodule, from the superproject', () => join(repos.main, 'lib'), () => repos.main],
  ])('reads the repository GIT_DIR names: %s', (_name, committedOf, startedIn) => {
    const committed = committedOf();
    appendFileSync(join(committed, 'app', 'source.txt'), 'staged\n');
    git(committed, 'add', '--all');
    appendFileSync(join(committed, 'app', 'source.txt'), 'not staged\n');

    process.chdir(startedIn());
    vi.stubEnv('GIT_DIR', git(committed, 'rev-parse', '--absolute-git-dir'));
    const { stagedFiles, partiallyStagedFiles, env } = readCommit();
    expect(stagedFiles).toEqual([join(committed, 'app', 'source.txt')]);
    expect(partiallyStagedFiles).toEqual(['app/source.txt']);
    expect(normalizePath(env['GIT_WORK_TREE'] ?? '')).toBe(committed);
  });

  it('refuses to guess the working tree: a linked worktree of a submodule, from outside it', () => {
    const linked = join(repos.scratch, 'linked-lib');
    git(join(repos.main, 'lib'), 'worktree', 'add', '-q', '-b', 'other', linked);
    vi.stubEnv('GIT_DIR', git(linked, 'rev-parse', '--absolute-git-dir'));
    process.chdir(linked);
    expect(normalizePath(readCommit().env['GIT_WORK_TREE'] ?? '')).toBe(linked);
    process.chdir(repos.scratch);
    expect(() => readCommit()).toThrow(/GIT_DIR is set without GIT_WORK_TREE/);
  });

  it('throws when git cannot answer inside a repository, and has nothing to say outside one', () => {
    process.chdir(repos.main);
    writeFileSync(join(repos.main, '.git', 'index'), 'not an index');
    expect(() => readCommit()).toThrow(/index/);
    process.chdir(repos.scratch);
    expect(readCommit()).toMatchObject({ stagedFiles: [], partiallyStagedFiles: [] });
  });
});

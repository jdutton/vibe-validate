/**
 * What is being committed. Real repositories: the answers depend on how git
 * itself reads the variables it gives a hook.
 */

import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { normalizePath } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeGitCommand } from '../src/git-executor.js';
import { compareWithCommit, readCommit } from '../src/staging.js';
import { getGitTreeHash } from '../src/tree-hash.js';

import { createHookRepos, fixtureGit as git, type HookRepos } from './helpers/hook-repos.js';

/** The hash of no tree here */
const OTHER_TREE = '1'.repeat(40);
const THE_SAME = { isWhatWasChecked: true, unstagedFiles: [], untrackedFiles: [], submodules: [] };
const DIFFERENT = { ...THE_SAME, isWhatWasChecked: false };
const UNKNOWN = { ...THE_SAME, isWhatWasChecked: undefined };

let repos: HookRepos;

// The first one builds the repositories with many git processes: on Windows that needs as long as a test may take
beforeEach(() => {
  repos = createHookRepos();
}, 60_000);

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
    writeFileSync(join(committed, 'new.txt'), 'new\n');

    process.chdir(startedIn());
    vi.stubEnv('GIT_DIR', git(committed, 'rev-parse', '--absolute-git-dir'));
    const commit = readCommit();
    const { stagedFiles, partiallyStagedFiles, env } = commit;
    expect(compareWithCommit(OTHER_TREE, commit).untrackedFiles).toEqual(['new.txt']);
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

describe('compareWithCommit', () => {
  /** Compare what git would commit with the working tree. */
  const compare = async (): Promise<ReturnType<typeof compareWithCommit>> => compareWithCommit((await getGitTreeHash()).hash);

  it.each(['.', 'app'])('names the files that the commit leaves out, from %s', async (folder) => {
    const { main } = repos;
    writeFileSync(join(main, '.git', 'info', 'exclude'), '*.log\n');
    writeFileSync(join(main, 'ignored.log'), 'x\n');
    process.chdir(join(main, folder));
    expect(await compare()).toEqual(THE_SAME);

    appendFileSync(join(main, 'shared.txt'), 'staged\n');
    git(main, 'add', 'shared.txt');
    expect(await compare()).toEqual(THE_SAME);

    appendFileSync(join(main, 'shared.txt'), 'not staged\n');
    rmSync(join(main, 'app', 'source.txt'));
    writeFileSync(join(main, 'na\u00efve name.txt'), 'new\n');
    writeFileSync(join(main, 'app', 'new.txt'), 'new\n');
    expect(await compare()).toEqual({
      ...DIFFERENT, unstagedFiles: ['app/source.txt', 'shared.txt'], untrackedFiles: ['app/new.txt', 'na\u00efve name.txt'],
    });
  });

  it.each(['--skip-worktree', '--assume-unchanged'])('sees an edit that %s hides, but not a missing file', async (flag) => {
    const { main } = repos;
    process.chdir(main);
    git(main, 'update-index', flag, 'shared.txt');
    expect(await compare()).toEqual(THE_SAME);
    appendFileSync('shared.txt', 'hidden\n');
    expect(await compare()).toEqual(DIFFERENT);
  });

  it('is the same with a file that a sparse checkout leaves out', async () => {
    const { main } = repos;
    process.chdir(main);
    git(main, 'update-index', '--skip-worktree', 'shared.txt');
    rmSync('shared.txt');
    expect(await compare()).toEqual(THE_SAME);
  });

  it.each([
    ['an untracked file', () => writeFileSync(join('lib', 'new.txt'), 'new\n'), true],
    ['an edited file', () => appendFileSync(join('lib', 'shared.txt'), 'edited\n'), true],
    ['another commit', () => git('lib', 'commit', '-q', '--allow-empty', '-m', 'next'), false],
  ])('names a submodule with %s, whatever the project ignores', async (_name, change, isWhatWasChecked) => {
    const { main } = repos;
    process.chdir(main);
    git(main, 'config', 'submodule.lib.ignore', 'all');
    change();
    expect(await compare()).toEqual({ ...THE_SAME, isWhatWasChecked, submodules: ['lib'] });
  });

  it('reads the index of the commit, which can be another than the one of the repository', () => {
    const { main } = repos;
    process.chdir(main);
    writeFileSync('new.txt', 'new\n');
    copyFileSync(join('.git', 'index'), join('.git', 'commit-index'));
    git(main, 'add', 'new.txt');
    const tree = git(main, 'write-tree');
    expect(compareWithCommit(tree)).toEqual(THE_SAME);
    vi.stubEnv('GIT_INDEX_FILE', join(main, '.git', 'commit-index'));
    expect(compareWithCommit(tree)).toEqual({ ...DIFFERENT, untrackedFiles: ['new.txt'] });
  });

  it.each([
    ['the main worktree', () => repos.main, () => '.git/index'],
    ['a linked worktree', () => repos.linked, () => join(repos.main, '.git', 'worktrees', 'linked', 'index')],
    ['a split index', () => { git(repos.main, 'update-index', '--split-index'); return repos.main; }, () => '.git/index'],
    ['a sparse index', () => { git(repos.main, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'app'); return repos.main; }, () => '.git/index'],
    ['the index of a commit', () => {
      copyFileSync(join(repos.main, '.git', 'index'), join(repos.main, '.git', 'commit-index'));
      vi.stubEnv('GIT_INDEX_FILE', join(repos.main, '.git', 'commit-index'));
      return repos.main;
    }, () => '.git/commit-index'],
  ])('leaves the index as it is, and compares while another git holds it: %s', (_name, prepare, indexOf) => {
    process.chdir(prepare());
    const index = indexOf();
    const source = join('app', 'source.txt');
    writeFileSync('shared.txt', 'staged\n');
    writeFileSync(source, 'staged\n');
    executeGitCommand(['add', 'shared.txt', source]);
    // Without the trees that write-tree adds
    const staged = readFileSync(index);
    const tree = executeGitCommand(['write-tree']).stdout;
    writeFileSync(index, staged);
    // As long, and in the same second. The other file changes only its time.
    writeFileSync('shared.txt', 'STAGED\n');
    writeFileSync(source, 'staged\n');

    const expected = { ...THE_SAME, unstagedFiles: ['shared.txt'] };
    expect(compareWithCommit(tree)).toEqual(expected);
    expect(readFileSync(index).equals(staged)).toBe(true);
    writeFileSync(`${index}.lock`, '');
    expect(compareWithCommit(tree)).toEqual(expected);
    expect(readdirSync(dirname(index)).filter((file) => file.includes('temp-index'))).toEqual([]);
  });

  it('does not know, rather than fail, when git cannot answer', async () => {
    const { main } = repos;
    process.chdir(main);
    const { hash } = await getGitTreeHash();
    expect(compareWithCommit('unknown')).toMatchObject({ isWhatWasChecked: undefined });

    git(main, 'config', 'submodule.lib.ignore', 'all');
    // Removed first: git hides this file on Windows, which refuses to overwrite a hidden one
    rmSync(join('lib', '.git'));
    writeFileSync(join('lib', '.git'), 'gitdir: nowhere\n');
    expect(compareWithCommit(hash)).toEqual(UNKNOWN);

    writeFileSync(join('.git', 'index'), 'not an index');
    expect(compareWithCommit(hash)).toEqual(UNKNOWN);
    process.chdir(repos.scratch);
    expect(compareWithCommit(hash)).toEqual(UNKNOWN);
  });

  it('does not know while a conflict leaves git no tree to commit, and names the file', () => {
    const { main } = repos;
    process.chdir(main);
    const blob = git(main, 'rev-parse', 'HEAD:shared.txt');
    executeGitCommand(['update-index', '--index-info'], { stdin: [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tshared.txt\n`).join('') });
    expect(compareWithCommit(OTHER_TREE)).toMatchObject({ isWhatWasChecked: undefined, unstagedFiles: ['shared.txt'] });
  });
});

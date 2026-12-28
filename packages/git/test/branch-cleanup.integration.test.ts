/** Which branches a cleanup deletes, in real repositories: only GitHub is faked. */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalizedTmpdir, normalizePath } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupBranches, detectDefaultBranch } from '../src/branch-cleanup.js';

import { fixtureGit as git, unsetEnv } from './helpers/hook-repos.js';

const github = vi.hoisted(() => ({ installed: true, loggedIn: true }));
vi.mock('@vibe-validate/utils', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  isToolAvailable: () => github.installed,
}));
vi.mock('../src/gh-commands.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  listPullRequests: () => {
    if (!github.loggedIn) throw new Error('gh auth login');
    return [];
  },
}));

const startedIn = process.cwd();
let repo: string;

/** A commit on a new branch that starts at the current one. */
function commitOnNew(branch: string): void {
  git(repo, 'checkout', '-q', '-b', branch);
  git(repo, 'commit', '-q', '--allow-empty', '-m', `work on ${branch}`);
}

/** Make `branch` the default branch of the remote, as a clone records it. */
function setRemoteDefault(branch: string): void {
  git(repo, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`);
}

function localBranches(): string[] {
  return git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').map((ref) => ref.trim().replace('refs/heads/', ''));
}

/** A branch with two commits that main lacks, the last one from 2020. */
function createOldBranch(): void {
  commitOnNew('old');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'last', '--date=2020-01-01T00:00:00Z');
  git(repo, 'checkout', '-q', 'main');
}

async function assessOldBranch(): Promise<string> {
  const { needsReview, autoDeleted } = await cleanupBranches();
  expect(autoDeleted).toEqual([]);
  expect(needsReview.map(({ name, verification }) => [name, verification.commitsNotInDefault])).toEqual([['old', 2]]);
  return needsReview[0]?.assessment ?? '';
}

beforeEach(() => {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith('GIT_'))) unsetEnv(name);
  repo = normalizePath(mkdtempSync(join(normalizedTmpdir(), 'vv-cleanup-')));
  git(repo, 'init', '-q');
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  // Outranks the machine's setting, and names no branch here
  git(repo, 'config', 'init.defaultBranch', 'unused');
  process.chdir(repo);
});

afterEach(() => {
  Object.assign(github, { installed: true, loggedIn: true });
  process.chdir(startedIn);
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
});

describe("cleanup with a remote default branch that is not 'main'", () => {
  it.each(['trunk', 'release/next'])('protects %s and compares with it', async (trunk) => {
    git(repo, 'branch', trunk);
    setRemoteDefault(trunk);
    // Merged into main only
    commitOnNew('only-in-main');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--ff-only', 'only-in-main');
    // Merged into the default branch only
    git(repo, 'checkout', '-q', trunk);
    commitOnNew('done');
    git(repo, 'checkout', '-q', trunk);
    git(repo, 'merge', '-q', '--ff-only', 'done');

    const { context, autoDeleted } = await cleanupBranches();

    expect(context.defaultBranch).toBe(trunk);
    expect(autoDeleted.map(({ name }) => name)).toEqual(['done']);
    expect(localBranches()).toEqual(['main', 'only-in-main', trunk]);
  });

  it('does not delete a branch that is merged only into the branch it runs on', async () => {
    git(repo, 'branch', 'trunk');
    setRemoteDefault('trunk');
    commitOnNew('only-in-main');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--ff-only', 'only-in-main');

    expect((await cleanupBranches()).autoDeleted).toEqual([]);
    expect(localBranches()).toContain('only-in-main');
  });

  it('ignores it when there is no such local branch', () => {
    setRemoteDefault('trunk');
    expect(detectDefaultBranch()).toBe('main');
  });

  it.each(['main', 'master'])('stops when the remote renamed its default branch, rather than take %s', async (alsoLocal) => {
    git(repo, 'checkout', '-q', '-B', alsoLocal);
    git(repo, 'branch', 'trunk');
    setRemoteDefault('master');
    git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/master');

    await expect(cleanupBranches()).rejects.toThrow('git remote set-head origin --auto');
    expect(localBranches()).toContain('trunk');
  });
});

describe('an old branch that is not merged', () => {
  it('is not called safe to delete when it was never pushed: this may be the only copy', async () => {
    createOldBranch();
    const assessment = await assessOldBranch();
    expect(assessment).toContain('exists only in this clone');
    expect(assessment).toContain('The default branch lacks 2 commits of it');
    expect(assessment).not.toContain('safe to delete');
  });

  it('is not called safe to delete when its remote branch is gone: later commits may be unpushed', async () => {
    createOldBranch();
    git(repo, 'config', 'branch.old.remote', 'origin');
    git(repo, 'config', 'branch.old.merge', 'refs/heads/old');
    const assessment = await assessOldBranch();
    expect(assessment).toContain('The default branch lacks 2 commits of it');
    expect(assessment).not.toMatch(/safe to delete|No unpushed commits|GitHub/);
  });
});

describe('a branch with the name of something else', () => {
  it('is told apart from a file in the current folder, and so is the default branch', async () => {
    createOldBranch();
    git(repo, 'checkout', '-q', '-b', 'done');
    for (const name of ['old', 'done', 'main']) writeFileSync(join(repo, name), 'a file\n');

    const { context, autoDeleted, needsReview } = await cleanupBranches();

    expect(context).toMatchObject({ switchedBranch: true, currentBranch: 'main' });
    expect(autoDeleted.map(({ name }) => name)).toEqual(['done']);
    expect(needsReview.map(({ name }) => name)).toEqual(['old']);
  });

  it('is told apart from a tag, which git would take first', async () => {
    createOldBranch();
    git(repo, 'tag', 'old', 'main');
    await assessOldBranch();
  });
});

describe('cleanup without a plain current branch', () => {
  it('stays on a detached HEAD, and deletes merged branches all the same', async () => {
    git(repo, 'branch', 'done');
    git(repo, 'checkout', '-q', '--detach');

    const { context, autoDeleted } = await cleanupBranches();

    expect(context).toMatchObject({ defaultBranch: 'main', switchedBranch: false });
    expect(context).not.toHaveProperty('currentBranch');
    expect(autoDeleted.map(({ name }) => name)).toEqual(['done']);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });

  it('leaves and deletes a merged branch that shares its name with a tag', async () => {
    git(repo, 'checkout', '-q', '-b', 'done');
    git(repo, 'tag', 'done');

    const { context, autoDeleted } = await cleanupBranches();

    expect(context).toMatchObject({ previousBranch: 'done', currentBranch: 'main', switchedBranch: true });
    expect(autoDeleted.map(({ name }) => name)).toEqual(['done']);
    expect(localBranches()).toEqual(['main']);
  });
});

describe('a deleted branch', () => {
  it('comes back with the command shown for it, though no reflog names it', async () => {
    createOldBranch();
    const tip = git(repo, 'rev-parse', 'refs/heads/old');
    git(repo, 'reflog', 'expire', '--expire=all', '--all');

    const { needsReview: [old], recoveryInfo } = await cleanupBranches();

    expect(old).toMatchObject({ deleteCommand: 'git branch -D old', recoveryCommand: `git branch old ${tip}` });
    expect(recoveryInfo).toContain('git branch <name> <SHA>');
    expect(recoveryInfo).not.toMatch(/reflog|30 days/);
    git(repo, 'branch', '-D', 'old');
    git(repo, 'branch', 'old', tip);
    expect(localBranches()).toContain('old');
  });

  it.skipIf(process.platform === 'win32').each([
    "it's;$(touch&pwned)`id`",
    '#1|x<y>z',
    '-D',
    '--force',
  ])('named %s goes and comes back with the commands shown, pasted into a shell', async (name) => {
    createOldBranch();
    const tip = git(repo, 'rev-parse', 'refs/heads/old');
    git(repo, 'update-ref', `refs/heads/${name}`, tip);
    git(repo, 'branch', '-D', 'old');
    const { needsReview: [found] } = await cleanupBranches();
    const paste = (command = '') => spawnSync(command, { shell: true, cwd: repo, encoding: 'utf8' });

    expect(paste(found?.deleteCommand)).toMatchObject({ status: 0 });
    expect(localBranches()).toEqual(['main']);
    expect(paste(found?.recoveryCommand)).toMatchObject({ status: 0, stderr: '' });
    expect(git(repo, 'rev-parse', `refs/heads/${name}`)).toBe(tip);
  });

  it('is deleted by its name also when that looks like an option', async () => {
    git(repo, 'update-ref', 'refs/heads/-r', 'HEAD');
    expect((await cleanupBranches()).autoDeleted.map(({ name }) => name)).toEqual(['-r']);
    expect(localBranches()).toEqual(['main']);
  });
});

describe('cleanup without an answer from GitHub', () => {
  it.each([{ installed: false }, { loggedIn: false }])('changes nothing, not even the branch it is on (%o)', async (state) => {
    Object.assign(github, state);
    git(repo, 'checkout', '-q', '-b', 'done');

    await expect(cleanupBranches()).rejects.toThrow('gh');

    expect(git(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/done');
    expect(localBranches()).toEqual(['done', 'main']);
  });
});

describe('a merged branch that another worktree has checked out', () => {
  it('is not deleted, and an old one needs review', async () => {
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'old', '--date=2020-01-01T00:00:00Z');
    git(repo, 'branch', 'elsewhere');
    git(repo, 'worktree', 'add', '-q', join(repo, '.git', 'elsewhere'), 'elsewhere');

    const { autoDeleted, needsReview } = await cleanupBranches();

    expect(autoDeleted).toEqual([]);
    expect(needsReview.map(({ name }) => name)).toEqual(['elsewhere']);
    expect(needsReview[0]?.assessment).toContain('The default branch has every commit of it');
  });
});

describe('cleanup --dry-run', () => {
  it('stays on a branch that it would delete, and says so', async () => {
    setRemoteDefault('main');
    git(repo, 'checkout', '-q', '-b', 'done');
    git(repo, 'branch', 'also-done');
    const reflog = git(repo, 'reflog', 'show', 'HEAD');

    const { context, wouldDelete, autoDeleted } = await cleanupBranches({ dryRun: true });

    expect(git(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/done');
    expect(git(repo, 'reflog', 'show', 'HEAD')).toBe(reflog);
    expect(localBranches()).toEqual(['also-done', 'done', 'main']);
    expect(context).toMatchObject({ currentBranch: 'done', defaultBranch: 'main', switchedBranch: false });
    expect(context.previousBranch).toBeUndefined();
    expect(autoDeleted).toEqual([]);
    expect(wouldDelete?.map(({ name }) => name)).toEqual(['also-done', 'done']);

    // The run it previews does just that
    expect((await cleanupBranches()).autoDeleted.map(({ name }) => name)).toEqual(['also-done', 'done']);
  });
});

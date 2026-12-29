/** A branch keeps its name when a tag has the same one: `--abbrev-ref` would answer `heads/<name>`. */

import { afterAll, beforeAll, expect, it } from 'vitest';

import { checkBranchSync } from '../src/branch-sync.js';
import { revParseDisplay } from '../src/ledger-plumbing.js';
import { getUpstreamRef } from '../src/tracking-branch.js';

import { createHookRepos, fixtureGit as git, type HookRepos } from './helpers/hook-repos.js';

/** The branch of the linked worktree */
const BRANCH = 'other';
let repos: HookRepos;

beforeAll(() => {
  repos = createHookRepos();
  git(repos.linked, 'tag', BRANCH);
  git(repos.linked, 'config', `branch.${BRANCH}.remote`, 'origin');
  git(repos.linked, 'config', `branch.${BRANCH}.merge`, `refs/heads/${BRANCH}`);
  process.chdir(repos.linked);
});

afterAll(() => {
  repos.cleanup();
});

it('in the display fields of a record', () => {
  expect(revParseDisplay().branch).toBe(BRANCH);
});

it('in the branch sync check', async () => {
  expect((await checkBranchSync({ skipFetch: true })).currentBranch).toBe(BRANCH);
});

it('for the upstream to fetch, which its configuration names', () => {
  expect(getUpstreamRef()).toEqual({ remote: 'origin', branch: BRANCH });
});

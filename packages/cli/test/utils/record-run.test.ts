/**
 * What a run leaves in the ledger, and what it says when something is left out.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ValidationResult } from '@vibe-validate/core';
import * as git from '@vibe-validate/git';
import { decide } from '@vibe-validate/history';
import { mkdirSyncReal } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkingTree } from '../../src/utils/ledger-answer.js';
import { createRunId, recordRun, type FinishedRun } from '../../src/utils/record-run.js';
import { buildRequest } from '../../src/utils/request.js';
import { createLedgerConfig, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { readLedgerRecords, stepNamesOf } from '../helpers/marker-fixture.js';
import { createRun } from '../helpers/suite-fixtures.js';

vi.mock('@vibe-validate/git', async () => {
  const actual = await vi.importActual<typeof git>('@vibe-validate/git');
  return { ...actual, getGitTreeHash: vi.fn(actual.getGitTreeHash), diffNameOnly: vi.fn(actual.diffNameOnly) };
});

const OTHER_TREE = 'a'.repeat(40) as git.TreeHash;
const LIB_AT_A = { 'vendor/lib': OTHER_TREE };
const LIB_AT_B = { 'vendor/lib': 'b'.repeat(40) as git.TreeHash };

interface Recorded {
  result?: ValidationResult;
  /** What differs from the real hash before the run, and after it. */
  before?: Partial<WorkingTree>;
  after?: Partial<git.TreeHashResult> | Error;
  whileRunning?: () => void;
  /** What became of the lock; by default it was held throughout. */
  whyNoPasses?: FinishedRun['whyNoPasses'];
}

const heldThroughout: FinishedRun['whyNoPasses'] = () => {};

/** The hash of the repository as committed, the same in every test. */
let committed: git.TreeHashResult | undefined;

async function record(dir: string, { result = createRun(true), before, after, whileRunning, whyNoPasses = heldThroughout }: Recorded = {}): ReturnType<typeof recordRun> {
  committed ??= await git.getGitTreeHash();
  const hash = whileRunning ? await git.getGitTreeHash() : { ...committed, topLevel: dir };
  const hashBefore = { ...hash, ...before };
  whileRunning?.();
  if (after instanceof Error) vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(after);
  else if (after) vi.mocked(git.getGitTreeHash).mockResolvedValueOnce({ ...hash, ...after });
  return recordRun({
    runId: createRunId(),
    startedAt: new Date().toISOString(),
    command: 'validate',
    flags: [],
    request: buildRequest(createLedgerConfig(), dir, 'default', hashBefore),
    hashBefore,
    result,
    whyNoPasses,
  });
}

/** What a later command on the same tree is told about `lint`, with the submodules at `submodules`. */
async function lintAnswer(dir: string, submodules: git.SubmoduleMap): Promise<string | undefined> {
  if (committed === undefined) throw new Error('nothing was recorded');
  const request = buildRequest(createLedgerConfig(), dir, 'commit', { ...committed, topLevel: dir, submodules }).decision;
  const decision = decide(request, await git.readLedgerNote(request.tree));
  return decision.kind === 'hit' ? 'covered' : [...decision.uncovered.values()][0]?.code;
}

describe('recordRun', () => {
  let repo: LedgerRepo;

  beforeEach(() => {
    repo = setupLedgerRepo();
  });

  afterEach(() => {
    repo.cleanup();
  });

  it('records only the steps that executed', async () => {
    const result = createRun(true);
    result.phases?.[0]?.steps.push(
      { name: 'unit', provenance: 'not-run', durationSecs: 0, reason: 'skipped' },
    );
    expect(await record(repo.dir, { result })).toEqual([]);
    expect(readLedgerRecords(repo.dir).map((entry) => stepNamesOf(entry))).toEqual([['lint']]);
  });

  it('withholds a pass but keeps a failure when the tree changed', async () => {
    const change = () => writeFileSync('changed.txt', 'x\n');
    expect(await record(repo.dir, { whileRunning: change })).toEqual([{ reason: 'tree-changed', changedPaths: ['changed.txt'] }]);
    writeFileSync('changed.txt', 'y\n');
    await record(repo.dir, { result: createRun(false), whileRunning: () => writeFileSync('changed.txt', 'z\n') });
    expect(readLedgerRecords(repo.dir).flatMap((entry) => entry.steps.map((step: { outcome: string }) => step.outcome))).toEqual(['failed']);
  });

  it('treats a changed submodule as a changed tree', async () => {
    expect(await record(repo.dir, { before: { submodules: LIB_AT_A } })).toEqual([
      { reason: 'tree-changed', changedPaths: ['vendor/lib'] },
    ]);
  });

  it('withholds a pass but keeps a failure when the lock was lost, even during the hash after the run', async () => {
    const lost = { reason: 'lock-lost' } as const;
    const whyNoPasses = () => (vi.mocked(git.getGitTreeHash).mock.calls.length > 0 ? lost : undefined);
    for (const result of [createRun(true), createRun(false)]) {
      vi.mocked(git.getGitTreeHash).mockClear();
      expect(await record(repo.dir, { result, whyNoPasses })).toEqual([lost]);
    }
    expect(readLedgerRecords(repo.dir)).toMatchObject([{ passesWithheld: 'lock-lost', steps: [{ outcome: 'failed' }] }]);
  });

  it('gives every reason when the tree changed and the run had no lock', async () => {
    const change = () => writeFileSync('changed.txt', 'x\n');
    const reasons = await record(repo.dir, { whileRunning: change, whyNoPasses: () => ({ reason: 'no-lock' }) });
    expect(reasons.map(({ reason }) => reason)).toEqual(['tree-changed', 'no-lock']);
  });

  it('says why the submodule state is unknown', async () => {
    expect(await record(repo.dir, { before: { submodules: 'unknown', submoduleUnknownCause: 'vendor/lib is not registered' } })).toEqual([
      { reason: 'submodule-state-unknown', cause: 'vendor/lib is not registered' },
    ]);
  });

  it.each<[string, Recorded]>([
    ['moved from A to B', { before: { submodules: LIB_AT_A }, after: { submodules: LIB_AT_B } }],
    ['became unknown', { before: { submodules: LIB_AT_A }, after: { submodules: 'unknown' } }],
    ['was unknown', { before: { submodules: 'unknown' }, after: { submodules: LIB_AT_B } }],
  ])('a failure while the submodule %s outweighs an older pass at B', async (_name, during) => {
    await record(repo.dir, { before: { submodules: LIB_AT_B }, after: { submodules: LIB_AT_B } });
    expect(await lintAnswer(repo.dir, LIB_AT_B)).toBe('covered');

    await record(repo.dir, { ...during, result: createRun(false) });
    expect(await lintAnswer(repo.dir, LIB_AT_B)).toBe('failed');
  });

  it('keeps a failure under its submodule map when nothing moved', async () => {
    const still = { before: { submodules: LIB_AT_B }, after: { submodules: LIB_AT_B } };
    await record(repo.dir, still);
    await record(repo.dir, { before: { submodules: LIB_AT_A }, after: { submodules: LIB_AT_A }, result: createRun(false) });
    expect(await lintAnswer(repo.dir, LIB_AT_A)).toBe('failed');
    expect(await lintAnswer(repo.dir, LIB_AT_B)).toBe('covered');
  });

  it('keeps a failure when the changed paths cannot be listed', async () => {
    vi.mocked(git.diffNameOnly).mockImplementationOnce(() => {
      throw new Error('bad object');
    });
    expect(await record(repo.dir, { result: createRun(false), after: { hash: OTHER_TREE } })).toEqual([{ reason: 'tree-changed', changedPaths: [] }]);
    expect(await lintAnswer(repo.dir, {})).toBe('failed');
  });

  it('keeps a failure, and no pass, when the tree cannot be hashed after the run', async () => {
    const unhashable = { after: new Error('index is corrupt') };
    const notRecorded = [{ reason: 'submodule-state-unknown', cause: 'the tree could not be hashed after the run: index is corrupt' }];
    expect(await record(repo.dir, unhashable)).toEqual(notRecorded);
    expect(readLedgerRecords(repo.dir)).toEqual([]);
    expect(await record(repo.dir, { ...unhashable, result: createRun(false) })).toEqual(notRecorded);
    expect(await lintAnswer(repo.dir, {})).toBe('failed');
  });

  it('names the lock file that kept git from writing', async () => {
    const refDir = join(repo.dir, '.git', 'refs', 'vibe-validate');
    mkdirSyncReal(refDir, { recursive: true });
    writeFileSync(join(refDir, 'ledger.lock'), '');
    expect(await record(repo.dir)).toEqual([
      { reason: 'write-failed', cause: expect.stringMatching(/; lock file .*ledger\.lock is \d+s old/) },
    ]);
    // git waits for the lock before it gives up
  }, 30_000);

  it('records nothing outside a repository', async () => {
    expect(await record(repo.dir, { before: { hash: 'unknown' as git.TreeHash } })).toEqual([{ reason: 'not-a-git-repository' }]);
  });

  it('records nothing when the tree could not be hashed, and says why', async () => {
    expect(await record(repo.dir, { before: { hash: 'unknown' as git.TreeHash, hashError: 'index is corrupt' } })).toEqual([
      { reason: 'tree-not-hashed', cause: 'index is corrupt' },
    ]);
    expect(readLedgerRecords(repo.dir)).toEqual([]);
  });
});

describe('createRunId', () => {
  it('sorts by time and is safe in a file name', () => {
    expect(createRunId(new Date('2026-11-13T10:22:05.123Z'))).toMatch(/^2026-11-13T10-22-05Z-[0-9a-f]{6}$/);
  });
});

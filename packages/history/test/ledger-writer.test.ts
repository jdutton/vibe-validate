/**
 * Ledger writer with the git plumbing stubbed (spec 2.6, 2.3, 2.9).
 *
 * These pin the writer's own logic: the retry budget on an injected clock,
 * which failures retry, the bytes it appends, the trees it builds, minimal
 * records and withholding. What real git does with them is pinned by
 * ledger-writer.integration.test.ts on both ref backends.
 */

import type * as GitModule from '@vibe-validate/git';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LedgerRecord } from '../src/ledger-schema.js';
import {
  RETRY_POLICY,
  withCasRetry,
  withholdPasses,
  writeLedgerRecord,
  type WriterDeps,
} from '../src/ledger-writer.js';

import { createFullRecord, createMinimalRecord, createStepEntry, TREE } from './helpers/ledger-fixtures.js';

vi.mock('@vibe-validate/git', async (importOriginal) => ({
  ...(await importOriginal<typeof GitModule>()),
  readLedgerObjects: vi.fn(),
  hashObject: vi.fn(),
  mkTree: vi.fn(),
  commitTree: vi.fn(),
  updateRefCas: vi.fn(),
  refLockFiles: vi.fn(),
}));

type LedgerTipRead = GitModule.LedgerTipRead;
type TreeEntry = GitModule.TreeEntry;

const git = await import('@vibe-validate/git');
const readLedgerObjects = vi.mocked(git.readLedgerObjects);
const hashObject = vi.mocked(git.hashObject);
const mkTree = vi.mocked(git.mkTree);
const commitTree = vi.mocked(git.commitTree);
const updateRefCas = vi.mocked(git.updateRefCas);
const refLockFiles = vi.mocked(git.refLockFiles);

const DIR = TREE.slice(0, 2);
const FILE = TREE.slice(2);
const TIP = 'c'.repeat(40);
const NEXT = 'd'.repeat(40);
const OTHER_TOP: TreeEntry = { mode: '040000', type: 'tree', oid: 'e'.repeat(40), name: 'zz' };
const OTHER_NOTE: TreeEntry = { mode: '100644', type: 'blob', oid: 'f'.repeat(40), name: 'x'.repeat(38) };

/** A ledger read as step 1 would return it. */
function createTipRead(overrides: Partial<LedgerTipRead> = {}): LedgerTipRead {
  return { tip: TIP, hashLength: 40, top: [OTHER_TOP], sub: [OTHER_NOTE], noteBytes: null, ...overrides };
}

/** A clock that only moves when the writer sleeps (or a test advances it). */
function createFakeClock(): Required<Pick<WriterDeps, 'now' | 'sleep' | 'random'>> & { sleeps: number[]; advance: (ms: number) => void } {
  let time = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    random: () => 1,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

/** Wire the stubs: each `update-ref` answers from `casResults` in turn (then true). */
function setupPlumbing(read: LedgerTipRead = createTipRead(), casResults: boolean[] = []): void {
  readLedgerObjects.mockResolvedValue(read);
  let blobs = 0;
  hashObject.mockImplementation(() => `b${String(++blobs).padStart(39, '0')}`);
  let trees = 0;
  mkTree.mockImplementation(() => `a${String(++trees).padStart(39, '0')}`);
  commitTree.mockReturnValue(NEXT);
  const answers = [...casResults];
  updateRefCas.mockImplementation(() => answers.shift() ?? true);
  refLockFiles.mockReturnValue([]);
}

/** The bytes handed to the last `hash-object`. */
function expectLastBlob(): Buffer {
  const call = hashObject.mock.calls.at(-1);
  expect(call).toBeDefined();
  return call?.[0] ?? Buffer.alloc(0);
}

/** The single record line the writer appended (last non-empty line of the blob). */
function expectAppendedRecord(): Record<string, unknown> {
  const lines = expectLastBlob().toString('utf8').split('\n').filter((line) => line.length > 0);
  return JSON.parse(lines.at(-1) ?? 'null') as Record<string, unknown>;
}

function asRecord(value: Record<string, unknown>): LedgerRecord {
  return value as unknown as LedgerRecord;
}

function failedStep(name: string): Record<string, unknown> {
  return createStepEntry({ name, fingerprint: `fp-${name}`, outcome: 'failed', extraction: undefined });
}

beforeEach(() => {
  vi.clearAllMocks();
  setupPlumbing();
});

describe('withholdPasses', () => {
  it('drops passed and failed-advisory, keeps every non-pass, and sets passesWithheld', () => {
    const record = asRecord(
      createFullRecord({
        steps: [
          createStepEntry({ name: 'a', outcome: 'passed' }),
          createStepEntry({ name: 'b', outcome: 'failed-advisory' }),
          createStepEntry({ name: 'c', outcome: 'failed' }),
          createStepEntry({ name: 'd', outcome: 'stopped' }),
          createStepEntry({ name: 'e', outcome: 'killed' }),
          createStepEntry({ name: 'f', outcome: 'timed-out' }),
          createStepEntry({ name: 'g', outcome: 'vacuous' }),
        ],
      }),
    );
    const withheld = withholdPasses(record, ['nested']);
    expect(withheld?.steps.map((step) => step.name)).toEqual(['c', 'd', 'e', 'f', 'g']);
    expect(withheld?.passesWithheld).toBe('nested');
    expect(record.steps).toHaveLength(7);
  });

  it('joins several reasons with a comma in event-table order, once each', () => {
    const record = asRecord(createFullRecord({ steps: [failedStep('lint')] }));
    const withheld = withholdPasses(record, ['nested', 'no-lock', 'tree-changed', 'lock-lost', 'unlocked', 'submodule-state-unknown', 'nested']);
    expect(withheld?.passesWithheld).toBe('tree-changed,submodule-state-unknown,unlocked,no-lock,lock-lost,nested');
  });

  it('returns null when every step passed', () => {
    expect(withholdPasses(asRecord(createFullRecord()), ['tree-changed'])).toBeNull();
  });

  it('returns the record unchanged with no reason', () => {
    const record = asRecord(createFullRecord());
    expect(withholdPasses(record, [])).toBe(record);
  });
});

describe('withCasRetry', () => {
  it('backs off from 10 ms doubling to the 250 ms cap, and stops after 16 attempts', async () => {
    const clock = createFakeClock();
    const attempt = vi.fn(async () => ({ kind: 'retry' as const }));
    const outcome = await withCasRetry(attempt, RETRY_POLICY, clock);
    expect(outcome).toMatchObject({ kind: 'exhausted', attempts: 16 });
    expect(attempt).toHaveBeenCalledTimes(16);
    expect(clock.sleeps.slice(0, 7)).toEqual([10, 20, 40, 80, 160, 250, 250]);
    expect(clock.sleeps).toHaveLength(15);
  });

  it('jitters each delay between half and all of its step', async () => {
    const clock = { ...createFakeClock(), random: () => 0 };
    await withCasRetry(async () => ({ kind: 'retry' as const }), { ...RETRY_POLICY, maxAttempts: 4 }, clock);
    expect(clock.sleeps).toEqual([5, 10, 20]);
  });

  it('starts no attempt once 5 s have passed since the first began, spawns included', async () => {
    const clock = createFakeClock();
    // Each attempt itself takes 2 s of the budget.
    const attempt = vi.fn(async () => {
      clock.advance(2000);
      return { kind: 'retry' as const };
    });
    const outcome = await withCasRetry(attempt, RETRY_POLICY, clock);
    expect(attempt).toHaveBeenCalledTimes(3);
    // 2000 + 10 ms sleep + 2000 + 20 ms sleep + 2000: the third ends past the budget.
    expect(outcome).toEqual({ kind: 'exhausted', attempts: 3, elapsedMs: 6030 });
  });

  it('never sleeps past the budget', async () => {
    const clock = createFakeClock();
    const attempt = vi.fn(async () => {
      clock.advance(4995);
      return { kind: 'retry' as const };
    });
    const outcome = await withCasRetry(attempt, RETRY_POLICY, clock);
    expect(clock.sleeps).toEqual([5]);
    expect(outcome).toMatchObject({ kind: 'exhausted', attempts: 1 });
  });

  it('returns the committing attempt number and its value', async () => {
    const clock = createFakeClock();
    let calls = 0;
    const outcome = await withCasRetry(
      async (attemptNo) => {
        calls++;
        expect(attemptNo).toBe(calls);
        return calls < 3 ? { kind: 'retry' as const } : { kind: 'committed' as const, value: 'done' };
      },
      RETRY_POLICY,
      clock,
    );
    expect(outcome).toEqual({ kind: 'committed', attempts: 3, value: 'done' });
  });

  it('lets an error thrown by an attempt end the loop without a retry', async () => {
    const attempt = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(withCasRetry(attempt, RETRY_POLICY, createFakeClock())).rejects.toThrow('boom');
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

describe('writeLedgerRecord', () => {
  it('commits on the first attempt: one blob, two trees, one parentless commit, CAS on the tip read', async () => {
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(outcome).toEqual({ kind: 'committed', attempts: 1 });
    expect(readLedgerObjects).toHaveBeenCalledWith(TREE);
    expect(mkTree).toHaveBeenNthCalledWith(1, [OTHER_NOTE, { mode: '100644', type: 'blob', oid: expect.any(String), name: FILE }]);
    expect(mkTree).toHaveBeenNthCalledWith(2, [OTHER_TOP, { mode: '040000', type: 'tree', oid: expect.any(String), name: DIR }]);
    expect(commitTree).toHaveBeenCalledWith(expect.any(String), 'vibe-validate: 2026-11-13T10-22-05Z-4f2a9c');
    expect(updateRefCas).toHaveBeenCalledWith('refs/vibe-validate/ledger', NEXT, TIP, 'vibe-validate: 2026-11-13T10-22-05Z-4f2a9c');
  });

  it('replaces the note and the fanout directory entries rather than duplicating them', async () => {
    const oldNote: TreeEntry = { mode: '100644', type: 'blob', oid: '1'.repeat(40), name: FILE };
    const oldDir: TreeEntry = { mode: '040000', type: 'tree', oid: '2'.repeat(40), name: DIR };
    setupPlumbing(createTipRead({ top: [oldDir, OTHER_TOP], sub: [oldNote, OTHER_NOTE], noteBytes: Buffer.from('old\n') }));
    await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    const [subEntries] = mkTree.mock.calls[0] ?? [];
    const [topEntries] = mkTree.mock.calls[1] ?? [];
    expect(subEntries?.filter((entry) => entry.name === FILE)).toHaveLength(1);
    expect(subEntries?.find((entry) => entry.name === FILE)?.oid).not.toBe(oldNote.oid);
    expect(topEntries?.filter((entry) => entry.name === DIR)).toHaveLength(1);
    expect(topEntries).toContainEqual(OTHER_TOP);
  });

  it('creates the ref with an empty old value when there is no ledger', async () => {
    setupPlumbing(createTipRead({ tip: null, top: [], sub: [] }));
    await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(updateRefCas).toHaveBeenCalledWith('refs/vibe-validate/ledger', NEXT, null, expect.any(String));
    expect(expectLastBlob().toString('utf8')).toBe(`${JSON.stringify(createFullRecord())}\n`);
  });

  it.each([
    ['ending in a newline', Buffer.from('a\r\nb  \n'), Buffer.from('a\r\nb  \n')],
    ['with no final newline', Buffer.from('a\n\nforeign'), Buffer.from('a\n\nforeign\n')],
    ['with non-UTF-8 bytes (unreadable as a whole)', Buffer.from([0x61, 0xff, 0xfe]), Buffer.from([0x61, 0xff, 0xfe, 0x0a])],
    ['empty', Buffer.alloc(0), Buffer.alloc(0)],
  ])('appends to a note %s, copying every byte', async (_label, existing, prefix) => {
    setupPlumbing(createTipRead({ noteBytes: existing }));
    await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    const expected = Buffer.concat([prefix, Buffer.from(`${JSON.stringify(createFullRecord())}\n`)]);
    expect(expectLastBlob().equals(expected)).toBe(true);
  });

  it('retries after a failed update-ref, re-reading the tip and rebuilding the record each attempt', async () => {
    setupPlumbing(createTipRead(), [false, false]);
    const build = vi.fn(() => asRecord(createFullRecord()));
    const clock = createFakeClock();
    const outcome = await writeLedgerRecord(TREE, build, clock);
    expect(outcome).toEqual({ kind: 'committed', attempts: 3 });
    expect(readLedgerObjects).toHaveBeenCalledTimes(3);
    expect(build).toHaveBeenCalledTimes(3);
    expect(clock.sleeps).toEqual([10, 20]);
  });

  it('retries a stale-tip update-ref every time whatever git wrote to stderr, reading only its result', async () => {
    // updateRefCas reports a boolean; the writer has no stderr to read. Each
    // failure below stands for a different backend's message for one stale tip.
    const stderrTexts = [
      `fatal: cannot lock ref 'refs/vibe-validate/ledger': is at ${NEXT} but expected ${TIP}`,
      "fatal: cannot lock ref 'refs/vibe-validate/ledger': reference already exists",
      "error: Unable to create '/r/.git/reftable/tables.list.lock': File exists.",
      'fatal: update_ref failed for ref refs/vibe-validate/ledger: cannot lock references',
      '',
    ];
    const seen: string[] = [];
    setupPlumbing();
    updateRefCas.mockImplementation((_ref, _next, old) => {
      expect(old).toBe(TIP);
      if (seen.length === stderrTexts.length) return true;
      seen.push(stderrTexts[seen.length] ?? '');
      return false;
    });
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(seen).toEqual(stderrTexts);
    expect(outcome).toEqual({ kind: 'committed', attempts: stderrTexts.length + 1 });
  });

  it('gives write-failed naming the cause and each lock file when the budget is spent', async () => {
    setupPlumbing(createTipRead(), Array.from({ length: 20 }, () => false));
    refLockFiles.mockReturnValue([{ path: '/r/.git/refs/vibe-validate/ledger.lock', ageSecs: 120 }]);
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(outcome).toEqual({
      kind: 'write-failed',
      cause: expect.stringMatching(/update-ref did not commit in 16 attempts/),
      lockFiles: [{ path: '/r/.git/refs/vibe-validate/ledger.lock', ageSecs: 120 }],
    });
    expect(updateRefCas).toHaveBeenCalledTimes(16);
  });

  it('still reports write-failed when the lock files cannot be listed', async () => {
    setupPlumbing(createTipRead(), Array.from({ length: 20 }, () => false));
    refLockFiles.mockImplementation(() => {
      throw new Error('no common dir');
    });
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(outcome).toMatchObject({ kind: 'write-failed', lockFiles: [] });
  });

  it.each([
    [1, () => readLedgerObjects.mockRejectedValue(new git.LedgerObjectMissingError('9'.repeat(40), 'blob'))],
    [3, () => hashObject.mockImplementation(() => { throw new Error('hash-object failed'); })],
    [4, () => mkTree.mockImplementation(() => { throw new Error('mktree failed'); })],
    [5, () => commitTree.mockImplementation(() => { throw new Error('commit-tree failed'); })],
  ])('a failure in step %i ends the write without retry and writes nothing', async (step, breakStep) => {
    breakStep();
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), createFakeClock());
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: expect.stringContaining(`step ${step}`) });
    expect(readLedgerObjects).toHaveBeenCalledTimes(1);
    expect(updateRefCas).not.toHaveBeenCalled();
  });

  it('a record builder that throws is a step 2 failure', async () => {
    const outcome = await writeLedgerRecord(
      TREE,
      () => {
        throw new Error('no outcomes');
      },
      createFakeClock(),
    );
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: 'step 2: no outcomes' });
    expect(hashObject).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4, 5, 6] as const)('a kill at step %i (yieldPoint throws) publishes nothing', async (killAt) => {
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), {
      ...createFakeClock(),
      yieldPoint: async (step) => {
        if (step === killAt) throw new Error('killed');
      },
    });
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: `step ${killAt}: killed` });
    expect(updateRefCas).not.toHaveBeenCalled();
  });

  it('calls yieldPoint before each of the six steps, in order', async () => {
    const steps: number[] = [];
    await writeLedgerRecord(TREE, () => asRecord(createFullRecord()), {
      ...createFakeClock(),
      yieldPoint: async (step) => {
        steps.push(step);
      },
    });
    expect(steps).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('an invalid tree hash fails before the first attempt', async () => {
    const outcome = await writeLedgerRecord('../x', () => asRecord(createFullRecord()), createFakeClock());
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: expect.stringMatching(/^before the first attempt: /) });
    expect(readLedgerObjects).not.toHaveBeenCalled();
  });

  it('writes nothing for a null record (an all-pass record withheld)', async () => {
    const outcome = await writeLedgerRecord(TREE, () => withholdPasses(asRecord(createFullRecord()), ['nested']), createFakeClock());
    expect(outcome).toEqual({ kind: 'skipped-empty' });
    expect(hashObject).not.toHaveBeenCalled();
    expect(updateRefCas).not.toHaveBeenCalled();
  });

  it('writes nothing for a record with no step entry', async () => {
    const outcome = await writeLedgerRecord(TREE, () => asRecord(createFullRecord({ steps: [] })), createFakeClock());
    expect(outcome).toEqual({ kind: 'skipped-empty' });
  });

  it('writes a withheld record with its non-passes and passesWithheld', async () => {
    const record = asRecord(createFullRecord({ steps: [createStepEntry(), failedStep('lint')] }));
    await writeLedgerRecord(TREE, () => withholdPasses(record, ['tree-changed', 'no-lock']), createFakeClock());
    const written = expectAppendedRecord();
    expect(written.passesWithheld).toBe('tree-changed,no-lock');
    expect((written.steps as Array<{ name: string }>).map((step) => step.name)).toEqual(['lint']);
  });

  it('fills finishedAt from the clock when the record has none', async () => {
    const clock = createFakeClock();
    const record = createFullRecord();
    delete record.finishedAt;
    await writeLedgerRecord(TREE, () => asRecord(record), clock);
    expect(expectAppendedRecord().finishedAt).toBe(new Date(1_000_000).toISOString());
  });

  it('keeps a valid minimal record as it is', async () => {
    await writeLedgerRecord(TREE, () => asRecord(createMinimalRecord()), createFakeClock());
    expect(expectAppendedRecord()).toEqual(createMinimalRecord());
  });

  it('writes a record failing its own schema minimal: non-passes only, writeError, finishedAt', async () => {
    const broken = createFullRecord({
      steps: [createStepEntry({ name: 'unit tests' }), createStepEntry({ name: 'lint', fingerprint: 'fp-lint', outcome: 'failed', durationSecs: -1 })],
    });
    await writeLedgerRecord(TREE, () => asRecord(broken), createFakeClock());
    const written = expectAppendedRecord();
    expect(written).toEqual({
      v: 1,
      runId: broken.runId,
      tree: TREE,
      submodules: broken.submodules,
      runtimeKey: broken.runtimeKey,
      finishedAt: broken.finishedAt,
      steps: [{ fingerprint: 'fp-lint', name: 'lint', phase: 'Checks', outcome: 'failed' }],
      writeError: expect.stringContaining('steps.1.durationSecs'),
    });
  });

  it('a minimal record keeps what it can of a badly broken record and stamps finishedAt', async () => {
    const clock = createFakeClock();
    const broken = {
      v: 1,
      runId: '',
      submodules: { 'libs/x': 7 },
      finishedAt: 'yesterday',
      steps: ['junk', { outcome: 'passed' }, { outcome: 7 }, { fingerprint: 'fp', name: 'n', phase: 'p', outcome: 'killed' }],
    };
    await writeLedgerRecord(TREE, () => broken as unknown as LedgerRecord, clock);
    const written = expectAppendedRecord();
    expect(written).toMatchObject({
      v: 1,
      tree: TREE,
      submodules: 'unknown',
      runtimeKey: 'unknown',
      finishedAt: new Date(1_000_000).toISOString(),
      steps: [
        { fingerprint: 'unknown', name: '', phase: '', outcome: 'unknown' },
        { fingerprint: 'fp', name: 'n', phase: 'p', outcome: 'killed' },
      ],
    });
    expect(written.runId).toMatch(/\S/);
    expect(written.writeError).toEqual(expect.any(String));
  });

  it('writes nothing when a broken record has no non-pass to keep', async () => {
    const broken = createFullRecord({ steps: [createStepEntry({ durationSecs: -1 })] });
    const outcome = await writeLedgerRecord(TREE, () => asRecord(broken), createFakeClock());
    expect(outcome).toEqual({ kind: 'skipped-empty' });
  });

  it('a record naming another tree is written minimal under the note path', async () => {
    const other = 'a'.repeat(40);
    await writeLedgerRecord(TREE, () => asRecord(createFullRecord({ tree: other, steps: [failedStep('lint')] })), createFakeClock());
    const written = expectAppendedRecord();
    expect(written.tree).toBe(TREE);
    expect(written.writeError).toContain(other);
  });
});

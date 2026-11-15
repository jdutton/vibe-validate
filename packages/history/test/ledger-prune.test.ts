/**
 * Ledger prune with the git plumbing stubbed (spec 2.12, 3.2 "Prune").
 *
 * These pin prune's own logic: argument validation before anything is read,
 * which notes age prune removes (ambiguity 13), the trees and commit it
 * builds from one pinned session, dry runs, the shared retry loop and the
 * lock-file warning. What real git does with them is pinned by
 * ledger-prune.integration.test.ts on both ref backends.
 */

import type * as GitModule from '@vibe-validate/git';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deleteLedger,
  parseOlderThan,
  parsePruneTree,
  pruneLedgerByAge,
  pruneLedgerTree,
} from '../src/ledger-prune.js';

import { createFullRecord, createNote, createNoteOf } from './helpers/ledger-fixtures.js';

vi.mock('@vibe-validate/git', async (importOriginal) => ({
  ...(await importOriginal<typeof GitModule>()),
  openLedgerSession: vi.fn(),
  mkTree: vi.fn(),
  commitTree: vi.fn(),
  updateRefCas: vi.fn(),
  refLockFiles: vi.fn(),
  listRefs: vi.fn(),
  deleteRefCas: vi.fn(),
}));

type TreeEntry = GitModule.TreeEntry;
type LedgerSession = GitModule.LedgerSession;

const { openLedgerSession, mkTree, commitTree, updateRefCas, refLockFiles, listRefs, deleteRefCas } = vi.mocked(
  await import('@vibe-validate/git'),
);

const TIP = 'c'.repeat(40);
const NEXT = 'd'.repeat(40);
const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-11-15T00:00:00Z');
const OVERSIZE = 'oversize';

/** A ISO timestamp `days` before NOW. */
function daysAgo(days: number): string {
  return new Date(NOW - days * DAY_MS).toISOString();
}

/** A note holding one full record per finishedAt, for the tree `dir + file`. */
function createDatedNote(dir: string, file: string, ...finishedAt: string[]): Buffer {
  return createNoteOf(...finishedAt.map((at, index) => createFullRecord({ tree: dir + file, runId: `r${index}`, finishedAt: at })));
}

interface FakeLedger {
  tip?: string | null;
  /** Fanout directory -> file name -> note bytes (or `oversize`). */
  notes: Record<string, Record<string, Buffer | typeof OVERSIZE>>;
}

/** A blob or tree oid derived from its name, 40 hex digits. */
function oidFor(name: string): string {
  return Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);
}

/** A stubbed session over `ledger`, recording whether it was closed. */
function createSession(ledger: FakeLedger, closed: { count: number }): LedgerSession {
  const blobs = new Map<string, Buffer | typeof OVERSIZE>();
  const subs = new Map<string, TreeEntry[]>();
  for (const [dir, files] of Object.entries(ledger.notes)) {
    subs.set(
      dir,
      Object.entries(files).map(([file, bytes]) => {
        blobs.set(oidFor(dir + file), bytes);
        return { mode: '100644', type: 'blob', oid: oidFor(dir + file), name: file };
      }),
    );
  }
  return {
    tip: ledger.tip === undefined ? TIP : ledger.tip,
    hashLength: 40,
    top: [...subs.keys()].map((dir) => ({ mode: '040000', type: 'tree', oid: oidFor(`t${dir}`), name: dir })),
    readSubtree: vi.fn(async (dir: string) => subs.get(dir) ?? []),
    readBlob: vi.fn(async (oid: string) => {
      const bytes = blobs.get(oid);
      if (bytes === undefined) throw new Error(`no blob ${oid}`);
      return bytes === OVERSIZE ? { kind: 'oversize' as const, size: 99 } : { kind: 'bytes' as const, bytes };
    }),
    close: vi.fn(async () => {
      closed.count++;
    }),
  };
}

/** Wire the stubs: each open returns a session over `ledger`; `update-ref` answers from `casResults` in turn (then true). */
function setupPlumbing(ledger: FakeLedger, casResults: boolean[] = []): { closed: { count: number } } {
  const closed = { count: 0 };
  openLedgerSession.mockImplementation(async () => createSession(ledger, closed));
  let trees = 0;
  mkTree.mockImplementation(() => treeOid(++trees));
  commitTree.mockReturnValue(NEXT);
  const answers = [...casResults];
  updateRefCas.mockImplementation(() => answers.shift() ?? true);
  refLockFiles.mockReturnValue([]);
  return { closed };
}

/** The entry names handed to each `mktree`, in call order. */
function expectTreeNames(): string[][] {
  return mkTree.mock.calls.map(([entries]) => entries.map((entry) => entry.name).sort((a, b) => a.localeCompare(b)));
}

/** The id the stubbed `mktree` returns for its Nth call. */
function treeOid(n: number): string {
  return `a${String(n).padStart(39, '0')}`;
}

/** A clock at NOW that only moves when the retry loop sleeps. */
function clockAtNow(): { now: () => number; sleep: (ms: number) => Promise<void>; random: () => number } {
  let time = NOW;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    random: () => 1,
  };
}

const F1 = '1'.repeat(38);
const F2 = '2'.repeat(38);
const F3 = '3'.repeat(38);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('parseOlderThan', () => {
  it.each([
    ['90', 90],
    ['0', 0],
    ['007', 7],
  ])('accepts %s', (raw, days) => {
    expect(parseOlderThan(raw)).toBe(days);
  });

  it.each(['-1', '1.5', '7d', '', ' 7', '7 ', '+7', '1e3', '99999999999999999999'])('rejects %j', (raw) => {
    expect(() => parseOlderThan(raw)).toThrow(/--older-than/);
  });
});

describe('parsePruneTree', () => {
  it.each(['a'.repeat(40), `0f${'9'.repeat(62)}`])('accepts %s', (raw) => {
    expect(parsePruneTree(raw)).toBe(raw);
  });

  it.each(['../x', 'a'.repeat(39), 'A'.repeat(40), 'a'.repeat(41), 'a'.repeat(63), `${'a'.repeat(39)}\n`, ''])('rejects %j', (raw) => {
    expect(() => parsePruneTree(raw)).toThrow(/--tree/);
  });

  it.each(['../x', 'a'.repeat(39), 'A'.repeat(40)])('pruneLedgerTree rejects %j before reading anything', async (raw) => {
    await expect(pruneLedgerTree(raw)).rejects.toThrow(/--tree/);
    expect(openLedgerSession).not.toHaveBeenCalled();
  });
});

describe('pruneLedgerByAge', () => {
  it.each([-1, 1.5, Number.NaN])('rejects days %s before reading anything', async (days) => {
    await expect(pruneLedgerByAge(days)).rejects.toThrow(/days/);
    expect(openLedgerSession).not.toHaveBeenCalled();
  });

  it('with no ledger removes nothing and commits nothing', async () => {
    const { closed } = setupPlumbing({ tip: null, notes: {} });
    expect(await pruneLedgerByAge(90, clockAtNow())).toEqual({ removed: [], outcome: { kind: 'skipped-empty' } });
    expect(mkTree).not.toHaveBeenCalled();
    expect(closed.count).toBe(1);
  });

  it('removes notes whose newest dated record is older, and notes unreadable as a whole; keeps undated notes', async () => {
    const { closed } = setupPlumbing({
      notes: {
        '11': {
          [F1]: createDatedNote('11', F1, daysAgo(200), daysAgo(120)),
          [F2]: createDatedNote('11', F2, daysAgo(200), daysAgo(5)),
        },
        '22': { [F2]: Buffer.from([0xc3, 0x28, 0x0a]) },
        '33': {
          [F3]: createNote('{"foreign":true}', 'not json'),
          [F1]: OVERSIZE,
        },
      },
    });

    const result = await pruneLedgerByAge(90, clockAtNow());

    expect(result.removed).toEqual([`11${F1}`, `22${F2}`, `33${F1}`]);
    expect(result.outcome).toEqual({ kind: 'committed', attempts: 1 });
    // Subtree 11 keeps F2, subtree 33 keeps F3, then the top tree drops 22.
    expect(expectTreeNames()).toEqual([[F2], [F3], ['11', '33']]);
    expect(commitTree).toHaveBeenCalledWith(treeOid(3), 'vibe-validate: prune');
    expect(updateRefCas).toHaveBeenCalledWith('refs/vibe-validate/ledger', NEXT, TIP, 'vibe-validate: prune');
    expect(openLedgerSession).toHaveBeenCalledTimes(1);
    expect(closed.count).toBe(1);
  });

  it('a record naming another tree is blocking, so it does not date the note', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createNoteOf(createFullRecord({ tree: 'f'.repeat(40), finishedAt: daysAgo(400) })) } } });
    expect(await pruneLedgerByAge(90, clockAtNow())).toEqual({ removed: [], outcome: { kind: 'skipped-empty' } });
  });

  it('reads notes under the given size cap', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(1)) } } });
    await pruneLedgerByAge(90, { ...clockAtNow(), maxNoteBytes: 10 });
    const session = await openLedgerSession.mock.results[0]?.value;
    expect(session.readBlob).toHaveBeenCalledWith(oidFor(`11${F1}`), 10);
  });

  it('nothing old: no commit', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(89)) } } });
    expect(await pruneLedgerByAge(90, clockAtNow())).toEqual({ removed: [], outcome: { kind: 'skipped-empty' } });
    expect(commitTree).not.toHaveBeenCalled();
  });

  it('removing every note commits an empty top tree', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(100)) } } });
    const result = await pruneLedgerByAge(90, clockAtNow());
    expect(result.removed).toEqual([`11${F1}`]);
    expect(expectTreeNames()).toEqual([[]]);
  });

  it('dry run lists what would go and writes nothing', async () => {
    const { closed } = setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(100)) } } });
    expect(await pruneLedgerByAge(90, { ...clockAtNow(), dryRun: true })).toEqual({
      removed: [`11${F1}`],
      outcome: { kind: 'dry-run' },
    });
    expect(mkTree).not.toHaveBeenCalled();
    expect(updateRefCas).not.toHaveBeenCalled();
    expect(closed.count).toBe(1);
  });

  it('a failed CAS re-reads at the new tip and commits on the next attempt', async () => {
    const { closed } = setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(100)) } } }, [false]);
    const result = await pruneLedgerByAge(90, clockAtNow());
    expect(result).toEqual({ removed: [`11${F1}`], outcome: { kind: 'committed', attempts: 2 } });
    expect(openLedgerSession).toHaveBeenCalledTimes(2);
    expect(closed.count).toBe(2);
  });

  it('a CAS failing through the budget is write-failed, naming each lock file with its age', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(100)) } } }, Array.from({ length: 99 }, () => false));
    refLockFiles.mockReturnValue([{ path: '/repo/.git/refs/vibe-validate/ledger.lock', ageSecs: 120 }]);
    const result = await pruneLedgerByAge(90, clockAtNow());
    expect(result.removed).toEqual([]);
    expect(result.outcome).toMatchObject({
      kind: 'write-failed',
      cause: expect.stringMatching(/^update-ref did not commit in 16 attempts/),
      lockFiles: [{ path: '/repo/.git/refs/vibe-validate/ledger.lock', ageSecs: 120 }],
    });
  });

  it('a read failure ends the prune without retry and still closes the session', async () => {
    const { closed } = setupPlumbing({ notes: { '11': { [F1]: createDatedNote('11', F1, daysAgo(100)) } } });
    const session = createSession({ notes: { '11': { [F1]: OVERSIZE } } }, closed);
    vi.mocked(session.readSubtree).mockRejectedValue(new Error('ledger subtree 11 is missing'));
    openLedgerSession.mockResolvedValueOnce(session);
    refLockFiles.mockImplementation(() => {
      throw new Error('no common dir');
    });
    const result = await pruneLedgerByAge(90, clockAtNow());
    expect(result).toEqual({
      removed: [],
      outcome: { kind: 'write-failed', cause: 'ledger subtree 11 is missing', lockFiles: [] },
    });
    expect(openLedgerSession).toHaveBeenCalledTimes(1);
    expect(closed.count).toBe(1);
  });
});

describe('pruneLedgerTree', () => {
  it('removes that one note, keeping its siblings', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createNote('a'), [F2]: createNote('b') }, '22': { [F3]: createNote('c') } } });
    expect(await pruneLedgerTree(`11${F1}`, clockAtNow())).toEqual({ kind: 'committed', attempts: 1 });
    expect(expectTreeNames()).toEqual([[F2], ['11', '22']]);
    expect(updateRefCas).toHaveBeenCalledWith('refs/vibe-validate/ledger', NEXT, TIP, `vibe-validate: prune 11${F1}`);
  });

  it('drops a fanout directory the removal empties', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createNote('a') }, '22': { [F3]: createNote('c') } } });
    await pruneLedgerTree(`11${F1}`, clockAtNow());
    expect(expectTreeNames()).toEqual([['22']]);
  });

  it.each([
    ['no such note', { notes: { '11': { [F2]: createNote('b') } } }],
    ['no ledger', { tip: null, notes: {} }],
  ])('%s: skipped-empty, nothing written', async (_label, ledger: FakeLedger) => {
    const { closed } = setupPlumbing(ledger);
    expect(await pruneLedgerTree(`11${F1}`, clockAtNow())).toEqual({ kind: 'skipped-empty' });
    expect(mkTree).not.toHaveBeenCalled();
    expect(closed.count).toBe(1);
  });

  it('dry run reports the note without writing', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createNote('a') } } });
    expect(await pruneLedgerTree(`11${F1}`, { ...clockAtNow(), dryRun: true })).toEqual({ kind: 'dry-run' });
    expect(updateRefCas).not.toHaveBeenCalled();
  });

  it('a CAS failing through the budget is write-failed with the lock files', async () => {
    setupPlumbing({ notes: { '11': { [F1]: createNote('a') } } }, Array.from({ length: 99 }, () => false));
    expect(await pruneLedgerTree(`11${F1}`, clockAtNow())).toMatchObject({ kind: 'write-failed', lockFiles: [] });
  });
});

describe('deleteLedger', () => {
  it('deletes the ledger ref at the old value it listed', () => {
    listRefs.mockReturnValue([
      { ref: 'refs/vibe-validate/ledger', oid: TIP, committerUnix: 1 },
      { ref: 'refs/vibe-validate/ledger-other', oid: NEXT, committerUnix: 1 },
    ]);
    deleteRefCas.mockReturnValue(true);
    expect(deleteLedger()).toBe(true);
    expect(listRefs).toHaveBeenCalledWith('refs/vibe-validate/ledger');
    expect(deleteRefCas).toHaveBeenCalledTimes(1);
    expect(deleteRefCas).toHaveBeenCalledWith('refs/vibe-validate/ledger', TIP);
  });

  it('reports a failed delete (the tip moved)', () => {
    listRefs.mockReturnValue([{ ref: 'refs/vibe-validate/ledger', oid: TIP, committerUnix: 1 }]);
    deleteRefCas.mockReturnValue(false);
    expect(deleteLedger()).toBe(false);
  });

  it('with no ledger there is nothing to delete', () => {
    listRefs.mockReturnValue([]);
    expect(deleteLedger()).toBe(true);
    expect(deleteRefCas).not.toHaveBeenCalled();
  });
});

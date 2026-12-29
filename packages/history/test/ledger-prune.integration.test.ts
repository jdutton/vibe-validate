/**
 * Ledger prune, `--all` and history health against a real `git`, on both ref
 * backends (spec 2.12, 3.2 "Prune").
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { executeGitCommand, readLedgerNote } from '@vibe-validate/git';
import { mkdirSyncReal } from '@vibe-validate/utils';
import { beforeEach, describe, expect, it } from 'vitest';

import { checkLedgerHealth } from '../src/health-check.js';
import { listLedgerNotes, readLedgerNoteForDisplay } from '../src/ledger-list.js';
import { deleteLedger, pruneLedgerByAge, pruneLedgerTree } from '../src/ledger-prune.js';

import { createFullRecord, createNote, createNoteOf } from './helpers/ledger-fixtures.js';
import {
  BACKENDS,
  createCommit,
  expectBlockedByStaleLock,
  LEDGER,
  ledgerTip,
  runGit,
  seedNotes,
  setupRepository,
  skipUnsupportedBackend,
  useScratchRepositories,
  type Backend,
} from './helpers/ledger-repo.js';

const DAY_MS = 86_400_000;
const OLD_TREE = `11${'1'.repeat(38)}`;
const FRESH_TREE = `11${'2'.repeat(38)}`;
const UNREADABLE_TREE = `22${'3'.repeat(38)}`;
const UNDATED_TREE = `33${'4'.repeat(38)}`;
const OLD_REF = 'refs/notes/vibe-validate/validate';
const RUN_REF = `refs/notes/vibe-validate/run/${'5'.repeat(40)}/abc`;

const scratch = useScratchRepositories('vv-ledger-prune-');

/** A note with one record per `finishedAt` (days before now), for `tree`. */
function createDatedNote(tree: string, ...daysAgo: number[]): Buffer {
  return createNoteOf(
    ...daysAgo.map((days, index) =>
      createFullRecord({ tree, runId: `${tree.slice(0, 4)}-${index}`, finishedAt: new Date(Date.now() - days * DAY_MS).toISOString() }),
    ),
  );
}

/** The four kinds of note age prune distinguishes, keyed by tree. */
function createMixedNotes(): Record<string, Buffer> {
  return {
    [OLD_TREE]: createDatedNote(OLD_TREE, 300, 120),
    [FRESH_TREE]: createDatedNote(FRESH_TREE, 300, 2),
    [UNREADABLE_TREE]: Buffer.from([0x7b, 0xc3, 0x28, 0x0a]),
    [UNDATED_TREE]: createNote('foreign line', '{"also":"foreign"}'),
  };
}

/** The note bytes for `tree` in the cwd repository, or null with no note. */
async function readNoteBytes(tree: string): Promise<Buffer | null> {
  const read = await readLedgerNote(tree, Number.MAX_SAFE_INTEGER);
  return read.kind === 'bytes' ? read.bytes : null;
}

/** Require each tree's note to hold exactly its seeded bytes. */
async function expectNotesIntact(notes: Record<string, Buffer>, trees: string[]): Promise<void> {
  for (const tree of trees) {
    expect((await readNoteBytes(tree))?.equals(notes[tree] ?? Buffer.alloc(0)), tree).toBe(true);
  }
}

/** Whether `oid` is still in the object store. */
function objectExists(repo: string, oid: string): boolean {
  return executeGitCommand(['cat-file', '-e', oid], { cwd: repo, scrubGitEnv: true, ignoreErrors: true, suppressStderr: true }).success;
}

describe.each<Backend>(BACKENDS)('ledger prune (%s refs)', (backend) => {
  beforeEach((context) => skipUnsupportedBackend(backend, context));

  it('age prune removes old and unreadable notes in one parentless commit; fresh and undated notes keep every byte', async () => {
    const repo = setupRepository(scratch(), backend);
    const notes = createMixedNotes();
    seedNotes(repo, notes);

    const result = await pruneLedgerByAge(90);

    expect(result).toEqual({ removed: [OLD_TREE, UNREADABLE_TREE], outcome: { kind: 'committed', attempts: 1 } });
    expect(await readNoteBytes(OLD_TREE)).toBeNull();
    expect(await readNoteBytes(UNREADABLE_TREE)).toBeNull();
    await expectNotesIntact(notes, [FRESH_TREE, UNDATED_TREE]);
    expect(runGit(repo, ['ls-tree', '--name-only', ledgerTip(repo)]).split('\n')).toEqual(['11', '33']);
    expect(runGit(repo, ['cat-file', '-p', ledgerTip(repo)])).not.toMatch(/^parent /m);
  });

  it('age prune dry run lists the same notes and leaves the ledger as it was', async () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    const tip = ledgerTip(repo);
    expect(await pruneLedgerByAge(90, { dryRun: true })).toEqual({ removed: [OLD_TREE, UNREADABLE_TREE], outcome: { kind: 'dry-run' } });
    expect(ledgerTip(repo)).toBe(tip);
  });

  it('--tree removes that note only; its sibling in the same fanout directory keeps every byte', async () => {
    const repo = setupRepository(scratch(), backend);
    const notes = createMixedNotes();
    seedNotes(repo, notes);
    expect(await pruneLedgerTree(FRESH_TREE)).toEqual({ kind: 'committed', attempts: 1 });
    expect(await readNoteBytes(FRESH_TREE)).toBeNull();
    await expectNotesIntact(notes, [OLD_TREE, UNREADABLE_TREE, UNDATED_TREE]);
  });

  it('pruned objects are gone after git gc --prune=now', async () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    const blob = runGit(repo, ['rev-parse', `refs/vibe-validate/ledger:${UNDATED_TREE.slice(0, 2)}/${UNDATED_TREE.slice(2)}`]);
    const seedCommit = ledgerTip(repo);
    await pruneLedgerTree(UNDATED_TREE);
    runGit(repo, ['gc', '-q', '--prune=now']);
    expect(objectExists(repo, blob)).toBe(false);
    expect(objectExists(repo, seedCommit)).toBe(false);
    expect(objectExists(repo, ledgerTip(repo))).toBe(true);
  });

  it('a prune CAS held off through the budget is write-failed, naming each ref lock file with its age', async () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    await expectBlockedByStaleLock(repo, backend, (clock) => pruneLedgerTree(OLD_TREE, clock));
  });

  it('--all deletes only the ledger ref; run/* and the old notes ref are untouched', () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    const base = createCommit(repo);
    runGit(repo, ['update-ref', OLD_REF, base]);
    runGit(repo, ['update-ref', RUN_REF, base]);

    expect(deleteLedger()).toBe(true);

    expect(ledgerTip(repo)).toBe('');
    expect(runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/notes/', 'refs/vibe-validate/']).split('\n')).toEqual([
      RUN_REF,
      OLD_REF,
    ]);
    // Nothing left to delete is not a failure.
    expect(deleteLedger()).toBe(true);
  });

  it('history health counts ledger notes, and reports none with no ledger', () => {
    const repo = setupRepository(scratch(), backend);
    expect(checkLedgerHealth().totalNotes).toBe(0);
    expect(checkLedgerHealth().readError).toBeUndefined();
    seedNotes(repo, createMixedNotes());
    expect(checkLedgerHealth()).toMatchObject({ totalNotes: 4, shouldWarn: false });
    expect(checkLedgerHealth(3).shouldWarn).toBe(true);
  });

  it('lists every note with its tree, an unreadable one as unreadable', async () => {
    const repo = setupRepository(scratch(), backend);
    expect(await listLedgerNotes()).toEqual([]);
    seedNotes(repo, createMixedNotes());

    const notes = await listLedgerNotes();

    expect(notes.map(({ tree }) => tree)).toEqual([OLD_TREE, FRESH_TREE, UNREADABLE_TREE, UNDATED_TREE]);
    expect(notes[0]?.note.records.map(({ record }) => record?.runId)).toEqual(['1111-0', '1111-1']);
    expect(notes[2]?.note).toEqual({ unreadable: 'not-utf8', records: [] });
    expect(notes[3]?.note.records.map(({ blocking }) => blocking)).toEqual(['not-json', 'missing-v']);
    for (const { tree, note } of notes) expect(await readLedgerNoteForDisplay(tree)).toEqual(note);
  });

  it('a note over the size cap is listed as too large, and one tree without a note is null', async () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    const notes = await listLedgerNotes(10);
    expect(notes[0]?.note).toEqual({ unreadable: 'too-large', records: [] });
    expect(await readLedgerNoteForDisplay(OLD_TREE, 10)).toEqual({ unreadable: 'too-large', records: [] });
    expect(await readLedgerNoteForDisplay('9'.repeat(40))).toBeNull();
  });

  it('a ledger that exists but cannot be read is an error, not an empty history', async () => {
    const repo = setupRepository(scratch(), backend);
    seedNotes(repo, createMixedNotes());
    const tip = ledgerTip(repo);
    rmSync(join(repo, '.git', 'objects'), { recursive: true });
    mkdirSyncReal(join(repo, '.git', 'objects'));

    await expect(listLedgerNotes()).rejects.toThrow(LEDGER);
    expect(checkLedgerHealth()).toMatchObject({ totalNotes: 0, readError: expect.stringContaining('ls-tree') });
    expect(ledgerTip(repo)).toBe(tip);
    // --all is the way out of a broken ledger
    expect(deleteLedger()).toBe(true);
    expect(ledgerTip(repo)).toBe('');
  });
});

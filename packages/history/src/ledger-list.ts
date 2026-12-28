/**
 * Reading ledger notes for display: one, or all of them at one pinned tip.
 *
 * @packageDocumentation
 */

import {
  LEDGER_NOTE_MAX_BYTES,
  LEDGER_REF,
  openLedgerSession,
  readLedgerNote,
  verifyRef,
  type LedgerSession,
  type TreeEntry,
} from '@vibe-validate/git';

import { readNoteForDisplay, type DisplayNote } from './ledger-display.js';

type StoredNote = Awaited<ReturnType<LedgerSession['readBlob']>>;

/** One note and the tree it is about. */
export interface LedgerNote {
  tree: string;
  note: DisplayNote;
}

function displayNote(read: StoredNote, tree: string, maxBytes: number): DisplayNote {
  return read.kind === 'oversize' ? { unreadable: 'too-large', records: [] } : readNoteForDisplay(read.bytes, tree, maxBytes);
}

/** Run `read` against a session pinned to the current tip, closing it whatever happens. */
export async function withSession<T>(read: (session: LedgerSession) => Promise<T>): Promise<T> {
  const session = await openLedgerSession();
  try {
    return await read(session);
  } finally {
    await session.close();
  }
}

/** The note `entry` holds for `tree`, read in an open session. */
export async function readSessionNote(session: LedgerSession, entry: TreeEntry, tree: string, maxBytes: number): Promise<DisplayNote> {
  return displayNote(await session.readBlob(entry.oid, maxBytes), tree, maxBytes);
}

/**
 * Every note in the ledger, in tree order; none without a ledger.
 *
 * @throws Error when there is a ledger and git cannot read it
 */
export async function listLedgerNotes(maxBytes: number = LEDGER_NOTE_MAX_BYTES): Promise<LedgerNote[]> {
  return withSession(async (session) => {
    // The session answers "no ledger" for a ref whose commit is gone, too
    if (session.tip === null && verifyRef(LEDGER_REF)) throw new Error(`${LEDGER_REF} names a commit that is missing`);
    const notes: LedgerNote[] = [];
    for (const dir of session.top.filter(({ type }) => type === 'tree')) {
      for (const entry of await session.readSubtree(dir.name)) {
        const tree = dir.name + entry.name;
        if (entry.type === 'blob') notes.push({ tree, note: await readSessionNote(session, entry, tree, maxBytes) });
      }
    }
    return notes;
  });
}

/**
 * The note for one tree, or null when it has none.
 *
 * @throws Error when git cannot read it
 */
export function readLedgerNoteForDisplay(tree: string, maxBytes: number = LEDGER_NOTE_MAX_BYTES): DisplayNote | null {
  const read = readLedgerNote(tree, maxBytes);
  return read.kind === 'missing' ? null : displayNote(read, tree, maxBytes);
}

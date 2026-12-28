/**
 * Ledger display reader (spec 2.3, 3.4)
 *
 * For history, state, prune and doctor output. Its types are branded so the
 * cache-hit decision (`decide()`, which takes the decision reader's
 * `NoteLine`) cannot accept them.
 *
 * @packageDocumentation
 */

import { classifyNote } from './ledger-lines.js';
import type { LedgerRecord } from './ledger-schema.js';

/** One non-empty note line, for display only. Exactly one of `record` and `blocking` is set. */
export interface DisplayRecord {
  readonly __display: true;
  lineNo: number;
  record?: LedgerRecord;
  /** Why the line is blocking. */
  blocking?: string;
}

/** A note for display: `unreadable` when the note is unreadable as a whole (then `records` is empty). */
export interface DisplayNote {
  unreadable?: 'not-utf8' | 'too-large';
  records: DisplayRecord[];
}

/**
 * Reads a ledger note for display, with the decision reader's line rules.
 *
 * @param bytes - The note blob, exactly as stored
 * @param tree - The tree id the note is stored under; when given, a record
 *   naming another tree is shown as blocking
 */
export function readNoteForDisplay(bytes: Buffer, tree?: string): DisplayNote {
  const note = classifyNote(bytes, tree);
  if ('unreadable' in note) {
    return { unreadable: note.unreadable, records: [] };
  }
  return {
    records: note.lines.map((line): DisplayRecord =>
      'record' in line
        ? { __display: true, lineNo: line.lineNo, record: line.record }
        : { __display: true, lineNo: line.lineNo, blocking: line.cause },
    ),
  };
}

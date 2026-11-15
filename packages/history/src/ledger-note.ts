/**
 * Ledger decision reader (spec 2.3)
 *
 * The strict per-line reader whose output feeds the cache-hit decision. It is
 * the only producer of {@link NoteLine}. Deliberately not exported from the
 * package index: only `decide.ts` (and tests) may import it (3.4). History and
 * state output use `ledger-display.ts` instead.
 *
 * @packageDocumentation
 */

import { classifyNote } from './ledger-lines.js';
import { MAX_NOTE_BYTES, type LedgerRecord } from './ledger-schema.js';

/** One non-empty line of a note: a readable record, or blocking with its cause. */
export type NoteLine =
  | { lineNo: number; kind: 'record'; record: LedgerRecord }
  | { lineNo: number; kind: 'blocking'; cause: string };

/** A whole note: unreadable as a whole, or its non-empty lines in line order. */
export type ParsedNote =
  | { kind: 'unreadable'; cause: 'not-utf8' | 'too-large' }
  | { kind: 'lines'; lines: NoteLine[] };

/**
 * Parses a ledger note for the cache-hit decision.
 *
 * Empty lines are skipped. A line is blocking when it is not one JSON
 * object, has a duplicate (or `__proto__`) key, lacks `v` or `runId`, has a
 * higher `v` than {@link LEDGER_RECORD_VERSION}, fails its schema, or names a
 * `tree` other than the note's path. Other lines stay readable. The note is
 * unreadable as a whole when it is over `maxBytes` or not valid UTF-8.
 *
 * @param bytes - The note blob, exactly as stored
 * @param tree - The tree id the note is stored under
 * @param maxBytes - Size cap; defaults to {@link MAX_NOTE_BYTES} (tests lower it)
 */
export function parseNoteForDecision(bytes: Buffer, tree: string, maxBytes: number = MAX_NOTE_BYTES): ParsedNote {
  const note = classifyNote(bytes, maxBytes, tree);
  if ('unreadable' in note) {
    return { kind: 'unreadable', cause: note.unreadable };
  }
  return {
    kind: 'lines',
    lines: note.lines.map((line): NoteLine =>
      'record' in line
        ? { lineNo: line.lineNo, kind: 'record', record: line.record }
        : { lineNo: line.lineNo, kind: 'blocking', cause: line.cause },
    ),
  };
}

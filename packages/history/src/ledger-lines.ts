/**
 * Shared per-line classification of a ledger note (spec 2.3)
 *
 * Internal: the decision reader (`ledger-note.ts`) and the display reader
 * (`ledger-display.ts`) each map this module's result to their own types,
 * so display code never holds a type `decide()` accepts (3.4). Not exported
 * from the package index.
 *
 * @packageDocumentation
 */

import { LEDGER_RECORD_VERSION, LedgerRecordSchema, type LedgerRecord } from './ledger-schema.js';

export type ClassifiedLine = { lineNo: number; record: LedgerRecord } | { lineNo: number; cause: string };

export type ClassifiedNote = { unreadable: 'not-utf8' } | { lines: ClassifiedLine[] };

/**
 * An empty line, or the bare CR a CRLF blank line leaves, is ignored. Any
 * other whitespace-only line is not one JSON object, so it is blocking.
 */
const BLANK_LINE = /^\r?$/;

/**
 * Classifies every non-empty line of a note.
 *
 * @param bytes - The note blob, exactly as stored
 * @param tree - The note's path as a tree id; when given, a record whose
 *   `tree` differs is blocking (ambiguity 5)
 */
export function classifyNote(bytes: Buffer, tree?: string): ClassifiedNote {
  let text: string;
  try {
    // ignoreBOM keeps a leading byte-order mark, so line 1 follows the same
    // per-line rule as every other line (a BOM is not JSON: blocking).
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { unreadable: 'not-utf8' };
  }
  const lines: ClassifiedLine[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (BLANK_LINE.test(line)) {
      continue;
    }
    lines.push({ lineNo: index + 1, ...classifyLine(line, tree) });
  }
  return { lines };
}

type LineVerdict = { record: LedgerRecord } | { cause: string };

/** The line's record when it is readable, else its blocking cause. */
function classifyLine(line: string, tree: string | undefined): LineVerdict {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { cause: 'not-json' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { cause: 'not-object' };
  }
  const cause = envelopeProblem(value as Record<string, unknown>);
  if (cause) {
    return { cause };
  }
  const parsed = LedgerRecordSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') || '(record)';
    return { cause: `schema: ${where}: ${issue?.message ?? 'invalid'}` };
  }
  if (tree !== undefined && parsed.data.tree !== tree) {
    return { cause: 'tree-mismatch' };
  }
  return { record: parsed.data };
}

/** Checks made before the schema: `v` and `runId` present, `v` not newer than this reader. */
function envelopeProblem(object: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(object, 'v')) {
    return 'missing-v';
  }
  if (!Object.hasOwn(object, 'runId')) {
    return 'missing-runId';
  }
  const version = object['v'];
  if (typeof version === 'number' && version > LEDGER_RECORD_VERSION) {
    return `higher-version: ${version}`;
  }
  return undefined;
}

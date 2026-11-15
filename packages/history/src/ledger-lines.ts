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

export type UnreadableCause = 'not-utf8' | 'too-large';

export type ClassifiedLine = { lineNo: number; record: LedgerRecord } | { lineNo: number; cause: string };

export type ClassifiedNote = { unreadable: UnreadableCause } | { lines: ClassifiedLine[] };

/**
 * An empty line, or the bare CR a CRLF blank line leaves, is ignored. Any
 * other whitespace-only line is not one JSON object, so it is blocking.
 */
const BLANK_LINE = /^\r?$/;

/**
 * Classifies every non-empty line of a note.
 *
 * @param bytes - The note blob, exactly as stored
 * @param maxBytes - Notes larger than this are unreadable as a whole
 * @param tree - The note's path as a tree id; when given, a record whose
 *   `tree` differs is blocking (ambiguity 5)
 */
export function classifyNote(bytes: Buffer, maxBytes: number, tree?: string): ClassifiedNote {
  if (bytes.length > maxBytes) {
    return { unreadable: 'too-large' };
  }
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
  const cause = findKeyProblem(line) ?? envelopeProblem(value as Record<string, unknown>);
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

/** An open container during the scan; `keys` is null for an array. */
interface Frame {
  keys: Set<string> | null;
  expectingKey: boolean;
}

/**
 * Finds a duplicate key (in any object, at any depth) or a `__proto__` key
 * in text that `JSON.parse` already accepted. `JSON.parse` keeps the last of
 * duplicate keys, so a writer and a reader could see different values.
 *
 * Because the text is known-valid JSON, a scan of structural characters and
 * string tokens is enough: a string is a key exactly when its enclosing
 * container is an object that is expecting a key. Each key token is decoded
 * with `JSON.parse`, so escaped spellings of one key compare equal.
 */
function findKeyProblem(json: string): string | undefined {
  const stack: Frame[] = [];
  let i = 0;
  while (i < json.length) {
    const char = json[i];
    if (char === '"') {
      const end = endOfString(json, i);
      const problem = recordKey(stack.at(-1), json.slice(i, end));
      if (problem) {
        return problem;
      }
      i = end;
      continue;
    }
    applyStructural(stack, char);
    i++;
  }
  return undefined;
}

/** Registers a string token as a key when its object is expecting one. */
function recordKey(frame: Frame | undefined, token: string): string | undefined {
  if (!frame?.keys || !frame.expectingKey) {
    return undefined;
  }
  const key = JSON.parse(token) as string;
  if (key === '__proto__') {
    return 'forbidden-key: __proto__';
  }
  if (frame.keys.has(key)) {
    return `duplicate-key: ${key}`;
  }
  frame.keys.add(key);
  frame.expectingKey = false;
  return undefined;
}

/** Tracks container nesting and the comma that makes an object expect its next key. */
function applyStructural(stack: Frame[], char: string | undefined): void {
  if (char === '{') {
    stack.push({ keys: new Set(), expectingKey: true });
  } else if (char === '[') {
    stack.push({ keys: null, expectingKey: false });
  } else if (char === '}' || char === ']') {
    stack.pop();
  } else if (char === ',') {
    const frame = stack.at(-1);
    if (frame?.keys) {
      frame.expectingKey = true;
    }
  }
}

/** Index just past the closing quote of the string token starting at `start`. */
function endOfString(json: string, start: number): number {
  let i = start + 1;
  while (json[i] !== '"') {
    i += json[i] === '\\' ? 2 : 1;
  }
  return i + 1;
}

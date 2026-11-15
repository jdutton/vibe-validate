import { describe, it, expect } from 'vitest';

import { parseNoteForDecision, type NoteLine, type ParsedNote } from '../src/ledger-note.js';
import { KNOWN_OUTCOMES, serializeRecord, type LedgerRecord } from '../src/ledger-schema.js';

import {
  OTHER_TREE,
  TREE,
  createFullRecord,
  createMinimalRecord,
  createNote,
  createNoteOf,
  createStepEntry,
  withoutKey,
} from './helpers/ledger-fixtures.js';

function expectLines(parsed: ParsedNote): NoteLine[] {
  expect(parsed.kind).toBe('lines');
  return (parsed as { lines: NoteLine[] }).lines;
}

/** Parses a note and returns its single line. */
function parseOne(bytes: Buffer): NoteLine {
  const lines = expectLines(parseNoteForDecision(bytes, TREE));
  expect(lines).toHaveLength(1);
  return lines[0];
}

function expectBlocking(line: string, causePrefix: string): void {
  const parsed = parseOne(createNote(line));
  expect(parsed.kind).toBe('blocking');
  expect((parsed as { cause: string }).cause.startsWith(causePrefix), (parsed as { cause: string }).cause).toBe(true);
}

function expectRecord(line: string): LedgerRecord {
  const parsed = parseOne(createNote(line));
  expect(parsed.kind, JSON.stringify(parsed)).toBe('record');
  return (parsed as { record: LedgerRecord }).record;
}

/** serializeRecord then parseNoteForDecision returns an equal record (3.4 schema parity). */
function expectRoundTrip(input: Record<string, unknown>): void {
  expect(expectRecord(serializeRecord(input as LedgerRecord))).toEqual(input);
}

/** A backslash, built from its code point so no source text holds an escape an editor could decode. */
const BACKSLASH = String.fromCodePoint(92);

/** A JSON key token spelling every character of `key` as a \uXXXX escape. */
function unicodeEscapedKey(key: string): string {
  const escaped = [...key].map(c => `${BACKSLASH}u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`);
  return `"${escaped.join('')}"`;
}

/** Replaces the closing brace of a record's JSON with extra raw members. */
function jsonWithRawMembers(raw: string, record: Record<string, unknown> = createFullRecord()): string {
  return `${JSON.stringify(record).slice(0, -1)},${raw}}`;
}

describe('parseNoteForDecision: schema parity round trips (3.4)', () => {
  it.each(KNOWN_OUTCOMES)('round-trips a step with outcome %s', (outcome) => {
    expectRoundTrip(createFullRecord({ steps: [createStepEntry({ outcome })] }));
  });

  it('round-trips a minimal red', () => {
    expectRoundTrip(createMinimalRecord());
  });

  it('round-trips a future field at record and step level', () => {
    expectRoundTrip(createFullRecord({ futureField: ['x'], steps: [createStepEntry({ futureStepField: { a: 1 } })] }));
  });

  it('reads an unknown outcome string as a record', () => {
    const record = expectRecord(JSON.stringify(createFullRecord({ steps: [createStepEntry({ outcome: 'overlapped' })] })));
    expect(record.steps[0]?.outcome).toBe('overlapped');
  });
});

describe('parseNoteForDecision: blocking lines (2.3)', () => {
  it('blocks a higher v', () => {
    expectBlocking(JSON.stringify(createFullRecord({ v: 2 })), 'higher-version');
  });

  it('blocks a missing v', () => {
    expectBlocking(JSON.stringify(withoutKey(createFullRecord(), 'v')), 'missing-v');
  });

  it('blocks a missing runId', () => {
    expectBlocking(JSON.stringify(withoutKey(createFullRecord(), 'runId')), 'missing-runId');
  });

  it('blocks a schema failure', () => {
    expectBlocking(JSON.stringify(createFullRecord({ steps: 'none' })), 'schema');
  });

  it('blocks a tree that differs from the note path (ambiguity 5)', () => {
    expectBlocking(JSON.stringify(createFullRecord({ tree: OTHER_TREE })), 'tree-mismatch');
  });

  it.each([
    ['not JSON', '{"v":1,', 'not-json'],
    ['a JSON array', '[1,2]', 'not-object'],
    ['JSON null', 'null', 'not-object'],
    ['a JSON string', '"x"', 'not-object'],
    ['two objects on one line', '{"v":1} {"v":1}', 'not-json'],
  ])('blocks %s', (_label, line, cause) => {
    expectBlocking(line, cause);
  });
});

describe('parseNoteForDecision: duplicate keys', () => {
  it('blocks a duplicate top-level key (JSON.parse would keep the last)', () => {
    expectBlocking(jsonWithRawMembers('"v":1'), 'duplicate-key');
  });

  it('blocks a duplicate v spelled with a unicode escape', () => {
    const member = `${unicodeEscapedKey('v')}:1`;
    expect(member).toBe(`"${BACKSLASH}u0076":1`);
    expectBlocking(jsonWithRawMembers(member), 'duplicate-key: v');
  });

  it('blocks a duplicate runId spelled with unicode escapes', () => {
    const member = `${unicodeEscapedKey('runId')}:"other"`;
    expect(member.startsWith(`"${BACKSLASH}u0072${BACKSLASH}u0075`)).toBe(true);
    expectBlocking(jsonWithRawMembers(member), 'duplicate-key: runId');
  });

  it('blocks a duplicate key inside a nested object', () => {
    const step = JSON.stringify(createStepEntry()).slice(0, -1) + ',"outcome":"passed"}';
    const record = JSON.stringify(createFullRecord({ steps: [] })).replace('"steps":[]', `"steps":[${step}]`);
    expectBlocking(record, 'duplicate-key');
  });

  it('blocks a duplicate key in an object nested in an array in an object', () => {
    expectBlocking(jsonWithRawMembers('"futureField":{"list":[{"a":1,"a":2}]}'), 'duplicate-key');
  });

  it('accepts the same key in sibling objects', () => {
    const record = createFullRecord({ steps: [createStepEntry(), createStepEntry({ name: 'lint' })] });
    expect(expectRecord(JSON.stringify(record)).steps).toHaveLength(2);
  });

  it('ignores key-like text inside string values', () => {
    const record = createFullRecord({ writerVersion: String.raw`"v":1, "runId": "x" \" , {"tree":1}` });
    expectRecord(JSON.stringify(record));
  });

  it('ignores a string value equal to an earlier key', () => {
    expectRecord(JSON.stringify(createFullRecord({ futureField: 'runId', other: ['v', 'tree'] })));
  });

  it('blocks a __proto__ key', () => {
    expectBlocking(jsonWithRawMembers('"futureField":{"__proto__":{"x":1}}'), 'forbidden-key');
  });
});

describe('parseNoteForDecision: whole-note and line handling', () => {
  it('reports a non-UTF-8 note as unreadable', () => {
    const bytes = Buffer.concat([createNoteOf(createFullRecord()), Buffer.from([0x0a, 0xff, 0xfe, 0x0a])]);
    expect(parseNoteForDecision(bytes, TREE)).toEqual({ kind: 'unreadable', cause: 'not-utf8' });
  });

  it('reports a note one byte over a lowered limit as unreadable, and one at the limit as readable', () => {
    const bytes = createNoteOf(createFullRecord());
    expect(parseNoteForDecision(bytes, TREE, bytes.length - 1)).toEqual({ kind: 'unreadable', cause: 'too-large' });
    expect(parseNoteForDecision(bytes, TREE, bytes.length).kind).toBe('lines');
  });

  it(String.raw`reads a CRLF line {"v":1,...}\r as a record`, () => {
    expectRecord(`${JSON.stringify(createFullRecord())}\r`);
  });

  it('ignores empty lines, CR-only lines and a final newline, keeping line numbers', () => {
    const line = JSON.stringify(createFullRecord());
    const lines = expectLines(parseNoteForDecision(createNote('', line, '\r', line, ''), TREE));
    expect(lines.map(l => [l.lineNo, l.kind])).toEqual([[2, 'record'], [4, 'record']]);
  });

  it.each([
    ['spaces', '  '],
    ['a tab', '\t'],
    ['spaces before CR', ' \r'],
  ])('blocks a line of only %s (not one JSON object)', (_label, line) => {
    expectBlocking(line, 'not-json');
  });

  it('blocks a byte-order mark on line 1 and on a later line, other lines readable', () => {
    const bom = String.fromCodePoint(0xfeff);
    const line = JSON.stringify(createFullRecord());
    const bytes = createNote(`${bom}${line}`, line, `${bom}${line}`);
    expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const lines = expectLines(parseNoteForDecision(bytes, TREE));
    expect(lines.map(l => [l.lineNo, l.kind])).toEqual([[1, 'blocking'], [2, 'record'], [3, 'blocking']]);
  });

  it('keeps other lines readable beside a blocking one, in line order', () => {
    const bytes = createNote(
      JSON.stringify(createFullRecord({ runId: 'first' })),
      JSON.stringify(createFullRecord({ v: 2 })),
      'garbage',
      JSON.stringify(createMinimalRecord({ runId: 'last' })),
    );
    const lines = expectLines(parseNoteForDecision(bytes, TREE));
    expect(lines.map(l => l.kind)).toEqual(['record', 'blocking', 'blocking', 'record']);
    expect(lines.map(l => l.lineNo)).toEqual([1, 2, 3, 4]);
    expect(lines.map(l => (l.kind === 'record' ? l.record.runId : null))).toEqual(['first', null, null, 'last']);
  });

  it('returns no lines for an empty note', () => {
    expect(parseNoteForDecision(Buffer.alloc(0), TREE)).toEqual({ kind: 'lines', lines: [] });
  });
});

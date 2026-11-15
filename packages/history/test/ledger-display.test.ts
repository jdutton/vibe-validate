import { describe, it, expect } from 'vitest';

import * as historyIndex from '../src/index.js';
import { readNoteForDisplay } from '../src/ledger-display.js';

import { OTHER_TREE, TREE, createFullRecord, createNote, createNoteOf } from './helpers/ledger-fixtures.js';

describe('readNoteForDisplay', () => {
  it('returns branded display records with line numbers, records and blocking causes', () => {
    const bytes = createNote(JSON.stringify(createFullRecord()), '', JSON.stringify(createFullRecord({ v: 2 })));
    const note = readNoteForDisplay(bytes);
    expect(note.unreadable).toBeUndefined();
    expect(note.records).toHaveLength(2);
    expect(note.records[0]).toMatchObject({ __display: true, lineNo: 1, record: { runId: '2026-11-13T10-22-05Z-4f2a9c' } });
    expect(note.records[0]?.blocking).toBeUndefined();
    expect(note.records[1]).toMatchObject({ __display: true, lineNo: 3 });
    expect(note.records[1]?.blocking?.startsWith('higher-version')).toBe(true);
    expect(note.records[1]?.record).toBeUndefined();
  });

  it('flags a tree mismatch only when told the note path', () => {
    const bytes = createNoteOf(createFullRecord({ tree: OTHER_TREE }));
    expect(readNoteForDisplay(bytes).records[0]?.record).toBeDefined();
    expect(readNoteForDisplay(bytes, TREE).records[0]?.blocking).toBe('tree-mismatch');
  });

  it('reports a note unreadable as a whole', () => {
    expect(readNoteForDisplay(Buffer.from([0xc3, 0x28]))).toEqual({ unreadable: 'not-utf8', records: [] });
    const bytes = createNoteOf(createFullRecord());
    expect(readNoteForDisplay(bytes, undefined, bytes.length - 1)).toEqual({ unreadable: 'too-large', records: [] });
  });
});

describe('package index', () => {
  it('exports the display reader and schema, never the decision reader', () => {
    expect(historyIndex).toHaveProperty('readNoteForDisplay');
    expect(historyIndex).toHaveProperty('LedgerRecordSchema');
    expect(historyIndex).toHaveProperty('serializeRecord');
    expect(historyIndex).not.toHaveProperty('parseNoteForDecision');
  });

  it('keeps the legacy exports until task 17b', () => {
    expect(historyIndex).toHaveProperty('recordValidationHistory');
    expect(historyIndex).toHaveProperty('readHistoryNote');
  });
});

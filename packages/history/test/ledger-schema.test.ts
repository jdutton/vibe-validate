import { LEDGER_NOTE_MAX_BYTES } from '@vibe-validate/git';
import { describe, it, expect } from 'vitest';

import {
  COVERING_OUTCOMES,
  KNOWN_OUTCOMES,
  LEDGER_RECORD_VERSION,
  LedgerRecordSchema,
  LedgerStepEntrySchema,
  MAX_NOTE_BYTES,
  serializeRecord,
  type LedgerRecord,
} from '../src/ledger-schema.js';

import { createFullRecord, createMinimalRecord, createStepEntry, withoutKey } from './helpers/ledger-fixtures.js';

function expectAccepted(input: unknown): LedgerRecord {
  const result = LedgerRecordSchema.safeParse(input);
  expect(result.success, result.success ? '' : JSON.stringify(result.error.issues)).toBe(true);
  return (result as { data: LedgerRecord }).data;
}

function expectRejected(input: unknown): void {
  expect(LedgerRecordSchema.safeParse(input).success).toBe(false);
}

describe('ledger schema constants', () => {
  it('pins the spec values', () => {
    expect(LEDGER_RECORD_VERSION).toBe(1);
    expect(MAX_NOTE_BYTES).toBe(8 * 1024 * 1024);
    expect(KNOWN_OUTCOMES).toEqual(['passed', 'failed-advisory', 'failed', 'stopped', 'killed', 'timed-out']);
    expect(COVERING_OUTCOMES).toEqual(['passed', 'failed-advisory']);
  });

  it('shares one size cap with the git plumbing', () => {
    expect(MAX_NOTE_BYTES).toBe(LEDGER_NOTE_MAX_BYTES);
  });
});

describe('LedgerRecordSchema: full record', () => {
  it('accepts the 2.3 shape', () => {
    expectAccepted(createFullRecord());
  });

  it('accepts an absent display (unborn branch) and passesWithheld', () => {
    expectAccepted(withoutKey(createFullRecord({ passesWithheld: 'tree-changed,unlocked' }), 'display'));
  });

  it('accepts submodules: "unknown"', () => {
    expectAccepted(createFullRecord({ submodules: 'unknown' }));
  });

  it('rejects another submodules string', () => {
    expectRejected(createFullRecord({ submodules: 'none' }));
  });

  it('keeps unknown fields at record and step level (passthrough)', () => {
    const record = expectAccepted(createFullRecord({
      futureField: { nested: true },
      steps: [createStepEntry({ futureStepField: 7 })],
    }));
    expect(record).toMatchObject({ futureField: { nested: true } });
    expect(record.steps[0]).toMatchObject({ futureStepField: 7 });
  });

  it.each(['v', 'runId', 'tree', 'runtimeKey', 'runtime', 'request', 'finishedAt', 'steps', 'submodules'])(
    'rejects a full record without %s',
    (key) => {
      expectRejected(withoutKey(createFullRecord(), key));
    },
  );

  it('rejects v other than 1', () => {
    expectRejected(createFullRecord({ v: 2 }));
    expectRejected(createFullRecord({ v: '1' }));
  });

  it('rejects a tree that is not a 40 or 64 hex object id', () => {
    expectRejected(createFullRecord({ tree: 'not-a-tree' }));
    expectAccepted(createFullRecord({ tree: 'b'.repeat(64) }));
  });

  it('accepts an unknown outcome string (open set)', () => {
    expectAccepted(createFullRecord({ steps: [createStepEntry({ outcome: 'vacuous' })] }));
  });

  it('carries extraction and outputFiles on a failed step', () => {
    const record = expectAccepted(createFullRecord({
      steps: [createStepEntry({
        outcome: 'failed',
        extraction: { summary: '1 error', totalErrors: 1, errors: [{ message: 'boom' }] },
        outputFiles: { combined: 'out/combined.jsonl' },
      })],
    }));
    expect(record.steps[0]).toMatchObject({ outputFiles: { combined: 'out/combined.jsonl' } });
  });

  it('rejects a full step entry missing durationSecs', () => {
    expectRejected(createFullRecord({ steps: [withoutKey(createStepEntry(), 'durationSecs')] }));
  });
});

describe('LedgerRecordSchema: minimal record', () => {
  it('accepts a minimal red with writeError', () => {
    const record = expectAccepted(createMinimalRecord());
    expect(record.writeError).toBe('steps.0.extraction: Required');
  });

  it.each(['finishedAt', 'tree', 'runtimeKey', 'submodules', 'steps'])('rejects a minimal record without %s', (key) => {
    expectRejected(withoutKey(createMinimalRecord(), key));
  });

  it('rejects a minimal step without its outcome', () => {
    expectRejected(createMinimalRecord({ steps: [{ fingerprint: 'f', name: 'lint', phase: 'Checks' }] }));
  });

  it('rejects a record that is neither full nor minimal', () => {
    expectRejected(withoutKey(createMinimalRecord(), 'writeError'));
  });
});

describe('LedgerStepEntrySchema', () => {
  it('accepts a full step entry', () => {
    expect(LedgerStepEntrySchema.safeParse(createStepEntry()).success).toBe(true);
  });
});

describe('serializeRecord', () => {
  it('writes one JSON line with no newline, even with newlines in values', () => {
    const line = serializeRecord(expectAccepted(createFullRecord({ writerVersion: 'a\nb' })));
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toMatchObject({ writerVersion: 'a\nb' });
  });
});

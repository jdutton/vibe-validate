/**
 * decide(): the answer rule (spec 2.4).
 *
 * Each test is named after the 2.4 table row or the 3.1 mutant it kills, so
 * the table-drift test can find it. Notes are hand-built from the shared
 * ledger fixtures.
 */

import type { NoteRead, SubmoduleMap } from '@vibe-validate/git';
import { describe, expect, it } from 'vitest';

import { decide, type Decision, type DecisionRequest, type UncoveredReason } from '../src/decide.js';
import { LedgerRecordSchema, serializeRecord } from '../src/ledger-schema.js';
import type { RuntimeComponents } from '../src/runtime-key.js';

import { TREE, createFullRecord, createMinimalRecord, createNote, createStepEntry } from './helpers/ledger-fixtures.js';

const F1 = '8be0000000000000000000000000000000000000000000000000000000000001';
const F2 = '8be0000000000000000000000000000000000000000000000000000000000002';
const F3 = '8be0000000000000000000000000000000000000000000000000000000000003';

/** The fixture records' runtime key and components. */
const KEY_A = '5d0000000000000000000000000000000000000000000000000000000000abcd';
const RUNTIME_A: RuntimeComponents = {
  node: 'v24.21.0',
  bun: null,
  platform: 'darwin',
  arch: 'arm64',
  libc: 'none',
  cacheEnv: ['CI', 'NODE_ENV'],
};
const KEY_B = '5d0000000000000000000000000000000000000000000000000000000000beef';
const RUNTIME_B = { ...RUNTIME_A, node: 'v26.7.0' };

/** The fixture records' submodule map. */
const MAP_M1: SubmoduleMap = { 'libs/x': '9ab0000000000000000000000000000000000000' };
const MAP_M2: SubmoduleMap = { 'libs/x': '1cd0000000000000000000000000000000000000' };

const NAMES: Record<string, string> = { [F1]: 'unit tests', [F2]: 'lint', [F3]: 'e2e' };

// ---------------------------------------------------------------------------
// Module-scope helpers
// ---------------------------------------------------------------------------

function createRequest(fingerprints: string[] = [F1], overrides: Partial<DecisionRequest> = {}): DecisionRequest {
  return {
    tree: TREE,
    submodules: MAP_M1,
    runtimeKey: KEY_A,
    runtime: RUNTIME_A,
    required: fingerprints.map(fingerprint => ({ fingerprint, name: NAMES[fingerprint] ?? fingerprint })),
    ...overrides,
  };
}

/** A step entry for fingerprint f with the given outcome (and optional extra fields). */
function createStep(f: string, outcome: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return createStepEntry({ fingerprint: f, name: NAMES[f] ?? f, outcome, ...extra });
}

/** A full record with the given runId and steps, plus overrides. */
function createRun(runId: string, steps: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return createFullRecord({ runId, steps, ...overrides });
}

/** One line per record, each validated by the real schema and written by the real serializer. */
function serializeLine(record: Record<string, unknown>): string {
  return serializeRecord(LedgerRecordSchema.parse(record));
}

/** A `bytes` read of a note whose lines are the given records or raw strings, oldest first. */
function noteOf(...lines: Array<Record<string, unknown> | string>): NoteRead {
  return { kind: 'bytes', bytes: createNote(...lines.map(line => (typeof line === 'string' ? line : serializeLine(line)))) };
}

function expectHit(decision: Decision): Decision & { kind: 'hit' } {
  expect(decision.kind, JSON.stringify(decision, mapReplacer)).toBe('hit');
  return decision as Decision & { kind: 'hit' };
}

function expectMiss(decision: Decision): Decision & { kind: 'miss' } {
  expect(decision.kind, JSON.stringify(decision, mapReplacer)).toBe('miss');
  return decision as Decision & { kind: 'miss' };
}

function expectUncovered(decision: Decision, fingerprint: string, reason: Partial<UncoveredReason>): void {
  const miss = expectMiss(decision);
  expect(miss.uncovered.get(fingerprint)).toMatchObject(reason);
}

function expectCoveredBy(decision: Decision, fingerprint: string, runId: string): void {
  expect(decision.covered.get(fingerprint)?.runId).toBe(runId);
}

function mapReplacer(_key: string, value: unknown): unknown {
  return value instanceof Map ? Object.fromEntries(value) : value;
}

const passF1 = (runId = 'run-pass', overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  createRun(runId, [createStep(F1, 'passed')], overrides);
const redF1 = (runId = 'run-red', overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  createRun(runId, [createStep(F1, 'failed')], overrides);

// ---------------------------------------------------------------------------
// 2.4 table rows
// ---------------------------------------------------------------------------

describe('decide: 2.4 table rows', () => {
  it('2.4 row: note unreadable as a whole (not UTF-8) uncovers every f with the prune hint', () => {
    const note: NoteRead = { kind: 'bytes', bytes: Buffer.concat([createNote(serializeLine(passF1())), Buffer.from([0x0a, 0xff, 0xfe])]) };
    const decision = decide(createRequest([F1, F2]), note);
    for (const f of [F1, F2]) {
      expectUncovered(decision, f, { code: 'unreadable-note', hint: `vv history prune --tree ${TREE}` });
    }
    expect(decision.covered.size).toBe(0);
  });

  it('2.4 row: note unreadable as a whole (oversize read) uncovers every f with the prune hint', () => {
    const decision = decide(createRequest([F1, F2]), { kind: 'oversize', size: 9 * 1024 * 1024 });
    for (const f of [F1, F2]) {
      expectUncovered(decision, f, { code: 'unreadable-note', hint: `vv history prune --tree ${TREE}` });
    }
  });

  it('a note that could not be read is no answer, and does not say that nothing ran', () => {
    const decision = decide(createRequest([F1, F2]), { kind: 'not-read' });
    for (const f of [F1, F2]) expectUncovered(decision, f, { code: 'ledger-not-read' });
    expect(decision.covered.size).toBe(0);
  });

  it('2.4 row: blocking line uncovers every f (blocked-by line <n>)', () => {
    const decision = decide(createRequest([F1, F2]), noteOf(passF1(), 'not json at all'));
    expectUncovered(decision, F1, { code: 'blocked-by-line', line: 2 });
    expectUncovered(decision, F2, { code: 'blocked-by-line', line: 2 });
  });

  it('2.4 row: record with another runtime key is skipped (remembered for the reason)', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-a'), redF1('run-b', { runtimeKey: KEY_B, runtime: RUNTIME_B })));
    expectCoveredBy(expectHit(decision), F1, 'run-a');
  });

  it('2.4 row: record with map unknown, step entry for f, non-pass uncovers f (failed in <runId>)', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-pass'), redF1('run-unknown', { submodules: 'unknown' })));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-unknown', outcome: 'failed', onOtherContent: true });
  });

  it.each([['tree-changed', true], ['no-lock,tree-changed', true], ['no-lock', undefined]])('marks a failure whose run did not stay on this content: passes withheld for %s', (passesWithheld, onOtherContent) => {
    const decision = decide(createRequest(), noteOf(redF1('run-changed', { passesWithheld })));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-changed', outcome: 'failed', ...(onOtherContent && { onOtherContent }) });
  });

  it('2.4 row: record with another known map is skipped', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-m1'), redF1('run-m2', { submodules: MAP_M2 })));
    expectCoveredBy(expectHit(decision), F1, 'run-m1');
  });

  it('a pass from a run without a step it may read from counts only where that step is not requested', () => {
    const [requested] = createRequest([F2]).required;
    const alone = createRun('run-alone', [createStep(F1, 'passed', { without: [requested.name] }), createStep(F2, 'passed')]);
    expectCoveredBy(expectHit(decide(createRequest([F1]), noteOf(alone))), F1, 'run-alone');
    expectUncovered(decide(createRequest([F1, F2]), noteOf(alone)), F1, { code: 'ran-without', steps: [requested.name] });
    expectCoveredBy(expectHit(decide(createRequest([F1, F2]), noteOf(passF1('run-with'), alone))), F1, 'run-with');
    expectUncovered(decide(createRequest([F1, F2]), noteOf(redF1('run-red'), alone)), F1, { code: 'failed', runId: 'run-red' });
  });

  it('2.4 row: record with map unknown and a pass is skipped', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-unknown', { submodules: 'unknown' })));
    expectUncovered(decision, F1, { code: 'never-ran' });
  });

  it('2.4 row: step entry for f, non-pass uncovers f (failed in <runId>, outcome)', () => {
    const extraction = { summary: '1 error', totalErrors: 1, errors: [{ message: 'boom' }] };
    const red = createRun('run-red', [createStep(F1, 'timed-out', { extraction })]);
    const decision = decide(createRequest(), noteOf(red));
    expectUncovered(decision, F1, {
      code: 'failed',
      runId: 'run-red',
      outcome: 'timed-out',
      extraction,
      finishedAt: '2026-11-13T10:23:12Z',
    });
  });

  it('2.4 row: step entry for f, passed, scope full covers f by runId', () => {
    const decision = expectHit(decide(createRequest(), noteOf(passF1('run-pass'))));
    expect(decision.covered.get(F1)).toEqual({ runId: 'run-pass', finishedAt: '2026-11-13T10:23:12Z', outcome: 'passed' });
  });

  it('2.4 row: step entry for f, failed-advisory, scope full covers f', () => {
    const decision = expectHit(decide(createRequest(), noteOf(createRun('run-adv', [createStep(F1, 'failed-advisory')]))));
    expect(decision.covered.get(F1)?.outcome).toBe('failed-advisory');
  });

  it('2.4 row: same, other scope is skipped', () => {
    const scoped = createRun('run-scoped', [createStep(F1, 'passed', { scope: 'affected(main)' })]);
    const decision = decide(createRequest(), noteOf(passF1('run-full'), scoped));
    expectCoveredBy(expectHit(decision), F1, 'run-full');
  });

  it('2.4 row: exhausted with a skipped other-key record for f gives runtime-mismatch (<components>)', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-b', { runtimeKey: KEY_B, runtime: RUNTIME_B })));
    expectUncovered(decision, F1, { code: 'runtime-mismatch', components: 'node differs' });
  });

  it('2.4 row: exhausted with a skipped other-key minimal record for f names no recorded runtime', () => {
    const minimal = createMinimalRecord({ runtimeKey: KEY_B, steps: [{ fingerprint: F1, name: 'unit tests', phase: 'Checks', outcome: 'failed' }] });
    const decision = decide(createRequest(), noteOf(minimal));
    expectUncovered(decision, F1, { code: 'runtime-mismatch', components: 'no runtime recorded' });
  });

  it.each([
    ['null', null],
    ['a string', 'v24.21.0'],
    ['a number', 42],
  ])('2.4 row: exhausted with a skipped other-key minimal record whose runtime is %s never throws', (_label, runtime) => {
    const minimal = createMinimalRecord({
      runtimeKey: KEY_B,
      runtime,
      steps: [{ fingerprint: F1, name: 'unit tests', phase: 'Checks', outcome: 'failed', scope: 42, extraction: null }],
    });
    const decision = decide(createRequest(), noteOf(minimal));
    expectUncovered(decision, F1, { code: 'runtime-mismatch', components: 'no runtime recorded' });
  });

  it('2.4 row: a minimal record with odd passthrough step fields under the request key never throws', () => {
    const minimal = createMinimalRecord({
      runtime: null,
      submodules: MAP_M1,
      steps: [{ fingerprint: F1, name: 'unit tests', phase: 'Checks', outcome: 'passed', scope: { full: true }, extraction: 7 }],
    });
    const decision = decide(createRequest(), noteOf(minimal));
    expectUncovered(decision, F1, { code: 'never-ran' });
  });

  it('2.4 row: a full record with a malformed runtime is a blocking line, not a throw', () => {
    const malformed = JSON.stringify(passF1('run-bad', { runtimeKey: KEY_B, runtime: null }));
    const decision = decide(createRequest(), noteOf(malformed));
    expectUncovered(decision, F1, { code: 'blocked-by-line', line: 1 });
  });

  it('2.4: within one record, a fail for f beats a pass for f', () => {
    const both = createRun('run-both', [createStep(F1, 'passed'), createStep(F1, 'failed')]);
    const decision = decide(createRequest(), noteOf(both));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-both', outcome: 'failed' });
  });

  it('2.4: a pass under map {} does not cover a request whose map has keys', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-empty-map', { submodules: {} })));
    expectUncovered(decision, F1, { code: 'never-ran' });
  });

  it('2.4 row: exhausted with no record for f gives never-ran', () => {
    const decision = decide(createRequest([F1, F2]), noteOf(passF1(), createRun('run-b', [createStep(F3, 'passed')], { runtimeKey: KEY_B, runtime: RUNTIME_B })));
    expectCoveredBy(decision, F1, 'run-pass');
    expectUncovered(decision, F2, { code: 'never-ran' });
  });

  it('2.4: a missing note gives never-ran for every f', () => {
    const decision = decide(createRequest([F1, F2]), { kind: 'missing' });
    expectUncovered(decision, F1, { code: 'never-ran' });
    expectUncovered(decision, F2, { code: 'never-ran' });
  });

  it('2.4: a request whose submodule map is unknown misses outright (submodule-state-unknown)', () => {
    const decision = decide(createRequest([F1, F2], { submodules: 'unknown' }), noteOf(createRun('run', [createStep(F1, 'passed'), createStep(F2, 'passed')])));
    expectUncovered(decision, F1, { code: 'submodule-state-unknown' });
    expectUncovered(decision, F2, { code: 'submodule-state-unknown' });
    expect(decision.covered.size).toBe(0);
  });

  it('2.4: hit iff every f is covered; covered entries are kept on a miss', () => {
    const decision = decide(createRequest([F1, F2]), noteOf(createRun('run', [createStep(F1, 'passed'), createStep(F2, 'failed')])));
    expectCoveredBy(decision, F1, 'run');
    expectUncovered(decision, F2, { code: 'failed', runId: 'run' });
  });

  it('2.4: a release pass answers commit (superset run covers a subset request)', () => {
    const release = createRun('run-release', [createStep(F1, 'passed'), createStep(F2, 'passed'), createStep(F3, 'passed')]);
    const decision = expectHit(decide(createRequest([F1, F2]), noteOf(release)));
    expectCoveredBy(decision, F2, 'run-release');
  });

  it('2.4: a commit pass answers only its fingerprints (default request misses the extra steps, never-ran)', () => {
    const commit = createRun('run-commit', [createStep(F1, 'passed'), createStep(F2, 'passed')]);
    const decision = decide(createRequest([F1, F2, F3]), noteOf(commit));
    expectCoveredBy(decision, F1, 'run-commit');
    expectCoveredBy(decision, F2, 'run-commit');
    expectUncovered(decision, F3, { code: 'never-ran' });
  });

  it('2.4: a red in X does not block a request without X', () => {
    const decision = decide(createRequest([F1]), noteOf(passF1('run-pass'), createRun('run-red', [createStep(F2, 'failed')])));
    expectCoveredBy(expectHit(decision), F1, 'run-pass');
  });

  it('2.4: a Node 26 red neither invalidates a Node 24 pass', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-24'), redF1('run-26', { runtimeKey: KEY_B, runtime: RUNTIME_B })));
    expectCoveredBy(expectHit(decision), F1, 'run-24');
  });

  it('2.4: a red recorded under an unknown map bears on every map of its runtime key, not on another key', () => {
    const red = redF1('run-unknown', { submodules: 'unknown', runtimeKey: KEY_B, runtime: RUNTIME_B });
    const decision = decide(createRequest(), noteOf(passF1('run-pass'), red));
    expectCoveredBy(expectHit(decision), F1, 'run-pass');
  });
});

// ---------------------------------------------------------------------------
// 3.1 mutants decide() owns
// ---------------------------------------------------------------------------

describe('decide: 3.1 mutants', () => {
  it('3.1 mutant: decide() takes the newest pass past a newer red', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-pass'), redF1('run-red')));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-red' });
  });

  it('3.1 mutant: decide() drops a blocking line', () => {
    const decision = decide(createRequest(), noteOf(passF1(), '{"v":1,"runId":"x"'));
    expectUncovered(decision, F1, { code: 'blocked-by-line', line: 2 });
  });

  it('3.1 mutant: decide() filters runtime before blocking classification', () => {
    // A corrupt line has no key: a runtime filter run first would skip it.
    const decision = decide(createRequest(), noteOf(passF1('run-a'), '{"v":1,"runId":"corrupt","runtimeKey":42}'));
    expectUncovered(decision, F1, { code: 'blocked-by-line', line: 2 });
  });

  it('3.1 mutant: decide() ignores the runtime key', () => {
    const decision = decide(createRequest([F1], { runtimeKey: KEY_B, runtime: RUNTIME_B }), noteOf(passF1('run-a')));
    expectUncovered(decision, F1, { code: 'runtime-mismatch', components: 'node differs' });
  });

  it('3.1 mutant: decide() ignores the submodule map', () => {
    const decision = decide(createRequest([F1], { submodules: MAP_M2 }), noteOf(passF1('run-m1')));
    expectUncovered(decision, F1, { code: 'never-ran' });
  });

  it('3.1 mutant: unknown map matches', () => {
    const decision = decide(createRequest([F1], { submodules: 'unknown' }), noteOf(passF1('run-empty', { submodules: {} })));
    expectUncovered(decision, F1, { code: 'submodule-state-unknown' });
  });

  it('3.1 mutant: decide() skips a red recorded under unknown', () => {
    const decision = decide(createRequest(), noteOf(passF1('run-m'), redF1('run-unknown', { submodules: 'unknown' })));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-unknown' });
  });

  it('3.1 mutant: a higher-v line read as readable', () => {
    const higher = JSON.stringify({ ...passF1('run-v2'), v: 2 });
    const decision = decide(createRequest(), noteOf(passF1('run-v1'), higher));
    expectUncovered(decision, F1, { code: 'blocked-by-line', line: 2 });
  });

  it('3.1 mutant: decide() treats an unreadable note as never-ran plus older lines', () => {
    const lines = [redF1('run-1'), passF1('run-2'), passF1('run-3')].map(serializeLine);
    const bytes = createNote(...lines);
    const decision = decide(createRequest(), { kind: 'bytes', bytes }, bytes.length - 1);
    expectUncovered(decision, F1, { code: 'unreadable-note', hint: `vv history prune --tree ${TREE}` });
  });

  it('3.1 mutant: unknown outcome treated as a pass', () => {
    const decision = decide(createRequest(), noteOf(createRun('run-odd', [createStep(F1, 'vacuous-zx81')])));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-odd', outcome: 'vacuous-zx81' });
  });

  it('3.1 mutant: a scoped pass covers', () => {
    const scoped = createRun('run-scoped', [createStep(F1, 'passed', { scope: 'affected(x)' })]);
    const decision = decide(createRequest(), noteOf(scoped));
    expectUncovered(decision, F1, { code: 'never-ran' });
  });

  it('3.1 mutant: reader orders by startedAt', () => {
    const pass = passF1('run-pass', { startedAt: '2026-11-13T12:00:00Z', finishedAt: '2026-11-13T12:01:00Z' });
    const red = redF1('run-red', { startedAt: '2026-11-13T09:00:00Z', finishedAt: '2026-11-13T09:01:00Z' });
    const decision = decide(createRequest(), noteOf(pass, red));
    expectUncovered(decision, F1, { code: 'failed', runId: 'run-red' });
  });
});

/**
 * Ledger record fixtures shared by the ledger schema, decision reader and
 * display reader tests (module scope, per the repo's DRY rule).
 */

export const TREE = '3f9a2c1d4e5f60718293a4b5c6d7e8f901234567';
export const OTHER_TREE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/** A full v1 record in the 2.3 shape, one passing step. */
export function createFullRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    runId: '2026-11-13T10-22-05Z-4f2a9c',
    writerVersion: '0.21.0',
    display: { branch: 'feat/x', headCommit: '9ab0000000000000000000000000000000000000', uncommittedChanges: true },
    startedAt: '2026-11-13T10:22:05Z',
    finishedAt: '2026-11-13T10:23:12Z',
    request: { command: 'pre-commit', suite: 'commit', flags: ['retry-failed'] },
    tree: TREE,
    submodules: { 'libs/x': '9ab0000000000000000000000000000000000000' },
    runtimeKey: '5d0000000000000000000000000000000000000000000000000000000000abcd',
    runtime: { node: 'v24.21.0', bun: null, platform: 'darwin', arch: 'arm64', libc: 'none', cacheEnv: ['CI', 'NODE_ENV'] },
    steps: [createStepEntry()],
    ...overrides,
  };
}

/** One full step entry. */
export function createStepEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fingerprint: '8be0000000000000000000000000000000000000000000000000000000000001',
    name: 'unit tests',
    phase: 'Checks',
    outcome: 'passed',
    durationSecs: 41.2,
    scope: 'full',
    provenance: 'executed',
    ...overrides,
  };
}

/** A minimal red (2.3 / ambiguity 4): written when the full record failed its own schema. */
export function createMinimalRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    runId: '2026-11-13T10-22-05Z-minimal',
    tree: TREE,
    submodules: 'unknown',
    runtimeKey: '5d0000000000000000000000000000000000000000000000000000000000abcd',
    finishedAt: '2026-11-13T10:23:12Z',
    steps: [{ fingerprint: '8be0000000000000000000000000000000000000000000000000000000000002', name: 'lint', phase: 'Checks', outcome: 'failed' }],
    writeError: 'steps.0.extraction: Required',
    ...overrides,
  };
}

/** A shallow copy of a record without one key. */
export function withoutKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

/** Joins raw lines into note bytes with LF separators. */
export function createNote(...lines: string[]): Buffer {
  return Buffer.from(lines.join('\n'), 'utf8');
}

/** A note whose lines are the JSON of each record. */
export function createNoteOf(...records: Array<Record<string, unknown>>): Buffer {
  return createNote(...records.map(r => JSON.stringify(r)));
}

/**
 * Idle cleanup of the 0.20.x notes refs with the git plumbing stubbed (spec
 * 2.12 "Old refs"). Real-git behaviour on both ref backends is pinned by
 * old-refs.integration.test.ts.
 */

import type * as GitModule from '@vibe-validate/git';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { cleanupOldRefs, listOldRefs, OLD_REF_IDLE_DAYS, OLD_REFS } from '../src/old-refs.js';

vi.mock('@vibe-validate/git', async (importOriginal) => ({
  ...(await importOriginal<typeof GitModule>()),
  listRefs: vi.fn(),
  deleteRefsTransaction: vi.fn(),
}));

const git = await import('@vibe-validate/git');
const listRefs = vi.mocked(git.listRefs);
const deleteRefsTransaction = vi.mocked(git.deleteRefsTransaction);

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-11-15T00:00:00Z');
const VALIDATE = 'refs/notes/vibe-validate/validate';
const RUNS = 'refs/notes/vibe-validate/runs';
const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);

/** A listed ref whose tip was committed `ageMs` before NOW. */
function createListedRef(ref: string, oid: string, ageMs: number): { ref: string; oid: string; committerUnix: number } {
  return { ref, oid, committerUnix: Math.floor((NOW - ageMs) / 1000) };
}

let stderr: MockInstance<typeof process.stderr.write>;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.VV_DEBUG;
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  deleteRefsTransaction.mockReturnValue(true);
});

afterEach(() => {
  stderr.mockRestore();
  delete process.env.VV_DEBUG;
});

describe('OLD_REFS', () => {
  it('names the 0.20.x validate ref and the legacy runs ref, and never leveled-runs or run/*', () => {
    expect(OLD_REFS).toEqual([VALIDATE, RUNS]);
    expect(OLD_REF_IDLE_DAYS).toBe(14);
  });
});

describe('cleanupOldRefs', () => {
  it('lists the old refs with one for-each-ref and deletes all idle tips in one transaction', () => {
    listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 15 * DAY_MS), createListedRef(RUNS, OID_B, 400 * DAY_MS)]);
    cleanupOldRefs(NOW);
    expect(listRefs).toHaveBeenCalledTimes(1);
    expect(listRefs).toHaveBeenCalledWith(OLD_REFS);
    expect(deleteRefsTransaction).toHaveBeenCalledTimes(1);
    expect(deleteRefsTransaction).toHaveBeenCalledWith([
      { ref: VALIDATE, oid: OID_A },
      { ref: RUNS, oid: OID_B },
    ]);
  });

  it('a young ref blocks the whole transaction', () => {
    listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 13 * DAY_MS), createListedRef(RUNS, OID_B, 400 * DAY_MS)]);
    cleanupOldRefs(NOW);
    expect(deleteRefsTransaction).not.toHaveBeenCalled();
    process.env.VV_DEBUG = '1';
    cleanupOldRefs(NOW);
    expect(String(stderr.mock.calls.at(-1)?.[0])).toContain(`${VALIDATE} was written 13 days ago`);
  });

  it('a tip exactly 14 days old is not older than 14 days', () => {
    listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 14 * DAY_MS)]);
    cleanupOldRefs(NOW);
    expect(deleteRefsTransaction).not.toHaveBeenCalled();
  });

  it('ignores any ref outside OLD_REFS that for-each-ref matched below a pattern', () => {
    listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 30 * DAY_MS), createListedRef(`${RUNS}/nested`, OID_B, 1000)]);
    cleanupOldRefs(NOW);
    expect(deleteRefsTransaction).toHaveBeenCalledWith([{ ref: VALIDATE, oid: OID_A }]);
  });

  it('with no old refs does nothing', () => {
    listRefs.mockReturnValue([]);
    cleanupOldRefs(NOW);
    expect(deleteRefsTransaction).not.toHaveBeenCalled();
  });

  it('runs the after-list hook between the listing and the transaction', () => {
    const order: string[] = [];
    listRefs.mockImplementation(() => {
      order.push('list');
      return [createListedRef(VALIDATE, OID_A, 30 * DAY_MS)];
    });
    deleteRefsTransaction.mockImplementation(() => {
      order.push('delete');
      return true;
    });
    cleanupOldRefs(NOW, { afterList: () => order.push('hook') });
    expect(order).toEqual(['list', 'hook', 'delete']);
  });

  it.each([
    ['a failed listing', () => listRefs.mockImplementation(() => { throw new Error('for-each-ref failed'); }), /for-each-ref failed/],
    ['a failed transaction', () => {
      listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 30 * DAY_MS)]);
      deleteRefsTransaction.mockReturnValue(false);
    }, /did not delete/],
  ])('%s is swallowed, silent by default and printed under VV_DEBUG=1', (_label, arrange, message) => {
    arrange();
    expect(() => cleanupOldRefs(NOW)).not.toThrow();
    expect(stderr).not.toHaveBeenCalled();

    process.env.VV_DEBUG = '1';
    expect(() => cleanupOldRefs(NOW)).not.toThrow();
    expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(message);
  });
});

describe('listOldRefs', () => {
  it('reports each old ref with its age in whole days', () => {
    listRefs.mockReturnValue([createListedRef(VALIDATE, OID_A, 3 * DAY_MS + 5000)]);
    expect(listOldRefs(NOW)).toEqual([{ ref: VALIDATE, oid: OID_A, ageDays: 3, idle: false }]);
  });
});

import * as git from '@vibe-validate/git';
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { checkLedgerHealth } from '../src/health-check.js';

vi.mock('@vibe-validate/git');

/** Paths of `count` notes, as `ls-tree` lists them */
function createNotePaths(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `aa/${i}`);
}

describe('checkLedgerHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts ledger notes with one ls-tree', () => {
    vi.mocked(git.lsTreeNames).mockReturnValue(createNotePaths(3));
    const result = checkLedgerHealth();
    expect(git.lsTreeNames).toHaveBeenCalledTimes(1);
    expect(git.lsTreeNames).toHaveBeenCalledWith('refs/vibe-validate/ledger');
    expect(result).toEqual({ totalNotes: 3, shouldWarn: false });
  });

  it('warns above warnAfterCount (default 1000) with a prune command the new parser accepts', () => {
    vi.mocked(git.lsTreeNames).mockReturnValue(createNotePaths(1001));
    const { totalNotes, shouldWarn, warningMessage } = checkLedgerHealth();
    expect({ totalNotes, shouldWarn }).toEqual({ totalNotes: 1001, shouldWarn: true });
    expect(warningMessage).toContain('1001 notes');
    expect(warningMessage).toMatch(/history prune --older-than 90$/);
    vi.mocked(git.lsTreeNames).mockReturnValue(createNotePaths(1000));
    expect(checkLedgerHealth().shouldWarn).toBe(false);
  });

  it('honours a lower warnAfterCount', () => {
    vi.mocked(git.lsTreeNames).mockReturnValue(createNotePaths(6));
    expect(checkLedgerHealth(5).shouldWarn).toBe(true);
  });

  it('with no ledger (ls-tree fails) reports nothing to warn about', () => {
    vi.mocked(git.lsTreeNames).mockImplementation(() => {
      throw new Error('git ls-tree failed with exit code 128');
    });
    expect(checkLedgerHealth()).toEqual({ totalNotes: 0, shouldWarn: false });
  });
});

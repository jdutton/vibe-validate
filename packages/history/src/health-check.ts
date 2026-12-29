/**
 * Whether the ledger has grown large enough to prune.
 *
 * @packageDocumentation
 */

import { LEDGER_REF, lsTreeNames, verifyRef } from '@vibe-validate/git';

import type { HealthCheckResult } from './types.js';

/** Warn above this many notes unless the caller says otherwise. */
const DEFAULT_WARN_AFTER_COUNT = 1000;

/**
 * Count the ledger's notes with one `git ls-tree`. A listing does not date
 * them, so the warning goes by count only.
 *
 * @param warnAfterCount - Warn above this many notes
 * @returns Never throws; `readError` when there is a ledger and it cannot be read
 */
export function checkLedgerHealth(warnAfterCount: number = DEFAULT_WARN_AFTER_COUNT): HealthCheckResult {
  let totalNotes = 0;
  let readError: string | undefined;
  try {
    totalNotes = lsTreeNames(LEDGER_REF).length;
  } catch (error) {
    // ls-tree fails without a ledger too, which is nothing to report
    if (verifyRef(LEDGER_REF)) readError = error instanceof Error ? error.message : String(error);
  }
  const shouldWarn = totalNotes > warnAfterCount;
  return {
    totalNotes,
    shouldWarn,
    ...(readError === undefined ? {} : { readError }),
    ...(shouldWarn
      ? {
          warningMessage:
            `Validation history has grown large (${totalNotes} notes)\n` +
            `   Consider pruning: vibe-validate history prune --older-than 90`,
        }
      : {}),
  };
}

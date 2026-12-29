/**
 * The validation ledger, which holds what each run recorded about a git tree,
 * and the cache of `vibe-validate run`.
 *
 * @packageDocumentation
 */

// The answer to a request, and what identifies a step and a runtime in it
export {
  decide,
  type Decision,
  type DecisionRequest,
  type Coverage,
  type UncoveredReason,
} from './decide.js';
export { stepFingerprint, effectiveWorkingDirectory, type FingerprintInput } from './fingerprint.js';
export { computeRuntime, type RuntimeComponents, type Libc } from './runtime-key.js';

// The record format
export {
  LEDGER_RECORD_VERSION,
  KNOWN_OUTCOMES,
  COVERING_OUTCOMES,
  LedgerRecordSchema,
  LedgerStepEntrySchema,
  serializeRecord,
  type LedgerRecord,
  type LedgerStepEntry,
} from './ledger-schema.js';

// Writing
export {
  writeLedgerRecord,
  withholdPasses,
  type WithholdReason,
  type WriterDeps,
  type WriteOutcome,
} from './ledger-writer.js';

// Reading for display. The reader `decide()` uses (ledger-note.ts) is deliberately
// not exported, so nothing else can turn a note into a cache hit.
export type { DisplayRecord, DisplayNote } from './ledger-display.js';
export { listLedgerNotes, readLedgerNoteForDisplay, type LedgerNote } from './ledger-list.js';

// Upkeep
export { checkLedgerHealth } from './health-check.js';
export {
  parseOlderThan,
  parsePruneTree,
  pruneLedgerByAge,
  pruneLedgerTree,
  deleteLedger,
  type PruneDeps,
  type PruneOutcome,
} from './ledger-prune.js';
export {
  OLD_REF_IDLE_DAYS,
  cleanupOldRefs,
  listOldRefs,
  type OldRef,
  type OldRefsDeps,
} from './old-refs.js';

// The run cache
export type { RunCacheNote } from './schemas.js';
export {
  listRunCacheEntries,
  getRunCacheEntry,
  getAllRunCacheForTree,
  listRunCacheTreeHashes,
  getAllRunCacheEntries,
  type RunCacheEntryMeta,
} from './run-cache-reader.js';
export { pruneAllRunCache } from './pruner.js';

export type { HealthCheckResult, PruneResult } from './types.js';

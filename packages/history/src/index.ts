/**
 * Validation history tracking via git notes
 *
 * @packageDocumentation
 */

// Types
export type {
  ValidationRun,
  HistoryNote,
  RecordResult,
  StabilityCheck,
  HistoryConfig,
  HealthCheckResult,
  PruneResult,
  RunCacheNote,
} from './types.js';

export { DEFAULT_HISTORY_CONFIG } from './types.js';

// Ledger (0.21). The decision reader (ledger-note.ts) is deliberately not
// exported: only the cache-hit decision may import it (spec 3.4).
export type { LedgerRecord, LedgerStepEntry } from './types.js';
export {
  LEDGER_RECORD_VERSION,
  MAX_NOTE_BYTES,
  KNOWN_OUTCOMES,
  COVERING_OUTCOMES,
  LedgerRecordSchema,
  LedgerStepEntrySchema,
  serializeRecord,
} from './ledger-schema.js';
export {
  decide,
  type Decision,
  type DecisionRequest,
  type Coverage,
  type UncoveredReason,
} from './decide.js';
export { readNoteForDisplay, type DisplayRecord, type DisplayNote } from './ledger-display.js';
export { listLedgerNotes, readLedgerNoteForDisplay, type LedgerNote } from './ledger-list.js';
export {
  writeLedgerRecord,
  withholdPasses,
  withCasRetry,
  RETRY_POLICY,
  type WithholdReason,
  type WriterDeps,
  type WriterStep,
  type WriteOutcome,
  type RetryPolicy,
  type CasAttemptResult,
  type CasRetryOutcome,
} from './ledger-writer.js';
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
  OLD_REFS,
  OLD_REF_IDLE_DAYS,
  cleanupOldRefs,
  listOldRefs,
  type OldRef,
  type OldRefsDeps,
} from './old-refs.js';
export { stepFingerprint, effectiveWorkingDirectory, type FingerprintInput } from './fingerprint.js';
export {
  computeRuntime,
  describeRuntimeMismatch,
  type RuntimeComponents,
  type Libc,
} from './runtime-key.js';

// Recorder
export {
  recordValidationHistory,
  checkWorktreeStability,
} from './recorder.js';

// Reader
export {
  readHistoryNote,
  listHistoryTreeHashes,
  getAllHistoryNotes,
  hasHistoryForTree,
} from './reader.js';

// Cache lookup
export { findCachedValidation } from './lookup.js';

// Run cache reader
export {
  listRunCacheEntries,
  getRunCacheEntry,
  getAllRunCacheForTree,
  listRunCacheTreeHashes,
  getAllRunCacheEntries,
  type RunCacheEntryMeta,
} from './run-cache-reader.js';

// Pruner
export { pruneHistoryByAge, pruneAllHistory, pruneLegacyNotes, pruneAllRunCache } from './pruner.js';

// Health check
export { checkHistoryHealth, checkLedgerHealth } from './health-check.js';

// Truncate
export { truncateValidationOutput } from './truncate.js';

// Utils
export { getMostRecentRun } from './utils.js';

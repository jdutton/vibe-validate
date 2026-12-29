/**
 * What the health check and the run cache prune return.
 *
 * @packageDocumentation
 */

export interface HealthCheckResult {
  /** Number of tree hashes with a note */
  totalNotes: number;

  /** Should warn user about cleanup? */
  shouldWarn: boolean;

  /** Warning message (if any) */
  warningMessage?: string;

  /** Why the notes could not be counted, when there are some; `totalNotes` is then 0 */
  readError?: string;
}

export interface PruneResult {
  /** Number of cached commands removed, or that a dry run would remove */
  notesPruned: number;
}

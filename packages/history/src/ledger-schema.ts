/**
 * Ledger record schema, version 1 (spec 2.3)
 *
 * Each note under `refs/vibe-validate/ledger` holds one record per line, each
 * a JSON object. This one schema serves the writer and both readers. Bump
 * `v` (and add a new schema) only when an older reader could misread a pass.
 *
 * @packageDocumentation
 */

import { CommandExecutionSchema, OutputFilesSchema, RuntimeSchema } from '@vibe-validate/core';
import { z } from 'zod';

/**
 * The largest note read as a whole (8 MiB), re-exported from the git
 * plumbing so there is one source of truth; readers accept a lower limit for
 * tests. A live re-export rather than a copy read at load time, so callers
 * that mock `@vibe-validate/git` without this constant still load the module.
 */
export { LEDGER_NOTE_MAX_BYTES as MAX_NOTE_BYTES } from '@vibe-validate/git';

/** The record version this reader and writer understand. A higher `v` is blocking. */
export const LEDGER_RECORD_VERSION = 1;

/**
 * Outcomes this version knows. The set is open: any other string is a
 * readable non-pass. Core owns the `StepOutcome` type; this is the
 * schema-side list.
 */
export const KNOWN_OUTCOMES = ['passed', 'failed-advisory', 'failed', 'stopped', 'killed', 'timed-out'] as const;

/** The only outcomes that cover a fingerprint. */
export const COVERING_OUTCOMES = ['passed', 'failed-advisory'] as const;

const TREE_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TreeSchema = z.string().regex(TREE_ID);
const TimestampSchema = z.string().datetime({ offset: true });

/** Submodule path to tree id, or "unknown" when the map is not complete. */
const SubmodulesSchema = z.union([z.literal('unknown'), z.record(z.string(), z.string())]);

/** The step fields a minimal record keeps. */
const MinimalStepEntrySchema = z
  .object({
    fingerprint: z.string().min(1),
    name: z.string(),
    phase: z.string(),
    /** Open set; see {@link KNOWN_OUTCOMES}. */
    outcome: z.string().min(1),
  })
  .passthrough();

/** One executed step in a full record. */
export const LedgerStepEntrySchema = MinimalStepEntrySchema.extend({
  durationSecs: z.number().nonnegative(),
  /** `full`; `affected(<base>)` reserved. */
  scope: z.string(),
  /** `executed`; `tool-replayed` reserved. */
  provenance: z.string(),
  /** Earlier steps the suite left out although this one may read their output: a pass does not count where one of them is requested. */
  without: z.array(z.string()).optional(),
  /** Failed steps only: core's step fields. */
  extraction: CommandExecutionSchema.shape.extraction,
  outputFiles: OutputFilesSchema.optional(),
}).passthrough();

/** Fields every v1 record carries, full or minimal. */
const RecordCoreSchema = z.object({
  v: z.literal(LEDGER_RECORD_VERSION),
  runId: z.string().min(1),
  /** Must equal the note's path; a mismatch is blocking. */
  tree: TreeSchema,
  submodules: SubmodulesSchema,
  runtimeKey: z.string().min(1),
  /** Display and age prune only; never ordering. */
  finishedAt: TimestampSchema,
});

const FullRecordSchema = RecordCoreSchema.extend({
  writerVersion: z.string(),
  /** Absent on an unborn branch. */
  display: z
    .object({
      branch: z.string().optional(),
      headCommit: z.string().optional(),
      uncommittedChanges: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
  /** Display only; never ordering. */
  startedAt: TimestampSchema,
  /** Reasons passes were not recorded, joined with `,` in event-table order. */
  passesWithheld: z.string().optional(),
  request: z
    .object({
      command: z.string(),
      suite: z.string(),
      flags: z.array(z.string()),
    })
    .passthrough(),
  /** Names only, never values or value hashes. */
  runtime: RuntimeSchema.passthrough(),
  /** Executed steps only. */
  steps: z.array(LedgerStepEntrySchema),
  /** A full record never carries `writeError`; that marks a minimal one. */
  writeError: z.never().optional(),
}).passthrough();

/** Written when a full record fails its own schema (2.3, ambiguity 4). */
const MinimalRecordSchema = RecordCoreSchema.extend({
  /** Each executed non-pass with its outcome. */
  steps: z.array(MinimalStepEntrySchema),
  writeError: z.string(),
}).passthrough();

/** A v1 ledger record: full, or minimal (has `writeError`). Unknown fields are kept. */
export const LedgerRecordSchema = z.union([FullRecordSchema, MinimalRecordSchema]);

export type LedgerRecord = z.infer<typeof LedgerRecordSchema>;
export type LedgerStepEntry = z.infer<typeof LedgerStepEntrySchema>;

/** One JSON line, no newline (JSON.stringify escapes any newline in a value). */
export function serializeRecord(record: LedgerRecord): string {
  return JSON.stringify(record);
}

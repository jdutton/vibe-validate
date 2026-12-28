/**
 * Schema of a run cache note, stored in git notes as YAML.
 *
 * @packageDocumentation
 */

import { OperationMetadataSchema, CommandExecutionSchema } from '@vibe-validate/core';
import { z } from 'zod';

/**
 * Output files of the run
 */
const OutputFilesSchema = z.object({
  /** Path to stdout.log (omitted if empty) */
  stdout: z.string().optional(),
  /** Path to stderr.log (omitted if empty) */
  stderr: z.string().optional(),
  /** Path to combined.jsonl (chronological, ANSI-stripped) */
  combined: z.string(),
}).optional();

/**
 * Run Cache Note Schema
 *
 * Extends CommandExecutionSchema + OperationMetadataSchema with run-specific fields.
 * Stored in: refs/notes/vibe-validate/run/{treeHash}/{cacheKey}
 *
 * Represents a cached result of a `vibe-validate run` command execution.
 * Only successful runs (exitCode === 0) are cached.
 */
export const RunCacheNoteSchema = OperationMetadataSchema
  .merge(CommandExecutionSchema)
  .extend({
    /** Working directory relative to git root ("" for root, "packages/cli" for subdirectory) */
    workdir: z.string(),

    /** Output files */
    outputFiles: OutputFilesSchema,

    /** Whether this result is from cache (true) or fresh execution (false/omitted) */
    isCachedResult: z.boolean().optional(),
  });

export type RunCacheNote = z.infer<typeof RunCacheNoteSchema>;

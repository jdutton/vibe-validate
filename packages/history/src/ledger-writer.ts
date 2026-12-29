/**
 * Ledger writer (spec 2.6): one compare-and-swap attempt, retry, the record.
 *
 * An attempt reads the ledger tip and the note for one tree (step 1), builds
 * the record (2), writes the note blob with the record appended (3), the
 * fanout subtree and the top tree (4), a parentless commit (5), and moves
 * `refs/vibe-validate/ledger` from the tip it read to that commit (6). Any
 * `update-ref` failure starts the next attempt; a failure in steps 1 to 5 ends
 * the write. Writers only append: every byte already in the note is copied.
 *
 * Nothing here reads git's stderr. Both ref backends fail `update-ref` with
 * exit 128 and differing texts, and on reftable an unrelated ref update fails
 * a CAS whose tip did not move, so every failure is simply retried.
 *
 * @packageDocumentation
 */

import {
  commitTree,
  hashObject,
  LEDGER_REF,
  mkTree,
  notePath,
  readLedgerObjects,
  refLockFiles,
  updateRefCas,
  type TreeEntry,
} from '@vibe-validate/git';
import { z } from 'zod';

import {
  COVERING_OUTCOMES,
  LEDGER_RECORD_VERSION,
  LedgerRecordSchema,
  serializeRecord,
  type LedgerRecord,
} from './ledger-schema.js';

/** Why passes are withheld from a record (2.9, the rows that record non-passes only). */
export type WithholdReason = 'tree-changed' | 'submodule-state-unknown' | 'unlocked' | 'no-lock' | 'lock-lost';

/** Event-table order: E9, E10, E12, E13, E14. */
const WITHHOLD_ORDER: readonly WithholdReason[] = [
  'tree-changed',
  'submodule-state-unknown',
  'unlocked',
  'no-lock',
  'lock-lost',
];

/**
 * The retry budget (2.6): jittered backoff from 10 ms doubling to a 250 ms
 * cap; no attempt starts once 5 s (spawns included) have passed since the
 * first began, and at most 16 run.
 */
export const RETRY_POLICY = { initialMs: 10, capMs: 250, budgetMs: 5000, maxAttempts: 16 } as const;

/** A retry budget in the shape of {@link RETRY_POLICY}. */
export interface RetryPolicy {
  readonly initialMs: number;
  readonly capMs: number;
  readonly budgetMs: number;
  readonly maxAttempts: number;
}

/** One of the six writer steps of 2.6. */
export type WriterStep = 1 | 2 | 3 | 4 | 5 | 6;

/** Injection points for tests; production callers pass nothing. */
export interface WriterDeps {
  /** Awaited before each step of each attempt; a throw there ends the write (a kill). */
  yieldPoint?: (step: WriterStep) => Promise<void>;
  /** Milliseconds clock for the budget and a missing `finishedAt`. Default `Date.now`. */
  now?: () => number;
  /** Backoff sleep. Default a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1). Default `Math.random`. */
  random?: () => number;
}

/** How a write ended. `write-failed` loses the record (E16, residual 1). */
export type WriteOutcome =
  | { kind: 'committed'; attempts: number }
  | { kind: 'skipped-empty' }
  | { kind: 'write-failed'; cause: string; lockFiles: Array<{ path: string; ageSecs: number }> };

/**
 * One attempt's result for {@link withCasRetry}: `committed` ends the loop
 * with a value (the attempt is finished, including "nothing to commit"),
 * `retry` asks for another attempt within the budget.
 */
export type CasAttemptResult<T> = { kind: 'committed'; value: T } | { kind: 'retry' };

/** How {@link withCasRetry} ended. */
export type CasRetryOutcome<T> =
  | { kind: 'committed'; attempts: number; value: T }
  | { kind: 'exhausted'; attempts: number; elapsedMs: number };

const COVERING = new Set<string>(COVERING_OUTCOMES);
const TimestampSchema = z.string().datetime({ offset: true });
const NEWLINE = Buffer.from('\n');
const UNKNOWN = 'unknown';

/** What a finished writer attempt did. */
const APPENDED = 'appended';
const SKIPPED = 'skipped-empty';
type AttemptValue = typeof APPENDED | typeof SKIPPED;

function isCovering(outcome: unknown): boolean {
  return typeof outcome === 'string' && COVERING.has(outcome);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Withhold passes (2.6, 2.9): drop `passed` and `failed-advisory` entries,
 * keep every non-pass, and set `passesWithheld` to the reasons joined with
 * `,` in event-table order (one reason is the spec's scalar).
 *
 * @returns The record unchanged when there is no reason; `null` when no step
 *   entry is left (such a record is not written)
 */
export function withholdPasses(record: LedgerRecord, reasons: readonly WithholdReason[]): LedgerRecord | null {
  if (reasons.length === 0) return record;
  const steps = (record.steps as Array<{ outcome: string }>).filter((step) => !isCovering(step.outcome));
  if (steps.length === 0) return null;
  const passesWithheld = WITHHOLD_ORDER.filter((reason) => reasons.includes(reason)).join(',');
  return { ...record, steps, passesWithheld } as LedgerRecord;
}

/** Delay before retry number `retry` (1-based): half to all of a doubling, capped step. */
function backoffMs(retry: number, policy: RetryPolicy, random: () => number): number {
  const step = Math.min(policy.capMs, policy.initialMs * 2 ** (retry - 1));
  return step / 2 + (random() * step) / 2;
}

/**
 * The compare-and-swap retry loop of 2.6, shared by the writer and prune.
 *
 * Runs `attempt` until it returns `committed`, or the budget is spent: no
 * attempt starts once `policy.budgetMs` have passed since the first began
 * (time inside attempts counts), and at most `policy.maxAttempts` run. Between
 * attempts it sleeps a jittered backoff, never past the budget. An error
 * thrown by `attempt` propagates at once, without a retry.
 *
 * @param attempt - One attempt; receives its 1-based number
 * @param policy - Defaults to {@link RETRY_POLICY}
 * @param deps - `now`, `sleep` and `random` for tests
 */
export async function withCasRetry<T>(
  attempt: (attemptNo: number) => Promise<CasAttemptResult<T>>,
  policy: RetryPolicy = RETRY_POLICY,
  deps: WriterDeps = {},
): Promise<CasRetryOutcome<T>> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const startedAt = now();
  let attempts = 0;
  while (attempts < policy.maxAttempts) {
    attempts++;
    const result = await attempt(attempts);
    if (result.kind === 'committed') return { kind: 'committed', attempts, value: result.value };
    const remaining = policy.budgetMs - (now() - startedAt);
    if (attempts >= policy.maxAttempts || remaining <= 0) break;
    await sleep(Math.min(backoffMs(attempts, policy, random), remaining));
    if (now() - startedAt >= policy.budgetMs) break;
  }
  return { kind: 'exhausted', attempts, elapsedMs: now() - startedAt };
}

/** A minimal record's step: each executed non-pass with its outcome (2.3). */
function minimalStep(step: unknown): Array<Record<string, string>> {
  if (!isObject(step) || isCovering(step.outcome)) return [];
  return [
    {
      fingerprint: nonEmptyString(step.fingerprint) ?? UNKNOWN,
      name: typeof step.name === 'string' ? step.name : '',
      phase: typeof step.phase === 'string' ? step.phase : '',
      outcome: nonEmptyString(step.outcome) ?? UNKNOWN,
    },
  ];
}

function isSubmoduleMap(value: unknown): boolean {
  return value === UNKNOWN || (isObject(value) && Object.values(value).every((id) => typeof id === 'string'));
}

/**
 * The minimal record written when a record fails its own schema (2.3,
 * ambiguity 4): `v`, `runId`, `tree`, `submodules`, `runtimeKey`, each executed
 * non-pass, `writeError`, and `finishedAt` (ambiguity 13).
 */
function minimalRecord(source: Record<string, unknown>, tree: string, writeError: string, finishedAt: string): Record<string, unknown> {
  return {
    v: LEDGER_RECORD_VERSION,
    runId: nonEmptyString(source.runId) ?? `minimal-${finishedAt}`,
    tree,
    submodules: isSubmoduleMap(source.submodules) ? source.submodules : UNKNOWN,
    runtimeKey: nonEmptyString(source.runtimeKey) ?? UNKNOWN,
    finishedAt,
    steps: Array.isArray(source.steps) ? source.steps.flatMap(minimalStep) : [],
    writeError,
  };
}

/** Why a record failed: the issues of the schema branch it was meant for. */
function describeSchemaFailure(candidate: Record<string, unknown>): string {
  const [full, minimal] = LedgerRecordSchema.options;
  const branch = 'writeError' in candidate ? minimal : full;
  const result = branch.safeParse(candidate);
  const issues = result.success ? [] : result.error.issues;
  return issues.map((issue) => `${issue.path.join('.') || 'record'}: ${issue.message}`).join('; ') || 'record failed its schema';
}

/**
 * Step 2's checks on the built record: `finishedAt` always present, the schema
 * met (else minimal), and `tree` equal to the note path (else minimal).
 *
 * @returns The record to append, or `null` when it has no step entry
 */
function finalizeRecord(built: LedgerRecord | null, tree: string, now: () => number): LedgerRecord | null {
  if (built === null) return null;
  const source = built as unknown as Record<string, unknown>;
  const stamped = TimestampSchema.safeParse(source.finishedAt).success
    ? (source.finishedAt as string)
    : new Date(now()).toISOString();
  const candidate = { ...source, finishedAt: stamped };
  const parsed = LedgerRecordSchema.safeParse(candidate);
  let record: Record<string, unknown> = candidate;
  if (!parsed.success) {
    record = minimalRecord(candidate, tree, describeSchemaFailure(candidate), stamped);
  } else if (parsed.data.tree !== tree) {
    record = minimalRecord(candidate, tree, `record tree ${parsed.data.tree} does not match the note path ${tree}`, stamped);
  }
  const steps = record.steps;
  return Array.isArray(steps) && steps.length > 0 ? (record as unknown as LedgerRecord) : null;
}

/** The note bytes at O, a newline if they do not end in one, and the new line (step 3). */
function appendLine(existing: Buffer | null, line: string): Buffer {
  const parts: Buffer[] = [];
  if (existing && existing.length > 0) {
    parts.push(existing);
    if (existing.at(-1) !== NEWLINE[0]) parts.push(NEWLINE);
  }
  parts.push(Buffer.from(`${line}\n`, 'utf8'));
  return Buffer.concat(parts);
}

/** `entries` with the entry named `entry.name` replaced (or added). */
function replaceEntry(entries: TreeEntry[], entry: TreeEntry): TreeEntry[] {
  return [...entries.filter((candidate) => candidate.name !== entry.name), entry];
}

/** The lock files to name in the warning; this only feeds a message, so it never throws. */
function presentLockFiles(): Array<{ path: string; ageSecs: number }> {
  try {
    return refLockFiles();
  } catch {
    return [];
  }
}

/** A write that ended without committing, naming each ref lock file present with its age (2.6). */
export function writeFailed(cause: string): WriteOutcome {
  return { kind: 'write-failed', cause, lockFiles: presentLockFiles() };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Append one record to the note for `tree` (2.6), retrying the
 * compare-and-swap within {@link RETRY_POLICY}.
 *
 * `buildRecord` runs on every attempt (step 2), after that attempt's read. A
 * record failing its own schema, or naming another tree, is written minimal
 * with `writeError` (2.3); `finishedAt` is always written, from `now` when the
 * record has none. A `null` record, or one with no step entry, writes nothing.
 *
 * @param tree - The tree hash whose note to append to
 * @param buildRecord - Builds the record for this attempt; `null` writes nothing
 * @param deps - Test injection: yield points, clock, sleep, jitter
 * @returns The outcome; never throws
 */
export async function writeLedgerRecord(
  tree: string,
  buildRecord: () => LedgerRecord | null,
  deps: WriterDeps = {},
): Promise<WriteOutcome> {
  const yieldPoint = deps.yieldPoint ?? (() => Promise.resolve());
  const now = deps.now ?? Date.now;
  const progress: { step: WriterStep | 0 } = { step: 0 };
  const enter = async (step: WriterStep): Promise<void> => {
    progress.step = step;
    await yieldPoint(step);
  };

  try {
    const { dir, file } = notePath(tree);
    const outcome = await withCasRetry<AttemptValue>(
      async () => {
        await enter(1);
        const read = await readLedgerObjects(tree);
        await enter(2);
        const record = finalizeRecord(buildRecord(), tree, now);
        if (record === null) return { kind: 'committed', value: SKIPPED };
        await enter(3);
        const blob = hashObject(appendLine(read.noteBytes, serializeRecord(record)));
        await enter(4);
        const sub = mkTree(replaceEntry(read.sub, { mode: '100644', type: 'blob', oid: blob, name: file }));
        const top = mkTree(replaceEntry(read.top, { mode: '040000', type: 'tree', oid: sub, name: dir }));
        await enter(5);
        const message = `vibe-validate: ${record.runId}`;
        const commit = commitTree(top, message);
        await enter(6);
        return updateRefCas(LEDGER_REF, commit, read.tip, message) ? { kind: 'committed', value: APPENDED } : { kind: 'retry' };
      },
      RETRY_POLICY,
      deps,
    );
    if (outcome.kind === 'committed') {
      return outcome.value === SKIPPED ? { kind: SKIPPED } : { kind: 'committed', attempts: outcome.attempts };
    }
    return writeFailed(`update-ref did not commit in ${outcome.attempts} attempts over ${outcome.elapsedMs} ms`);
  } catch (error) {
    const where = progress.step === 0 ? 'before the first attempt' : `step ${progress.step}`;
    return writeFailed(`${where}: ${messageOf(error)}`);
  }
}

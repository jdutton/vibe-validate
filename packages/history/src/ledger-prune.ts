/**
 * Ledger prune (spec 2.12): by age, by one tree, and deleting the whole ledger.
 *
 * There is no automatic retention. Age prune removes whole notes whose newest
 * dated record finished more than N days ago, and notes unreadable as a whole;
 * a note with no dated record is kept, so prune never removes evidence it
 * cannot date (ambiguity 13). Removing a whole note never exposes an older
 * pass. Each attempt reads every note it judges through one `cat-file`
 * session pinned to one ledger tip and publishes one parentless commit by
 * compare-and-swap, retried by the writer's loop ({@link withCasRetry}).
 * Because ledger commits are parentless, pruned notes become unreachable and
 * a gc frees them.
 *
 * Notes are judged with the display reader only; the decision reader belongs
 * to the cache-hit decision alone (3.4).
 *
 * @packageDocumentation
 */

import {
  commitTree,
  deleteRefCas,
  LEDGER_NOTE_MAX_BYTES,
  LEDGER_REF,
  listRefs,
  mkTree,
  notePath,
  openLedgerSession,
  refLockFiles,
  updateRefCas,
  type LedgerSession,
  type TreeEntry,
} from '@vibe-validate/git';

import { readNoteForDisplay } from './ledger-display.js';
import { RETRY_POLICY, withCasRetry, type WriteOutcome, type WriterDeps } from './ledger-writer.js';

/** `--older-than`: digits only (2.12); main's `parseInt` took `-1` and removed every note. */
const OLDER_THAN = /^\d+$/;
/** `--tree`: a full lowercase tree hash, checked before any path or ref is built (2.12). */
const PRUNE_TREE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
const TREE_MODE = '040000';

/** Options for a prune: the writer's test injection points, plus a dry run. */
export interface PruneDeps extends WriterDeps {
  /** List what would be removed; read the ledger, write nothing. */
  dryRun?: boolean;
  /** Size cap for reading a note; a larger note is unreadable as a whole. Default 8 MiB. */
  maxNoteBytes?: number;
}

/**
 * How a prune ended: a writer outcome (`skipped-empty` means nothing to
 * remove), or `dry-run` when the removal was only listed.
 */
export type PruneOutcome = WriteOutcome | { kind: 'dry-run' };

/** One attempt's plan, read at one pinned tip. */
interface RemovalPlan {
  tip: string | null;
  top: TreeEntry[];
  /** Fanout directory -> the entries it keeps, for each directory losing a note. */
  kept: Map<string, TreeEntry[]>;
  /** Tree hashes whose notes go, sorted. */
  removed: string[];
}

/**
 * Parse `--older-than N`: N days, digits only.
 *
 * @throws Error for anything else (`-1`, `1.5`, `7d`, empty), before anything is read
 */
export function parseOlderThan(raw: string): number {
  const days = OLDER_THAN.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(days)) {
    throw new Error(`--older-than takes a whole number of days (digits only), got ${JSON.stringify(raw)}`);
  }
  return days;
}

/**
 * Parse `--tree <hash>`: 40 or 64 lowercase hex digits.
 *
 * @throws Error for anything else, before any path or ref is built
 */
export function parsePruneTree(raw: string): string {
  if (!PRUNE_TREE.test(raw)) {
    throw new Error(`--tree takes a full lowercase tree hash (40 or 64 hex digits), got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/**
 * A write that ended without committing, naming each ref lock file present
 * with its age (2.6). Listing them only feeds the message, so it never throws.
 */
function writeFailed(cause: string): WriteOutcome {
  let lockFiles: Array<{ path: string; ageSecs: number }> = [];
  try {
    lockFiles = refLockFiles();
  } catch {
    // Unknown common directory: name no lock files.
  }
  return { kind: 'write-failed', cause, lockFiles };
}

/** Run `read` against a session pinned to the current tip, closing it whatever happens. */
async function withSession<T>(read: (session: LedgerSession) => Promise<T>): Promise<T> {
  const session = await openLedgerSession();
  try {
    return await read(session);
  } finally {
    await session.close();
  }
}

/**
 * The newest `finishedAt` among a note's readable records, in ms; `null` when
 * no record is dated. `'unreadable'` for a note unreadable as a whole.
 */
async function noteDate(session: LedgerSession, entry: TreeEntry, tree: string, maxBytes: number): Promise<number | null | 'unreadable'> {
  const read = await session.readBlob(entry.oid, maxBytes);
  if (read.kind === 'oversize') return 'unreadable';
  const note = readNoteForDisplay(read.bytes, tree, maxBytes);
  if (note.unreadable) return 'unreadable';
  let newest: number | null = null;
  for (const line of note.records) {
    const finished = line.record ? Date.parse(line.record.finishedAt) : Number.NaN;
    if (Number.isFinite(finished) && (newest === null || finished > newest)) newest = finished;
  }
  return newest;
}

/** Every note at the session's tip that age prune removes. */
async function planAgePrune(session: LedgerSession, cutoff: number, maxBytes: number): Promise<RemovalPlan> {
  const plan: RemovalPlan = { tip: session.tip, top: session.top, kept: new Map(), removed: [] };
  for (const dirEntry of session.top) {
    if (dirEntry.type !== 'tree') continue;
    const entries = await session.readSubtree(dirEntry.name);
    const kept: TreeEntry[] = [];
    for (const entry of entries) {
      const tree = dirEntry.name + entry.name;
      const date = entry.type === 'blob' ? await noteDate(session, entry, tree, maxBytes) : null;
      if (date === 'unreadable' || (date !== null && date < cutoff)) {
        plan.removed.push(tree);
      } else {
        kept.push(entry);
      }
    }
    if (kept.length < entries.length) plan.kept.set(dirEntry.name, kept);
  }
  plan.removed.sort((a, b) => a.localeCompare(b));
  return plan;
}

/** The note for one tree, if the session's tip has it. */
async function planTreePrune(session: LedgerSession, tree: string): Promise<RemovalPlan> {
  const { dir, file } = notePath(tree);
  const plan: RemovalPlan = { tip: session.tip, top: session.top, kept: new Map(), removed: [] };
  const entries = await session.readSubtree(dir);
  if (entries.some((entry) => entry.name === file)) {
    plan.kept.set(
      dir,
      entries.filter((entry) => entry.name !== file),
    );
    plan.removed.push(tree);
  }
  return plan;
}

/**
 * Build the trees and commit for a plan and move the ledger to it by CAS.
 *
 * @returns Whether `update-ref` moved the ref
 */
function commitPlan(plan: RemovalPlan, message: string): boolean {
  const top: TreeEntry[] = [];
  for (const entry of plan.top) {
    const kept = plan.kept.get(entry.name);
    if (kept === undefined) top.push(entry);
    else if (kept.length > 0) top.push({ mode: TREE_MODE, type: 'tree', oid: mkTree(kept), name: entry.name });
  }
  const commit = commitTree(mkTree(top), message);
  return updateRefCas(LEDGER_REF, commit, plan.tip, message);
}

/** What a finished attempt returns to the retry loop. */
type AttemptValue = { removed: string[]; committed: boolean };

/**
 * Run the prune attempts: plan at one pinned tip, then commit by CAS, retried
 * within the writer's budget. Never throws.
 */
async function runPrune(
  plan: (session: LedgerSession) => Promise<RemovalPlan>,
  message: string,
  deps: PruneDeps,
): Promise<{ removed: string[]; outcome: PruneOutcome }> {
  try {
    const outcome = await withCasRetry<AttemptValue>(
      async () => {
        const current = await withSession(plan);
        if (current.removed.length === 0 || deps.dryRun) {
          return { kind: 'committed', value: { removed: current.removed, committed: false } };
        }
        return commitPlan(current, message)
          ? { kind: 'committed', value: { removed: current.removed, committed: true } }
          : { kind: 'retry' };
      },
      RETRY_POLICY,
      deps,
    );
    if (outcome.kind === 'exhausted') {
      return { removed: [], outcome: writeFailed(`update-ref did not commit in ${outcome.attempts} attempts over ${outcome.elapsedMs} ms`) };
    }
    const { removed, committed } = outcome.value;
    if (committed) return { removed, outcome: { kind: 'committed', attempts: outcome.attempts } };
    return { removed, outcome: removed.length > 0 ? { kind: 'dry-run' } : { kind: 'skipped-empty' } };
  } catch (error) {
    return { removed: [], outcome: writeFailed(error instanceof Error ? error.message : String(error)) };
  }
}

/**
 * Remove, by CAS, every note whose newest dated record finished more than
 * `days` days ago, and every note unreadable as a whole (2.12, ambiguity 13).
 *
 * @param days - Whole days, from {@link parseOlderThan}
 * @param deps - `dryRun` to list only; test injection for the retry loop
 * @returns The tree hashes removed (or, on a dry run, that would be), and how
 *   the write ended; `removed` is empty unless the prune committed or was a dry run
 * @throws Error when `days` is not a non-negative whole number, before anything is read
 */
export async function pruneLedgerByAge(
  days: number,
  deps: PruneDeps = {},
): Promise<{ removed: string[]; outcome: PruneOutcome }> {
  if (!Number.isSafeInteger(days) || days < 0) throw new Error(`prune age must be a whole number of days, got ${days}`);
  const now = deps.now ?? Date.now;
  const maxBytes = deps.maxNoteBytes ?? LEDGER_NOTE_MAX_BYTES;
  const cutoff = now() - days * DAY_MS;
  return runPrune((session) => planAgePrune(session, cutoff, maxBytes), 'vibe-validate: prune', deps);
}

/**
 * Remove the note for one tree by CAS, with the 2.6 retry (`history prune --tree`).
 *
 * @param tree - Checked with {@link parsePruneTree} before anything is built or read
 * @param deps - `dryRun` to report only; test injection for the retry loop
 * @returns `committed`; `skipped-empty` when there is no such note; `dry-run`
 *   when it exists and `dryRun` was set; `write-failed` naming each ref lock file
 * @throws Error for an invalid tree hash
 */
export async function pruneLedgerTree(tree: string, deps: PruneDeps = {}): Promise<PruneOutcome> {
  parsePruneTree(tree);
  const { outcome } = await runPrune((session) => planTreePrune(session, tree), `vibe-validate: prune ${tree}`, deps);
  return outcome;
}

/**
 * Delete the whole ledger (`history prune --all`): `update-ref -d
 * refs/vibe-validate/ledger <O>` at the tip just listed. Only the ledger ref;
 * run-cache and old notes refs are untouched.
 *
 * @returns `true` when no ledger remains (deleted, or there was none);
 *   `false` when the delete failed, e.g. a writer moved the tip meanwhile
 */
export function deleteLedger(): boolean {
  const ledger = listRefs(LEDGER_REF).find((entry) => entry.ref === LEDGER_REF);
  return ledger === undefined || deleteRefCas(LEDGER_REF, ledger.oid);
}

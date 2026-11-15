/**
 * Idle cleanup of the 0.20.x notes refs (spec 2.12 "Old refs").
 *
 * 0.21 never reads or writes `refs/notes/vibe-validate/validate` or the legacy
 * `.../runs`. After an executing verdict, one `for-each-ref` lists them; when
 * every tip is older than {@link OLD_REF_IDLE_DAYS} days, one `update-ref
 * --stdin` transaction deletes them at the ids just listed, so a 0.20.x write
 * in between fails the transaction and the next run retries. Failures are
 * swallowed (`VV_DEBUG=1` prints them). `run/*` refs are never touched.
 *
 * `refs/notes/vibe-validate/leveled-runs` is deliberately absent: no released
 * version wrote it (only PR #192 development clones have it), and a clone's
 * copy is deleted by hand with the owner's OK.
 *
 * @packageDocumentation
 */

import { deleteRefsTransaction, listRefs } from '@vibe-validate/git';

/** The notes refs 0.20.x and earlier wrote. */
export const OLD_REFS: readonly string[] = ['refs/notes/vibe-validate/validate', 'refs/notes/vibe-validate/runs'];

/** A tip must be older than this many days before cleanup deletes it. */
export const OLD_REF_IDLE_DAYS = 14;

const DAY_MS = 86_400_000;

/** One old ref as listed, for cleanup and for doctor's "a clone on 0.20.x wrote <ref> N days ago". */
export interface OldRef {
  ref: string;
  oid: string;
  /** Whole days since the tip was committed. */
  ageDays: number;
  /** Older than {@link OLD_REF_IDLE_DAYS} days. */
  idle: boolean;
}

/** Test hooks; production callers pass nothing. */
export interface OldRefsDeps {
  /** Runs between the listing and the transaction (simulates a 0.20.x write). */
  afterList?: () => void;
}

/**
 * The old refs present, with one `for-each-ref`.
 *
 * @param nowMs - The clock, for tests
 * @throws Error when `for-each-ref` fails
 */
export function listOldRefs(nowMs: number = Date.now()): OldRef[] {
  return listRefs(OLD_REFS)
    .filter(({ ref }) => OLD_REFS.includes(ref))
    .map(({ ref, oid, committerUnix }) => {
      const ageMs = nowMs - committerUnix * 1000;
      return { ref, oid, ageDays: Math.floor(ageMs / DAY_MS), idle: ageMs > OLD_REF_IDLE_DAYS * DAY_MS };
    });
}

function debug(message: string): void {
  if (process.env.VV_DEBUG === '1') process.stderr.write(`[vv debug] old refs: ${message}\n`);
}

/**
 * Delete the old refs in one transaction when every tip is idle. Never throws.
 *
 * @param nowMs - The clock, for tests
 * @param deps - Test hooks
 */
export function cleanupOldRefs(nowMs: number = Date.now(), deps: OldRefsDeps = {}): void {
  try {
    const refs = listOldRefs(nowMs);
    if (refs.length === 0) return;
    const young = refs.filter((ref) => !ref.idle);
    if (young.length > 0) {
      const written = young.map((ref) => ref.ref + ' was written ' + String(ref.ageDays) + ' days ago');
      debug('kept; ' + written.join(', '));
      return;
    }
    deps.afterList?.();
    if (!deleteRefsTransaction(refs.map(({ ref, oid }) => ({ ref, oid })))) {
      debug('the transaction did not delete them (a ref moved or a lock is held); the next run retries');
    }
  } catch (error) {
    debug(error instanceof Error ? error.message : String(error));
  }
}

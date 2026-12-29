/**
 * One run at a time per config directory or per project (spec 2.8). A run comes
 * here only when the ledger does not answer it, just before it executes.
 */

import { setTimeout as delay } from 'node:timers/promises';

import type { VibeValidateConfig } from '@vibe-validate/config';
import chalk from 'chalk';

import { messageOf } from './ledger-answer.js';
import { acquireLock, type LockInfo, type LockOptions } from './pid-lock.js';
import { detectProjectId } from './project-id.js';
import type { NotRecorded, Outcome } from './verdict.js';

const POLL_MS = 1000;

/** How long a run waits for another: long enough for a full validation, which usually answers this run too. */
export const LOCK_WAIT_SECS = 300;

export interface RunLockOptions {
  /** Take no lock */
  noLock?: boolean;
  /** Give up at once when another run holds the lock */
  noWait?: boolean;
  /** How long to wait for another run before running without the lock */
  waitSecs: number;
}

type LockReason = Extract<NotRecorded, { reason: 'unlocked' | 'no-lock' | 'lock-lost' }>;

/** Leave to execute, with or without the lock. */
export interface RunLock {
  kind: 'ready';
  /** Whether it waited, so that the tree and the ledger may have changed */
  waited: boolean;
  /** Why the passes of this run may not be recorded. Ask when recording: a lock can be lost at any time. */
  whyNoPasses(): LockReason | undefined;
  release(): Promise<void>;
}

function withoutLock(waited: boolean, reason?: LockReason): RunLock {
  return { kind: 'ready', waited, whyNoPasses: () => reason, release: async () => {} };
}

function ranUnlocked(waited: boolean, reason: Omit<Extract<LockReason, { reason: 'unlocked' }>, 'reason'>): RunLock {
  console.error(chalk.yellow(`⚠️  Running without the validation lock: ${reason.why}`));
  return withoutLock(waited, { reason: 'unlocked', ...reason });
}

/** What the lock covers. Exits when the config asks for a project lock and nothing names the project. */
function lockScope(locking: VibeValidateConfig['locking']): LockOptions {
  if (locking?.concurrencyScope !== 'project') return { scope: 'directory' };
  const projectId = locking.projectId ?? detectProjectId();
  if (!projectId) {
    console.error(chalk.red('❌ ERROR: concurrencyScope=project but projectId cannot be detected'));
    console.error(chalk.yellow('Solutions:'));
    console.error('  1. Add locking.projectId to vibe-validate.config.yaml');
    console.error('  2. Ensure git remote is configured');
    console.error('  3. Ensure package.json has name field');
    process.exit(1);
  }
  return { scope: 'project', projectId };
}

function announceWait(holder: LockInfo | undefined, waitSecs: number): void {
  // On stderr, so with --yaml stdout holds only the document
  console.error(chalk.yellow('⏳ Waiting for running validation to complete...'));
  if (holder) {
    console.error(`  PID: ${holder.pid}`);
    console.error(`  Started: ${new Date(holder.startTime).toLocaleTimeString()}`);
  } else {
    console.error('  Holder: unknown');
  }
  console.error(`  Timeout: ${waitSecs}s`);
}

function stillHeldBy(holder: LockInfo | undefined, waitSecs: number): string {
  const who = holder ? `pid ${holder.pid}` : 'holder unknown';
  return `another run (${who}) still held it after ${waitSecs}s`;
}

/**
 * Take the lock, waiting for the run that holds it.
 *
 * @param configDir - Not the current directory, so every run of a project meets the same lock
 * @param treeHash - Shown to the runs that find the lock held
 * @returns Leave to execute, or with `noWait` the outcome that another run holds the lock
 */
export async function acquireForRun(
  configDir: string,
  treeHash: string,
  locking: VibeValidateConfig['locking'],
  { noLock = false, noWait = false, waitSecs }: RunLockOptions,
): Promise<RunLock | Extract<Outcome, { kind: 'lock-held' }>> {
  // The config's word that runs do not overlap, so it also outranks --no-lock
  if (locking?.enabled === false) return withoutLock(false);
  if (noLock) return withoutLock(false, { reason: 'no-lock' });

  const scope = lockScope(locking);
  const deadline = Date.now() + waitSecs * 1000;
  for (let waited = false; ; waited = true) {
    let attempt;
    try {
      attempt = await acquireLock(configDir, treeHash, scope);
    } catch (error) {
      return ranUnlocked(waited, { why: messageOf(error) });
    }
    if (attempt.acquired) {
      const { isMine, release } = attempt;
      return { kind: 'ready', waited, whyNoPasses: () => (isMine() ? undefined : { reason: 'lock-lost' }), release };
    }
    const holder = attempt.existingLock;
    if (noWait) return { kind: 'lock-held', holder };
    if (Date.now() >= deadline) return ranUnlocked(waited, { why: stillHeldBy(holder, waitSecs), heldByAnother: true });
    if (!waited) announceWait(holder, waitSecs);
    await delay(POLL_MS);
  }
}

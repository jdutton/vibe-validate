/**
 * Real-git fixtures shared by the history package's ledger integration tests
 * (writer, prune, old refs). Module scope, per the repo's DRY rule.
 *
 * The ledger plumbing runs in the process cwd with the ambient environment, so
 * {@link useScratchRepositories} makes each test's repository the cwd, scrubs
 * any git variables an outer hook exported, and restores both afterwards.
 */

import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { executeGitCommand, stripGitEnv } from '@vibe-validate/git';
import { normalizedTmpdir } from '@vibe-validate/utils';
import { directoryTemplate } from '@vibe-validate/utils/test-helpers';
import { afterAll, afterEach, beforeEach, expect } from 'vitest';

import type { WriteOutcome, WriterDeps } from '../../src/ledger-writer.js';

export type Backend = 'files' | 'reftable';

export const LEDGER = 'refs/vibe-validate/ledger';

/** Both ref backends, for `describe.each`. */
export const BACKENDS: Backend[] = ['files', 'reftable'];

/** reftable needs git 2.45 or later; older git skips that backend with a logged reason. */
export const REFTABLE_SUPPORTED = (() => {
  // "git version 2.54.0 (Apple Git-157)"
  const [major = 0, minor = 0] = executeGitCommand(['version']).stdout.replace('git version ', '').split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 45);
})();
if (!REFTABLE_SUPPORTED) console.warn('ledger tests: git is older than 2.45; reftable backend skipped');

/** Skip the current test on a backend this git cannot create. */
export function skipUnsupportedBackend(backend: Backend, context: { skip: () => void }): void {
  if (backend === 'reftable' && !REFTABLE_SUPPORTED) context.skip();
}

/**
 * Register per-test setup: a fresh scratch directory, the cwd and environment
 * snapshotted, and every git variable an outer hook exported removed.
 *
 * @returns A getter for the current test's scratch directory
 */
export function useScratchRepositories(prefix: string): () => string {
  let scratch = '';
  let homeCwd = '';
  let envSnapshot: NodeJS.ProcessEnv = {};
  beforeEach(() => {
    homeCwd = process.cwd();
    envSnapshot = { ...process.env };
    scratch = mkdtempSync(join(normalizedTmpdir(), prefix));
    // An outer hook's GIT_DIR would point every ambient spawn elsewhere.
    for (const key of Object.keys(process.env)) {
      if (!(key in stripGitEnv(process.env))) delete process.env[key];
    }
  });
  afterEach(() => {
    process.chdir(homeCwd);
    for (const key of Object.keys(process.env)) {
      if (!(key in envSnapshot)) delete process.env[key];
    }
    Object.assign(process.env, envSnapshot);
    rmSync(scratch, { recursive: true, force: true });
  });
  return () => scratch;
}

/** Fixture git in `repo`, isolated from any repository an outer hook exported. */
export function runGit(repo: string, args: string[], env?: Record<string, string>): string {
  return executeGitCommand(['-c', 'user.name=fixture', '-c', 'user.email=fixture@test', ...args], {
    cwd: repo,
    scrubGitEnv: true,
    suppressStderr: true,
    ...(env ? { env } : {}),
  }).stdout;
}

type ObjectFormat = 'sha1' | 'sha256';

const emptyRepository = (backend: Backend, objectFormat: ObjectFormat): ((dir: string) => void) =>
  directoryTemplate(afterAll, (dir) => {
    runGit(dir, ['init', '-q', `--ref-format=${backend}`, `--object-format=${objectFormat}`]);
  });
const COPY_EMPTY_REPOSITORY = {
  files: { sha1: emptyRepository('files', 'sha1'), sha256: emptyRepository('files', 'sha256') },
  reftable: { sha1: emptyRepository('reftable', 'sha1'), sha256: emptyRepository('reftable', 'sha256') },
};

/** A new repository on the given backend under `scratch`; it becomes the process cwd. */
export function setupRepository(
  scratch: string,
  backend: Backend,
  objectFormat: ObjectFormat = 'sha1',
  name = 'repo',
): string {
  const repo = join(scratch, `${name}-${backend}-${objectFormat}`);
  COPY_EMPTY_REPOSITORY[backend][objectFormat](repo);
  process.chdir(repo);
  return repo;
}

/** An empty commit on the current branch, committed `daysAgo` days before now. */
export function createCommit(repo: string, daysAgo = 0): string {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  runGit(repo, ['commit', '-q', '--allow-empty', '-m', `base ${daysAgo}`], { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
  return runGit(repo, ['rev-parse', 'HEAD']);
}

/** The ledger tip in `repo`, or '' when the ref does not exist. */
export function ledgerTip(repo: string): string {
  return executeGitCommand(['rev-parse', '-q', '--verify', LEDGER], { cwd: repo, scrubGitEnv: true, ignoreErrors: true }).stdout;
}

/**
 * Publish a ledger holding exactly the given notes (tree hash to bytes), as a
 * foreign tool might, replacing whatever ledger was there.
 */
export function seedNotes(repo: string, notes: Record<string, Buffer>): void {
  const now = Math.floor(Date.now() / 1000);
  const files = Object.entries(notes).flatMap(([tree, bytes]) => [
    `M 100644 inline ${tree.slice(0, 2)}/${tree.slice(2)}\ndata ${bytes.length}\n`,
    bytes,
    '\n',
  ]);
  const stream = [`reset ${LEDGER}\ncommit ${LEDGER}\ncommitter fixture <fixture@test> ${now} +0000\ndata 4\nseed\n`, ...files, 'done\n'];
  executeGitCommand(['fast-import', '--quiet', '--force', '--done'], {
    cwd: repo,
    scrubGitEnv: true,
    binary: true,
    stdin: Buffer.concat(stream.map((part) => Buffer.from(part))),
  });
}

/** Publish a ledger with one note holding exactly `bytes` for `tree`. */
export function seedNote(repo: string, tree: string, bytes: Buffer): void {
  seedNotes(repo, { [tree]: bytes });
}

/** The ref lock that blocks a ledger update on each backend (2.6). */
export function backendLockPath(repo: string, backend: Backend): string {
  return backend === 'files'
    ? join(repo, '.git', 'refs', 'vibe-validate', 'ledger.lock')
    : join(repo, '.git', 'reftable', 'tables.list.lock');
}

/**
 * Hold the backend's ref lock file, two minutes old, while `blocked` runs on
 * an injected clock; then require a write-failed outcome that names the file
 * with its age, and the ledger tip unmoved (2.6, 2.12).
 */
export async function expectBlockedByStaleLock(
  repo: string,
  backend: Backend,
  blocked: (clock: WriterDeps) => Promise<WriteOutcome | { kind: 'dry-run' }>,
): Promise<void> {
  const tip = ledgerTip(repo);
  const lock = backendLockPath(repo, backend);
  writeFileSync(lock, '');
  const twoMinutesAgo = new Date(Date.now() - 120_000);
  utimesSync(lock, twoMinutesAgo, twoMinutesAgo);
  let outcome: WriteOutcome | { kind: 'dry-run' };
  try {
    outcome = await blocked(createInjectedClock());
  } finally {
    unlinkSync(lock);
  }
  expect(outcome).toMatchObject({ kind: 'write-failed', cause: expect.stringContaining('update-ref did not commit') });
  const lockFiles = outcome.kind === 'write-failed' ? outcome.lockFiles : [];
  expect(lockFiles).toHaveLength(1);
  const suffix = backend === 'files' ? join('refs', 'vibe-validate', 'ledger.lock') : join('reftable', 'tables.list.lock');
  expect(lockFiles[0]?.path.endsWith(suffix)).toBe(true);
  expect(lockFiles[0]?.ageSecs).toBeGreaterThanOrEqual(119);
  expect(ledgerTip(repo)).toBe(tip);
}

/** A clock that moves only when the retry loop sleeps; `onSleep` runs before each sleep returns. */
export function createInjectedClock(onSleep?: (count: number) => Promise<void> | void): WriterDeps {
  let time = 0;
  let count = 0;
  return {
    now: () => time,
    random: () => 1,
    sleep: async (ms: number) => {
      time += ms;
      await onSleep?.(++count);
    },
  };
}

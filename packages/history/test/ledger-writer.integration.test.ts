/**
 * Ledger writer against a real `git`, on both ref backends (spec 3.2 "Writes"
 * and the git-environment item).
 *
 * The ledger plumbing runs in the process cwd with the ambient environment, so
 * each test makes its repository the cwd and restores both afterwards.
 */

import { existsSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { executeGitCommand, readLedgerNote, stripGitEnv } from '@vibe-validate/git';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readNoteForDisplay } from '../src/ledger-display.js';
import type { LedgerRecord } from '../src/ledger-schema.js';
import { withholdPasses, writeLedgerRecord, type WriteOutcome, type WriterDeps } from '../src/ledger-writer.js';

import { createFullRecord, createStepEntry } from './helpers/ledger-fixtures.js';

type Backend = 'files' | 'reftable';

const LEDGER = 'refs/vibe-validate/ledger';
const SHA1_TREE = `5e${'7'.repeat(38)}`;
const SHA256_TREE = `5e${'7'.repeat(62)}`;

/** reftable needs git 2.45 or later; older git skips that backend with a logged reason. */
const REFTABLE_SUPPORTED = (() => {
  // "git version 2.54.0 (Apple Git-157)"
  const [major = 0, minor = 0] = executeGitCommand(['version']).stdout.replace('git version ', '').split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 45);
})();
if (!REFTABLE_SUPPORTED) console.warn('ledger-writer: git is older than 2.45; reftable backend skipped');

let scratch: string;
let homeCwd: string;
let envSnapshot: NodeJS.ProcessEnv;

/** Fixture git in `repo`, isolated from any repository an outer hook exported. */
function runGit(repo: string, args: string[]): string {
  return executeGitCommand(['-c', 'user.name=fixture', '-c', 'user.email=fixture@test', ...args], {
    cwd: repo,
    scrubGitEnv: true,
    suppressStderr: true,
  }).stdout;
}

/** A new repository on the given backend; it becomes the process cwd. */
function setupRepository(backend: Backend, objectFormat: 'sha1' | 'sha256' = 'sha1', name = 'repo'): string {
  const repo = mkdirSyncReal(join(scratch, `${name}-${backend}-${objectFormat}`), { recursive: true });
  runGit(repo, ['init', '-q', `--ref-format=${backend}`, `--object-format=${objectFormat}`]);
  process.chdir(repo);
  return repo;
}

/** The ledger tip in `repo`, or '' when the ref does not exist. */
function ledgerTip(repo: string): string {
  return executeGitCommand(['rev-parse', '-q', '--verify', LEDGER], { cwd: repo, scrubGitEnv: true, ignoreErrors: true }).stdout;
}

/** A full record for `tree` whose one step has `outcome`. */
function createRecord(tree: string, runId: string, outcome = 'failed'): LedgerRecord {
  const step = createStepEntry({ fingerprint: `fp-${runId}`, outcome });
  return createFullRecord({ tree, runId, steps: [step] }) as unknown as LedgerRecord;
}

/** The note bytes for `tree` in the cwd repository, or null with no note. */
function readNoteBytes(tree: string): Buffer | null {
  const read = readLedgerNote(tree, Number.MAX_SAFE_INTEGER);
  return read.kind === 'bytes' ? read.bytes : null;
}

/** Publish a note holding exactly `bytes` for `tree`, as a foreign tool might. */
function seedNote(repo: string, tree: string, bytes: Buffer): void {
  const options = { cwd: repo, scrubGitEnv: true } as const;
  const blob = executeGitCommand(['hash-object', '-w', '--stdin'], { ...options, binary: true, stdin: bytes }).stdout.toString('utf8').trim();
  const subtree = executeGitCommand(['mktree'], { ...options, stdin: `100644 blob ${blob}\t${tree.slice(2)}\n` }).stdout;
  const top = executeGitCommand(['mktree'], { ...options, stdin: `040000 tree ${subtree}\t${tree.slice(0, 2)}\n` }).stdout;
  runGit(repo, ['update-ref', LEDGER, runGit(repo, ['commit-tree', top, '-m', 'seed'])]);
}

/** The runIds of the records in the note for `tree`, in line order. */
function readRunIds(tree: string): string[] {
  const bytes = readNoteBytes(tree);
  if (!bytes) return [];
  return readNoteForDisplay(bytes, tree).records.map((line) => line.record?.runId ?? `blocking: ${line.blocking ?? ''}`);
}

/** Write one record for `tree` and require it committed. */
async function writeRecord(tree: string, runId: string, deps?: WriterDeps): Promise<WriteOutcome> {
  const outcome = await writeLedgerRecord(tree, () => createRecord(tree, runId), deps);
  expect(outcome.kind).toBe('committed');
  return outcome;
}

/** The ref lock that blocks a ledger update on each backend (2.6). */
function backendLockPath(repo: string, backend: Backend): string {
  return backend === 'files'
    ? join(repo, '.git', 'refs', 'vibe-validate', 'ledger.lock')
    : join(repo, '.git', 'reftable', 'tables.list.lock');
}

/** A clock that moves only when the writer sleeps; `onSleep` runs before each sleep returns. */
function createInjectedClock(onSleep?: (count: number) => Promise<void> | void): WriterDeps {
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

/**
 * A writer that pauses before every step, for a different time per writer and
 * step, so concurrent writers interleave between read and update-ref.
 */
function createInterleaving(writer: number): WriterDeps {
  return { yieldPoint: (step) => new Promise((resolve) => setTimeout(resolve, (writer + step) % 3)) };
}

/** Resolve once `path` exists; reject after `timeoutMs`. */
async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Start an ordinary `git update-ref refs/heads/unrelated <oid>` in a worker
 * thread and hold it at "prepared", its ref locks taken (on reftable that is
 * `tables.list.lock`, shared by every ref), via a reference-transaction hook
 * that waits for a release file. `release()` lets it commit.
 */
async function holdUnrelatedRefUpdate(repo: string, oid: string): Promise<{ release: () => Promise<boolean> }> {
  const marks = mkdirSyncReal(join(scratch, 'marks'), { recursive: true }).replaceAll('\\', '/');
  const hook = [
    '#!/bin/sh',
    'test "$1" = prepared || exit 0',
    'input=$(cat)',
    'case "$input" in *refs/heads/unrelated*) ;; *) exit 0 ;; esac',
    `: > '${marks}/prepared'`,
    `while test ! -f '${marks}/release'; do sleep 0.02; done`,
    '',
  ].join('\n');
  writeFileSync(join(repo, '.git', 'hooks', 'reference-transaction'), hook, { mode: 0o755 });
  const worker = new Worker(new URL('helpers/ref-update-worker.mjs', import.meta.url), {
    workerData: { repo, ref: 'refs/heads/unrelated', oid },
  });
  const done = new Promise<boolean>((resolve, reject) => {
    worker.once('message', (success: boolean) => resolve(success));
    worker.once('error', reject);
  });
  await waitForFile(join(marks, 'prepared'));
  let released = false;
  return {
    release: async () => {
      if (!released) writeFileSync(join(marks, 'release'), '');
      released = true;
      const success = await done;
      await worker.terminate();
      return success;
    },
  };
}

beforeEach(() => {
  homeCwd = process.cwd();
  envSnapshot = { ...process.env };
  scratch = mkdtempSync(join(normalizedTmpdir(), 'vv-ledger-writer-'));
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

describe.each<Backend>(['files', 'reftable'])('ledger writer (%s refs)', (backend) => {
  beforeEach((context) => {
    if (backend === 'reftable' && !REFTABLE_SUPPORTED) context.skip();
  });

  it('first write is a root commit: parentless, created with an empty old value', async () => {
    const repo = setupRepository(backend);
    expect(await writeRecord(SHA1_TREE, 'run-1')).toEqual({ kind: 'committed', attempts: 1 });
    const tip = ledgerTip(repo);
    expect(runGit(repo, ['cat-file', '-p', tip])).not.toMatch(/^parent /m);
    expect(runGit(repo, ['ls-tree', '-r', '--name-only', tip])).toBe(`5e/${'7'.repeat(38)}`);
    expect(readRunIds(SHA1_TREE)).toEqual(['run-1']);
  });

  it('later commits stay parentless and keep every earlier record and note', async () => {
    const repo = setupRepository(backend);
    const otherTree = `9a${'1'.repeat(38)}`;
    await writeRecord(SHA1_TREE, 'run-1');
    await writeRecord(otherTree, 'other');
    await writeRecord(SHA1_TREE, 'run-2');
    expect(runGit(repo, ['cat-file', '-p', ledgerTip(repo)])).not.toMatch(/^parent /m);
    expect(readRunIds(SHA1_TREE)).toEqual(['run-1', 'run-2']);
    expect(readRunIds(otherTree)).toEqual(['other']);
  });

  it('writes with no git identity (HOME and USERPROFILE cleared)', async () => {
    const repo = setupRepository(backend);
    runGit(repo, ['config', 'user.useConfigOnly', 'true']);
    for (const key of ['HOME', 'USERPROFILE', 'EMAIL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      delete process.env[key];
    }
    process.env.XDG_CONFIG_HOME = mkdirSyncReal(join(scratch, 'no-config'), { recursive: true });
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    await writeRecord(SHA1_TREE, 'anonymous');
    expect(runGit(repo, ['cat-file', '-p', ledgerTip(repo)])).toMatch(/^committer vibe-validate <vibe-validate@localhost> /m);
  });

  it('a minimal record carries finishedAt and writeError', async () => {
    setupRepository(backend);
    const broken = createFullRecord({
      tree: SHA1_TREE,
      steps: [createStepEntry({ outcome: 'failed', durationSecs: -1 })],
    }) as unknown as LedgerRecord;
    await writeLedgerRecord(SHA1_TREE, () => broken);
    const [line] = readNoteForDisplay(readNoteBytes(SHA1_TREE) ?? Buffer.alloc(0), SHA1_TREE).records;
    expect(line?.record).toMatchObject({ finishedAt: broken.finishedAt, writeError: expect.any(String) });
  });

  it('bytes exact: every byte of a foreign note survives and a newline is added only where missing', async () => {
    const repo = setupRepository(backend);
    const foreign = Buffer.concat([Buffer.from('{"v":1,"runId":"x"}\r\n  spaced  \n\n'), Buffer.from([0xff, 0x80]), Buffer.from(' no final newline')]);
    seedNote(repo, SHA1_TREE, foreign);

    await writeRecord(SHA1_TREE, 'appended');
    const first = `${JSON.stringify(createRecord(SHA1_TREE, 'appended'))}\n`;
    expect(readNoteBytes(SHA1_TREE)?.equals(Buffer.concat([foreign, Buffer.from(`\n${first}`)]))).toBe(true);

    await writeRecord(SHA1_TREE, 'second');
    const second = `${JSON.stringify(createRecord(SHA1_TREE, 'second'))}\n`;
    expect(readNoteBytes(SHA1_TREE)?.equals(Buffer.concat([foreign, Buffer.from(`\n${first}${second}`)]))).toBe(true);
  });

  it('a note unreadable as a whole at O is appended to, not replaced', async () => {
    const repo = setupRepository(backend);
    const valid = `${JSON.stringify(createRecord(SHA1_TREE, 'r1'))}\n`;
    const unreadable = Buffer.concat([Buffer.from(valid), Buffer.from([0xc3, 0x28, 0x0a])]);
    seedNote(repo, SHA1_TREE, unreadable);
    expect(readNoteForDisplay(unreadable, SHA1_TREE).unreadable).toBe('not-utf8');

    await writeRecord(SHA1_TREE, 'after');
    const after = readNoteBytes(SHA1_TREE) ?? Buffer.alloc(0);
    expect(after.subarray(0, unreadable.length).equals(unreadable)).toBe(true);
    expect(after.subarray(unreadable.length).toString('utf8')).toBe(`${JSON.stringify(createRecord(SHA1_TREE, 'after'))}\n`);
  });

  it('SHA-256 repository: 64-digit tree, commit and note path', async () => {
    const repo = setupRepository(backend, 'sha256');
    await writeRecord(SHA256_TREE, 'sha256-run');
    expect(ledgerTip(repo)).toMatch(/^[0-9a-f]{64}$/);
    expect(runGit(repo, ['ls-tree', '-r', '--name-only', LEDGER])).toBe(`5e/${'7'.repeat(62)}`);
    expect(readRunIds(SHA256_TREE)).toEqual(['sha256-run']);
  });

  it.each([1, 2, 3, 4, 5, 6] as const)('a kill at step %i leaves the ledger as it was', async (killAt) => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'before');
    const tip = ledgerTip(repo);
    const outcome = await writeLedgerRecord(SHA1_TREE, () => createRecord(SHA1_TREE, 'killed'), {
      yieldPoint: async (step) => {
        if (step === killAt) throw new Error('killed');
      },
    });
    expect(outcome.kind).toBe('write-failed');
    expect(ledgerTip(repo)).toBe(tip);
    expect(readRunIds(SHA1_TREE)).toEqual(['before']);
  });

  it('a missing object named by O fails step 1 and writes nothing', async () => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'doomed');
    const tip = ledgerTip(repo);
    const blob = runGit(repo, ['rev-parse', `${LEDGER}:5e/${'7'.repeat(38)}`]);
    unlinkSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const outcome = await writeLedgerRecord(SHA1_TREE, () => createRecord(SHA1_TREE, 'next'));
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: expect.stringMatching(/^step 1: .*missing/) });
    expect(ledgerTip(repo)).toBe(tip);
  });

  it('a tip moved between read and update-ref retries and commits, keeping both records', async () => {
    setupRepository(backend);
    await writeRecord(SHA1_TREE, 'first');
    let raced = false;
    const outcome = await writeRecord(SHA1_TREE, 'mine', {
      yieldPoint: async (step) => {
        if (step === 6 && !raced) {
          raced = true;
          await writeRecord(SHA1_TREE, 'racer');
        }
      },
    });
    expect(outcome).toEqual({ kind: 'committed', attempts: 2 });
    expect(readRunIds(SHA1_TREE)).toEqual(['first', 'racer', 'mine']);
  });

  it('a ref created between read and update-ref retries and commits', async () => {
    setupRepository(backend);
    let raced = false;
    const outcome = await writeRecord(SHA1_TREE, 'mine', {
      yieldPoint: async (step) => {
        if (step === 6 && !raced) {
          raced = true;
          await writeRecord(SHA1_TREE, 'creator');
        }
      },
    });
    expect(outcome).toEqual({ kind: 'committed', attempts: 2 });
    expect(readRunIds(SHA1_TREE)).toEqual(['creator', 'mine']);
  });

  it('a ref deleted between read and update-ref retries and commits', async () => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'pruned');
    let raced = false;
    const outcome = await writeRecord(SHA1_TREE, 'mine', {
      yieldPoint: async (step) => {
        if (step === 6 && !raced) {
          raced = true;
          runGit(repo, ['update-ref', '-d', LEDGER]);
        }
      },
    });
    expect(outcome).toEqual({ kind: 'committed', attempts: 2 });
    expect(readRunIds(SHA1_TREE)).toEqual(['mine']);
  });

  it('a ref lock file released within the budget retries and commits', async () => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'first');
    const lock = backendLockPath(repo, backend);
    writeFileSync(lock, '');
    const outcome = await writeRecord(SHA1_TREE, 'mine', createInjectedClock((count) => (count === 1 ? unlinkSync(lock) : undefined)));
    expect(outcome).toEqual({ kind: 'committed', attempts: 2 });
    expect(readRunIds(SHA1_TREE)).toEqual(['first', 'mine']);
  });

  it('an unrelated ref update in flight retries (reftable) or does not block (files), and commits', async () => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'first');
    const unrelatedTarget = ledgerTip(repo);
    const held = await holdUnrelatedRefUpdate(repo, unrelatedTarget);
    const outcome = await writeRecord(
      SHA1_TREE,
      'mine',
      createInjectedClock(async () => {
        await held.release();
      }),
    );
    expect(await held.release()).toBe(true);
    expect(outcome).toEqual({ kind: 'committed', attempts: backend === 'reftable' ? 2 : 1 });
    expect(readRunIds(SHA1_TREE)).toEqual(['first', 'mine']);
    expect(runGit(repo, ['rev-parse', 'refs/heads/unrelated'])).toBe(unrelatedTarget);
  });

  it('a lock file held through the budget gives write-failed naming the file and its age', async () => {
    const repo = setupRepository(backend);
    await writeRecord(SHA1_TREE, 'first');
    const tip = ledgerTip(repo);
    const lock = backendLockPath(repo, backend);
    writeFileSync(lock, '');
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    utimesSync(lock, twoMinutesAgo, twoMinutesAgo);
    const outcome = await writeLedgerRecord(SHA1_TREE, () => createRecord(SHA1_TREE, 'blocked'), createInjectedClock());
    unlinkSync(lock);
    expect(outcome).toMatchObject({ kind: 'write-failed', cause: expect.stringContaining('update-ref did not commit') });
    const lockFiles = outcome.kind === 'write-failed' ? outcome.lockFiles : [];
    expect(lockFiles).toHaveLength(1);
    expect(lockFiles[0]?.path.endsWith(backend === 'files' ? join('refs', 'vibe-validate', 'ledger.lock') : join('reftable', 'tables.list.lock'))).toBe(true);
    expect(lockFiles[0]?.ageSecs).toBeGreaterThanOrEqual(119);
    expect(ledgerTip(repo)).toBe(tip);
  });

  it('concurrent writers on one tree keep every record within the budget', async () => {
    setupRepository(backend);
    // Four, not the loss-rate measurement's 8 and 16: in one process every
    // spawn is synchronous, so writers share one event loop and a loaded
    // machine would spend the budget on scheduling, not contention.
    const runIds = Array.from({ length: 4 }, (_, index) => `writer-${index}`);
    const outcomes = await Promise.all(
      runIds.map((runId, writer) => writeLedgerRecord(SHA1_TREE, () => createRecord(SHA1_TREE, runId), createInterleaving(writer))),
    );
    expect(outcomes.every((outcome) => outcome.kind === 'committed')).toBe(true);
    expect(outcomes.some((outcome) => outcome.kind === 'committed' && outcome.attempts > 1)).toBe(true);
    expect([...readRunIds(SHA1_TREE)].sort((a, b) => a.localeCompare(b))).toEqual(runIds);
  });

  it('an all-pass record whose passes are withheld writes nothing', async () => {
    const repo = setupRepository(backend);
    const outcome = await writeLedgerRecord(SHA1_TREE, () => withholdPasses(createRecord(SHA1_TREE, 'green', 'passed'), ['tree-changed']));
    expect(outcome).toEqual({ kind: 'skipped-empty' });
    expect(ledgerTip(repo)).toBe('');
  });

  it('with GIT_DIR exported, the write lands in that repository, not the cwd one', async () => {
    const target = setupRepository(backend, 'sha1', 'target');
    const bystander = setupRepository(backend, 'sha1', 'bystander');
    process.env.GIT_DIR = join(target, '.git');
    await writeRecord(SHA1_TREE, 'hooked');
    delete process.env.GIT_DIR;
    expect(process.cwd()).toBe(bystander);
    expect(ledgerTip(bystander)).toBe('');
    expect(ledgerTip(target)).toMatch(/^[0-9a-f]{40}$/);
  });
});

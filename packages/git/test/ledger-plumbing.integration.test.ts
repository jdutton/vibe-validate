/**
 * Ledger plumbing against a real `git`, on both ref backends (spec 2.3, 2.4,
 * 2.6, 3.2).
 *
 * Real repositories throughout: what is pinned here is what git itself does
 * with `cat-file --batch`, `mktree`, `commit-tree` and `update-ref`'s old
 * value, and a mock would only restate this file's assumptions.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { deleteGitObject, directoryTemplate } from '@vibe-validate/utils/test-helpers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { stripGitEnv } from '../src/git-env.js';
import { executeGitCommand } from '../src/git-executor.js';
import {
  commitTree,
  deleteRefCas,
  deleteRefsTransaction,
  diffNameOnly,
  hashObject,
  LEDGER_NOTE_MAX_BYTES,
  LEDGER_REF,
  LedgerObjectMissingError,
  listRefs,
  lsTreeNames,
  mkTree,
  notePath,
  openLedgerSession,
  readLedgerNote,
  readLedgerObjects,
  refLockFiles,
  revParseDisplay,
  updateRefCas,
  type TreeEntry,
} from '../src/ledger-plumbing.js';

type RefFormat = 'files' | 'reftable';

/** reftable needs git 2.45 or later. */
function gitSupportsReftable(): boolean {
  // "git version 2.54.0 (Apple Git-157)"
  const [major = 0, minor = 0] = (executeGitCommand(['--version']).stdout.split(' ')[2] ?? '').split('.').map(Number);
  return major > 2 || (major === 2 && minor >= 45);
}

const REFTABLE_OK = gitSupportsReftable();
if (!REFTABLE_OK) {
  console.warn('ledger-plumbing: git older than 2.45 has no reftable backend; reftable variant skipped');
}

const IDENTITY_KEYS = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'EMAIL',
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_COMMITTER_DATE',
] as const;

const TREE_A = `ab${'1'.repeat(38)}`;
const TREE_B = `cd${'2'.repeat(38)}`;

let tempRoot: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;

/** Run git for fixture setup in `cwd`, never against a repository an outer hook exported. */
function git(cwd: string, ...args: string[]): string {
  return executeGitCommand(['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    scrubGitEnv: true,
    suppressStderr: true,
  }).stdout;
}

const emptyRepo = (refFormat: RefFormat, objectFormat: 'sha1' | 'sha256'): ((dir: string) => void) =>
  directoryTemplate(afterAll, (dir) => {
    git(dir, 'init', '-q', `--ref-format=${refFormat}`, `--object-format=${objectFormat}`);
  });
const COPY_EMPTY_REPO = {
  files: { sha1: emptyRepo('files', 'sha1'), sha256: emptyRepo('files', 'sha256') },
  reftable: { sha1: emptyRepo('reftable', 'sha1'), sha256: emptyRepo('reftable', 'sha256') },
};

/** A fresh repository with the given ref backend, made the process cwd. */
function setupRepo(refFormat: RefFormat, objectFormat: 'sha1' | 'sha256' = 'sha1'): string {
  const dir = join(tempRoot, `repo-${refFormat}-${objectFormat}`);
  COPY_EMPTY_REPO[refFormat][objectFormat](dir);
  process.chdir(dir);
  return dir;
}

/** Build the two-level tree for one note and commit it, parentless. */
function createNoteCommit(tree: string, bytes: Buffer, others: TreeEntry[] = []): string {
  const { dir, file } = notePath(tree);
  const blob = hashObject(bytes);
  const sub = mkTree([{ mode: '100644', type: 'blob', oid: blob, name: file }]);
  const top = mkTree([...others, { mode: '040000', type: 'tree', oid: sub, name: dir }]);
  return commitTree(top, 'vibe-validate: test');
}

/** Write a note for `tree` and publish it with a create-or-move CAS. */
async function setupNote(tree: string, bytes: Buffer): Promise<string> {
  const before = await readLedgerObjects(tree);
  const others = before.top.filter((entry) => entry.name !== notePath(tree).dir);
  const commit = createNoteCommit(tree, bytes, others);
  expect(updateRefCas(LEDGER_REF, commit, before.tip, 'vibe-validate: test')).toBe(true);
  return commit;
}

function expectBytes(read: ReturnType<typeof readLedgerNote>, bytes: Buffer): void {
  expect(read.kind).toBe('bytes');
  if (read.kind === 'bytes') expect(read.bytes.equals(bytes)).toBe(true);
}

beforeEach(() => {
  originalCwd = process.cwd();
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-ledger-plumbing-'));
  // An outer hook's GIT_DIR would point every ambient spawn at another repository.
  const kept = stripGitEnv(process.env);
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (!(key in kept)) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
  for (const key of IDENTITY_KEYS) savedEnv[key] ??= process.env[key];
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe.each<RefFormat>(['files', 'reftable'])('ledger plumbing (%s refs)', (refFormat) => {
  beforeEach((context) => {
    if (refFormat === 'reftable' && !REFTABLE_OK) context.skip();
  });

  it('readLedgerNote returns missing with no ref', () => {
    setupRepo(refFormat);
    expect(readLedgerNote(TREE_A)).toEqual({ kind: 'missing' });
  });

  it('readLedgerObjects with no ref reports no tip and the repository hash length', async () => {
    setupRepo(refFormat);
    const read = await readLedgerObjects(TREE_A);
    expect(read).toEqual({ tip: null, hashLength: 40, top: [], sub: [], noteBytes: null });
  });

  it('round trip: write a note via hashObject/mkTree/commitTree/updateRefCas and read the same bytes', async () => {
    setupRepo(refFormat);
    const bytes = Buffer.from('{"v":1,"runId":"r1"}\n');
    const commit = await setupNote(TREE_A, bytes);

    expectBytes(readLedgerNote(TREE_A), bytes);
    expect(readLedgerNote(TREE_B)).toEqual({ kind: 'missing' });

    const read = await readLedgerObjects(TREE_A);
    expect(read.tip).toBe(commit);
    expect(read.hashLength).toBe(40);
    expect(read.top.map((entry) => entry.name)).toEqual(['ab']);
    expect(read.top[0]).toMatchObject({ mode: '040000', type: 'tree' });
    expect(read.sub).toEqual([expect.objectContaining({ mode: '100644', type: 'blob', name: '1'.repeat(38) })]);
    expect(read.noteBytes?.equals(bytes)).toBe(true);
  });

  it('bytes exact: CR, trailing spaces, blank lines, no final newline, a 0xFF byte survive', async () => {
    setupRepo(refFormat);
    const bytes = Buffer.concat([
      Buffer.from('{"v":1,"runId":"a"}\r\n  trailing   \n\n\nforeign '),
      Buffer.from([0xff, 0xfe, 0x00, 0x80]),
      Buffer.from(' line without newline   '),
    ]);
    await setupNote(TREE_A, bytes);

    expectBytes(readLedgerNote(TREE_A), bytes);
    const read = await readLedgerObjects(TREE_A);
    expect(read.noteBytes?.equals(bytes)).toBe(true);
  });

  it('readLedgerNote reports oversize from the batch header with the cap lowered', async () => {
    setupRepo(refFormat);
    const bytes = Buffer.alloc(4096, 0x61);
    await setupNote(TREE_A, bytes);
    // Far over the cap: the read overruns maxBuffer and the header decides.
    expect(readLedgerNote(TREE_A, 1024)).toEqual({ kind: 'oversize', size: 4096 });
    // One byte over: the whole note fits in maxBuffer and is still oversize.
    expect(readLedgerNote(TREE_A, 4095)).toEqual({ kind: 'oversize', size: 4096 });
    expectBytes(readLedgerNote(TREE_A, 4096), bytes);
  });

  it('a note over 10 MiB is oversize to readers and read whole by the writer', async () => {
    setupRepo(refFormat);
    const size = 11 * 1024 * 1024;
    const bytes = Buffer.alloc(size, 0x62);
    bytes[size - 1] = 0xff;
    await setupNote(TREE_A, bytes);
    expect(LEDGER_NOTE_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(readLedgerNote(TREE_A)).toEqual({ kind: 'oversize', size });

    const read = await readLedgerObjects(TREE_A);
    expect(read.noteBytes?.equals(bytes)).toBe(true);

    const session = await openLedgerSession();
    try {
      const blob = (await session.readSubtree('ab'))[0]?.oid ?? '';
      expect(await session.readBlob(blob)).toEqual({ kind: 'oversize', size });
      const whole = await session.readBlob(blob, Number.POSITIVE_INFINITY);
      expect(whole.kind === 'bytes' && whole.bytes.length).toBe(size);
    } finally {
      await session.close();
    }
  });

  it('parentless commit', async () => {
    const dir = setupRepo(refFormat);
    const commit = await setupNote(TREE_A, Buffer.from('x\n'));
    const body = git(dir, 'cat-file', 'commit', commit);
    expect(body).not.toMatch(/^parent /m);
    expect(body).toMatch(/^author vibe-validate <vibe-validate@localhost> /m);
    expect(body).toMatch(/^committer vibe-validate <vibe-validate@localhost> /m);
  });

  it('commit-tree works with no git identity configured', () => {
    const dir = setupRepo(refFormat);
    const emptyHome = join(tempRoot, 'empty-home');
    mkdirSyncReal(emptyHome, { recursive: true });
    for (const key of IDENTITY_KEYS) delete process.env[key];
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.XDG_CONFIG_HOME = emptyHome;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    // Without this git guesses a name from the account database, and the test
    // would pass with or without vv's identity.
    git(dir, 'config', 'user.useConfigOnly', 'true');
    const top = mkTree([]);
    const plain = executeGitCommand(['commit-tree', top, '-m', 'x'], { ignoreErrors: true, suppressStderr: true });
    expect(plain.success).toBe(false);

    const commit = commitTree(top, 'vibe-validate: no identity');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('updateRefCas with empty old value is create-only', async () => {
    setupRepo(refFormat);
    const first = createNoteCommit(TREE_A, Buffer.from('1\n'));
    const second = createNoteCommit(TREE_A, Buffer.from('2\n'));
    expect(updateRefCas(LEDGER_REF, first, null, 'vibe-validate: create')).toBe(true);
    expect(updateRefCas(LEDGER_REF, second, null, 'vibe-validate: create again')).toBe(false);
    expect((await readLedgerObjects(TREE_A)).tip).toBe(first);
  });

  it('updateRefCas fails when the tip moved', async () => {
    setupRepo(refFormat);
    const first = createNoteCommit(TREE_A, Buffer.from('1\n'));
    const second = createNoteCommit(TREE_A, Buffer.from('2\n'));
    const third = createNoteCommit(TREE_A, Buffer.from('3\n'));
    expect(updateRefCas(LEDGER_REF, first, null, 'm')).toBe(true);
    expect(updateRefCas(LEDGER_REF, second, first, 'm')).toBe(true);
    expect(updateRefCas(LEDGER_REF, third, first, 'm')).toBe(false);
    expect((await readLedgerObjects(TREE_A)).tip).toBe(second);
  });

  it('changes a symbolic ref itself, never the ref it names', () => {
    setupRepo(refFormat);
    const target = 'refs/heads/target';
    const [first, second] = [createNoteCommit(TREE_A, Buffer.from('a\n')), createNoteCommit(TREE_B, Buffer.from('b\n'))];
    const point = (): unknown => executeGitCommand(['symbolic-ref', LEDGER_REF, target]);
    const oids = (): string[] => listRefs('refs/').map(({ ref, oid }) => `${ref} ${oid}`);
    expect(updateRefCas(target, first, null, 'm')).toBe(true);

    point();
    expect(updateRefCas(LEDGER_REF, second, first, 'm')).toBe(true);
    expect(oids()).toEqual([`${target} ${first}`, `${LEDGER_REF} ${second}`]);

    point();
    expect(deleteRefCas(LEDGER_REF, first)).toBe(true);
    expect(oids()).toEqual([`${target} ${first}`]);

    point();
    expect(deleteRefsTransaction([{ ref: LEDGER_REF, oid: first }])).toBe(true);
    expect(oids()).toEqual([`${target} ${first}`]);
  });

  it('deleteRefCas deletes only at the expected old value', async () => {
    setupRepo(refFormat);
    const first = createNoteCommit(TREE_A, Buffer.from('1\n'));
    const second = createNoteCommit(TREE_A, Buffer.from('2\n'));
    expect(updateRefCas(LEDGER_REF, first, null, 'm')).toBe(true);
    expect(deleteRefCas(LEDGER_REF, second)).toBe(false);
    expect((await readLedgerObjects(TREE_A)).tip).toBe(first);
    expect(deleteRefCas(LEDGER_REF, first)).toBe(true);
    expect(readLedgerNote(TREE_A)).toEqual({ kind: 'missing' });
  });

  it('SHA-256 repository: hashLength 64', async () => {
    setupRepo(refFormat, 'sha256');
    const tree = 'ef'.padEnd(64, '3');
    expect((await readLedgerObjects(tree)).hashLength).toBe(64);
    const bytes = Buffer.from('sha256 note\n');
    const commit = await setupNote(tree, bytes);
    expect(commit).toMatch(/^[0-9a-f]{64}$/);
    const read = await readLedgerObjects(tree);
    expect(read.hashLength).toBe(64);
    expect(read.noteBytes?.equals(bytes)).toBe(true);
    expectBytes(readLedgerNote(tree), bytes);
  });

  it.each([
    ['commit', LEDGER_REF, TREE_B],
    ['top tree', `${LEDGER_REF}^{tree}`, TREE_B],
    ['directory of the note', `${LEDGER_REF}:ab`, TREE_A],
    ['note blob', `${LEDGER_REF}:ab/${TREE_A.slice(2)}`, TREE_A],
  ])('readLedgerNote does not answer missing when the %s is lost', async (_what, revision, tree) => {
    const dir = setupRepo(refFormat);
    await setupNote(TREE_A, Buffer.from('doomed\n'));
    deleteGitObject(dir, git(dir, 'rev-parse', revision).trim());
    expect(() => readLedgerNote(tree)).toThrow(`${LEDGER_REF} cannot be read`);
  });

  it('a ledger whose commit is lost is an error to a session, not an absent ledger', async () => {
    const dir = setupRepo(refFormat);
    deleteGitObject(dir, await setupNote(TREE_A, Buffer.from('doomed\n')));
    await expect(openLedgerSession()).rejects.toThrow(`${LEDGER_REF} cannot be read`);
  });

  it('readLedgerObjects throws LedgerObjectMissingError when the note blob is deleted from the object store', async () => {
    const dir = setupRepo(refFormat);
    await setupNote(TREE_A, Buffer.from('doomed\n'));
    const blob = (await readLedgerObjects(TREE_A)).sub[0]?.oid ?? '';
    deleteGitObject(dir, blob);
    await expect(readLedgerObjects(TREE_A)).rejects.toBeInstanceOf(LedgerObjectMissingError);
  });

  it('openLedgerSession reads every note at one pinned tip while the ref moves', async () => {
    setupRepo(refFormat);
    await setupNote(TREE_A, Buffer.from('a\n'));
    const session = await openLedgerSession();
    try {
      const pinned = session.tip;
      await setupNote(TREE_B, Buffer.from('b\n'));
      expect(session.top.map((entry) => entry.name)).toEqual(['ab']);
      const sub = await session.readSubtree('ab');
      expect(sub).toHaveLength(1);
      expect(await session.readBlob(sub[0]?.oid ?? '')).toEqual({ kind: 'bytes', bytes: Buffer.from('a\n') });
      expect(await session.readSubtree('cd')).toEqual([]);
      expect(session.tip).toBe(pinned);
    } finally {
      await session.close();
    }
    expect((await readLedgerObjects(TREE_B)).top.map((entry) => entry.name)).toEqual(['ab', 'cd']);
  });

  it('lsTreeNames lists every note path and diffNameOnly names what changed', async () => {
    setupRepo(refFormat);
    await setupNote(TREE_A, Buffer.from('a\n'));
    const before = (await readLedgerObjects(TREE_A)).tip ?? '';
    await setupNote(TREE_B, Buffer.from('b\n'));
    expect(lsTreeNames(LEDGER_REF)).toEqual([`ab/${'1'.repeat(38)}`, `cd/${'2'.repeat(38)}`]);
    expect(diffNameOnly(before, LEDGER_REF)).toEqual([`cd/${'2'.repeat(38)}`]);
  });

  it('revParseDisplay is empty on an unborn branch', () => {
    setupRepo(refFormat);
    expect(revParseDisplay()).toEqual({});
  });

  it('revParseDisplay reports head commit, head tree and branch', () => {
    const dir = setupRepo(refFormat);
    writeFileSync(join(dir, 'f.txt'), 'f\n');
    git(dir, 'add', 'f.txt');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'checkout', '-q', '-b', 'feat/x');
    expect(revParseDisplay()).toEqual({
      headCommit: git(dir, 'rev-parse', 'HEAD'),
      headTree: git(dir, 'rev-parse', 'HEAD^{tree}'),
      branch: 'feat/x',
    });
  });

  it('listRefs reports committer time', () => {
    setupRepo(refFormat);
    process.env.GIT_COMMITTER_DATE = '@1700000000 +0000';
    const commit = commitTree(mkTree([]), 'old ref');
    delete process.env.GIT_COMMITTER_DATE;
    expect(updateRefCas('refs/notes/vibe-validate/validate', commit, null, 'm')).toBe(true);
    expect(listRefs('refs/notes/vibe-validate/')).toEqual([
      { ref: 'refs/notes/vibe-validate/validate', oid: commit, committerUnix: 1_700_000_000 },
    ]);
    expect(listRefs('refs/notes/nothing-here/')).toEqual([]);
  });

  it('deleteRefsTransaction fails as a whole when one old id is stale', () => {
    setupRepo(refFormat);
    const one = commitTree(mkTree([]), 'one');
    const two = commitTree(mkTree([]), 'two');
    const refA = 'refs/notes/vibe-validate/validate';
    const refB = 'refs/notes/vibe-validate/runs';
    expect(updateRefCas(refA, one, null, 'm')).toBe(true);
    expect(updateRefCas(refB, one, null, 'm')).toBe(true);

    expect(deleteRefsTransaction([{ ref: refA, oid: one }, { ref: refB, oid: two }])).toBe(false);
    expect(listRefs('refs/notes/vibe-validate/').map((entry) => entry.ref).sort((a, b) => a.localeCompare(b))).toEqual([refB, refA]);

    expect(deleteRefsTransaction([{ ref: refA, oid: one }, { ref: refB, oid: one }])).toBe(true);
    expect(listRefs('refs/notes/vibe-validate/')).toEqual([]);
  });

  it('refLockFiles names each ref lock file present with its age', () => {
    const dir = setupRepo(refFormat);
    expect(refLockFiles()).toEqual([]);
    const lockDir = join(dir, '.git', 'refs', 'vibe-validate');
    mkdirSyncReal(lockDir, { recursive: true });
    const lock = join(lockDir, 'ledger.lock');
    writeFileSync(lock, '');
    const found = refLockFiles();
    expect(found).toHaveLength(1);
    expect(found[0]?.path.endsWith(join('refs', 'vibe-validate', 'ledger.lock'))).toBe(true);
    expect(existsSync(found[0]?.path ?? '')).toBe(true);
    expect(found[0]?.ageSecs).toBeGreaterThanOrEqual(0);
  });
});

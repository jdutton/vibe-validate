/**
 * Unit tests for the ledger plumbing with `executeGitCommand` and the session's
 * `spawn` stubbed: argument shapes, environment, parsing and every failure
 * branch. Real-git behaviour on both ref backends is pinned in
 * ledger-plumbing.integration.test.ts.
 */

import type * as ChildProcessModule from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { normalizedTmpdir } from '@vibe-validate/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as gitExecutor from '../src/git-executor.js';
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
} from '../src/ledger-plumbing.js';

import { encodeTree, stubNextSpawn, type FakeObject } from './helpers/fake-cat-file.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return { ...actual, spawn: vi.fn() };
});

vi.mock('../src/git-executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof gitExecutor>();
  return { ...actual, executeGitCommand: vi.fn() };
});

const executeGitCommand = vi.mocked(gitExecutor.executeGitCommand);

const TREE = `ab${'1'.repeat(38)}`;
const OID_A = 'a'.repeat(40);
const OID_B = 'b'.repeat(40);
const OID_C = 'c'.repeat(40);
const OID_D = 'd'.repeat(40);
const SHA1_EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SHA256_EMPTY_TREE = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

/** Stub the next git spawn's result. */
function stubGit(stdout: string | Buffer, exitCode = 0): void {
  executeGitCommand.mockReturnValueOnce({
    stdout: stdout as string,
    stderr: '',
    exitCode,
    success: exitCode === 0,
  });
}

/** The arguments and options of the Nth executeGitCommand call. */
function gitCall(index = 0): { args: string[]; options: gitExecutor.GitExecutionOptions & { binary?: boolean; stdin?: unknown } } {
  const call = executeGitCommand.mock.calls[index];
  return { args: call?.[0] ?? [], options: (call?.[1] ?? {}) as never };
}

function createCommit(tree: string): FakeObject {
  return { type: 'commit', oid: OID_A, content: Buffer.from(`tree ${tree}\n\nmessage\n`) };
}

/** A ledger at tip OID_A: top tree OID_B holding `ab` (OID_C) holding the note blob OID_D. */
function createLedgerObjects(overrides: Record<string, FakeObject | undefined> = {}): Record<string, FakeObject> {
  const objects: Record<string, FakeObject | undefined> = {
    [LEDGER_REF]: createCommit(OID_B),
    [OID_B]: { type: 'tree', content: encodeTree([{ mode: '40000', name: 'ab', oid: OID_C }]) },
    [OID_C]: { type: 'tree', content: encodeTree([{ mode: '100644', name: '1'.repeat(38), oid: OID_D }]) },
    [OID_D]: { type: 'blob', content: Buffer.from('note\n') },
    ...overrides,
  };
  return Object.fromEntries(Object.entries(objects).filter((entry): entry is [string, FakeObject] => entry[1] !== undefined));
}

beforeEach(() => {
  executeGitCommand.mockReset();
  vi.mocked(spawn).mockReset();
});

describe('notePath', () => {
  it('splits the tree into a two-character directory and the rest', () => {
    expect(notePath(TREE)).toEqual({ dir: 'ab', file: '1'.repeat(38) });
    expect(notePath('f'.repeat(64))).toEqual({ dir: 'ff', file: 'f'.repeat(62) });
  });

  it.each(['../x', 'AB'.padEnd(40, '1'), '1'.repeat(39), '1'.repeat(41), ''])('rejects %j', (tree) => {
    expect(() => notePath(tree)).toThrow(/tree hash/);
  });
});

describe('readLedgerNote', () => {
  it('asks cat-file --batch for the note path in Buffer mode with LC_ALL=C', () => {
    stubGit(Buffer.from(`${LEDGER_REF}:ab/${'1'.repeat(38)} missing\n`));
    stubGit('');
    expect(readLedgerNote(TREE)).toEqual({ kind: 'missing' });
    const { args, options } = gitCall();
    expect(args).toEqual(['cat-file', '--batch']);
    expect(options.binary).toBe(true);
    expect(options.env).toEqual({ LC_ALL: 'C' });
    expect(Buffer.isBuffer(options.stdin) && options.stdin.toString()).toBe(`${LEDGER_REF}:ab/${'1'.repeat(38)}\n`);
  });

  it('returns the blob bytes', () => {
    stubGit(Buffer.from(`${OID_D} blob 3\nx\r\n\n`));
    const read = readLedgerNote(TREE);
    expect(read.kind === 'bytes' && read.bytes.toString()).toBe('x\r\n');
  });

  it('throws when git fails', () => {
    stubGit(Buffer.alloc(0), 128);
    expect(() => readLedgerNote(TREE)).toThrow(/cat-file/);
  });

  it('reads a note that another run wrote after the first request', () => {
    stubGit(Buffer.from('x missing\n'));
    stubGit('', 128);
    stubGit(OID_A);
    stubGit('100644 blob');
    stubGit(Buffer.from(`${OID_D} blob 2\nx\n\n`));
    expect(readLedgerNote(TREE)).toEqual({ kind: 'bytes', bytes: Buffer.from('x\n') });
  });

  it('throws when the note path names a tree', () => {
    stubGit(Buffer.from(`${OID_D} tree 0\n\n`));
    expect(() => readLedgerNote(TREE)).toThrow(/not a blob/);
  });

  it('throws on a truncated response', () => {
    stubGit(Buffer.from(`${OID_D} blob 9\nab`));
    expect(() => readLedgerNote(TREE)).toThrow(/incomplete/);
  });
});

describe('object writers', () => {
  it('hashObject writes the bytes as given and returns the id', () => {
    stubGit(Buffer.from(`${OID_A}\n`));
    const bytes = Buffer.from([0xff, 0x0d]);
    expect(hashObject(bytes)).toBe(OID_A);
    const { args, options } = gitCall();
    expect(args).toEqual(['hash-object', '-w', '--stdin']);
    expect(options).toMatchObject({ binary: true, env: { LC_ALL: 'C' } });
    expect(options.stdin).toBe(bytes);
  });

  it('hashObject throws on a non-zero exit', () => {
    stubGit(Buffer.alloc(0), 128);
    expect(() => hashObject(Buffer.from('x'))).toThrow(/hash-object/);
  });

  it('mkTree feeds NUL-terminated entries', () => {
    stubGit(Buffer.from(`${OID_B}\n`));
    expect(mkTree([
      { mode: '040000', type: 'tree', oid: OID_C, name: 'ab' },
      { mode: '100644', type: 'blob', oid: OID_D, name: 'x y' },
    ])).toBe(OID_B);
    const { args, options } = gitCall();
    expect(args).toEqual(['mktree', '-z']);
    expect((options.stdin as Buffer).toString()).toBe(`040000 tree ${OID_C}\tab\x00100644 blob ${OID_D}\tx y\x00`);
  });

  it.each([
    [{ mode: '100644', type: 'blob', oid: OID_D, name: 'a/b' }, /entry name/],
    [{ mode: '100644', type: 'blob', oid: OID_D, name: '' }, /entry name/],
    [{ mode: '100644', type: 'blob', oid: 'nothex', name: 'a' }, /object id/],
    [{ mode: '160000', type: 'blob', oid: OID_D, name: 'a' }, /mode/],
  ] as const)('mkTree rejects %j before spawning', (entry, message) => {
    expect(() => mkTree([entry])).toThrow(message);
    expect(executeGitCommand).not.toHaveBeenCalled();
  });

  it('commitTree commits parentless with the vibe-validate identity', () => {
    stubGit(Buffer.from(`${OID_A}\n`));
    expect(commitTree(OID_B, 'vibe-validate: r1')).toBe(OID_A);
    const { args, options } = gitCall();
    expect(args).toEqual(['commit-tree', OID_B, '-m', 'vibe-validate: r1']);
    expect(options.env).toEqual({
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'vibe-validate',
      GIT_AUTHOR_EMAIL: 'vibe-validate@localhost',
      GIT_COMMITTER_NAME: 'vibe-validate',
      GIT_COMMITTER_EMAIL: 'vibe-validate@localhost',
    });
  });
});

describe('ref updates', () => {
  it('updateRefCas passes an empty old value for create-only', () => {
    stubGit('');
    expect(updateRefCas(LEDGER_REF, OID_A, null, 'vibe-validate: r1')).toBe(true);
    const { args, options } = gitCall();
    expect(args).toEqual(['update-ref', '--no-deref', '-m', 'vibe-validate: r1', LEDGER_REF, OID_A, '']);
    expect(options).toMatchObject({ ignoreErrors: true, env: { LC_ALL: 'C' } });
  });

  it('updateRefCas reports a failed exit as false', () => {
    stubGit('', 128);
    expect(updateRefCas(LEDGER_REF, OID_A, OID_B, 'm')).toBe(false);
    expect(gitCall().args.at(-1)).toBe(OID_B);
  });

  it('updateRefCas rejects a value that is not an object id', () => {
    expect(() => updateRefCas(LEDGER_REF, 'HEAD', null, 'm')).toThrow(/object id/);
    expect(() => updateRefCas('-x', OID_A, null, 'm')).toThrow(/dash/);
  });

  it('deleteRefCas deletes at the old value', () => {
    stubGit('', 1);
    expect(deleteRefCas(LEDGER_REF, OID_A)).toBe(false);
    expect(gitCall().args).toEqual(['update-ref', '--no-deref', '-d', LEDGER_REF, OID_A]);
  });

  it('deleteRefsTransaction sends one transaction on stdin', () => {
    stubGit('');
    expect(deleteRefsTransaction([{ ref: 'refs/a', oid: OID_A }, { ref: 'refs/b', oid: OID_B }])).toBe(true);
    const { args, options } = gitCall();
    expect(args).toEqual(['update-ref', '--stdin']);
    expect(options.stdin).toBe(`option no-deref\ndelete refs/a ${OID_A}\noption no-deref\ndelete refs/b ${OID_B}\n`);
  });

  it('deleteRefsTransaction with nothing to delete spawns nothing', () => {
    expect(deleteRefsTransaction([])).toBe(true);
    expect(executeGitCommand).not.toHaveBeenCalled();
  });

  it('deleteRefsTransaction rejects a ref holding whitespace', () => {
    expect(() => deleteRefsTransaction([{ ref: 'refs/a b', oid: OID_A }])).toThrow(/whitespace/);
  });
});

describe('listings', () => {
  it('listRefs parses refs and committer time, skipping non-commits', () => {
    stubGit(`commit\0refs/notes/a\0${OID_A}\x001700000000 +0100\ntag\0refs/tags/t\0${OID_B}\0\n`);
    expect(listRefs('refs/notes/')).toEqual([{ ref: 'refs/notes/a', oid: OID_A, committerUnix: 1_700_000_000 }]);
    expect(gitCall().args).toEqual([
      'for-each-ref',
      '--format=%(objecttype)%00%(refname)%00%(objectname)%00%(committerdate:raw)',
      'refs/notes/',
    ]);
  });

  it('listRefs passes several patterns to one for-each-ref', () => {
    stubGit('');
    expect(listRefs(['refs/notes/a', 'refs/notes/b'])).toEqual([]);
    expect(executeGitCommand).toHaveBeenCalledTimes(1);
    expect(gitCall().args.slice(-2)).toEqual(['refs/notes/a', 'refs/notes/b']);
  });

  it('listRefs refuses an empty pattern list, which would list every ref', () => {
    expect(() => listRefs([])).toThrow(/at least one pattern/);
    expect(executeGitCommand).not.toHaveBeenCalled();
  });

  it('listRefs throws when for-each-ref fails', () => {
    stubGit('', 128);
    expect(() => listRefs('refs/notes/')).toThrow(/for-each-ref/);
  });

  it('lsTreeNames splits the NUL-terminated listing', () => {
    stubGit(`ab/cd\0ef/gh\0`);
    expect(lsTreeNames(LEDGER_REF)).toEqual(['ab/cd', 'ef/gh']);
    expect(gitCall().args).toEqual(['ls-tree', '-r', '--name-only', '-z', LEDGER_REF]);
  });

  it('lsTreeNames throws when the ref cannot be read', () => {
    stubGit('', 128);
    expect(() => lsTreeNames(LEDGER_REF)).toThrow(/ls-tree/);
  });

  it('diffNameOnly lists changed paths between two trees', () => {
    stubGit(`ab/cd\0`);
    expect(diffNameOnly(OID_A, OID_B)).toEqual(['ab/cd']);
    expect(gitCall().args).toEqual(['diff-tree', '-r', '--name-only', '-z', '--no-renames', OID_A, OID_B]);
  });

  it('diffNameOnly throws on failure', () => {
    stubGit('', 128);
    expect(() => diffNameOnly(OID_A, OID_B)).toThrow(/diff-tree/);
  });
});

describe('revParseDisplay', () => {
  it('asks the three questions in one spawn, --abbrev-ref last', () => {
    stubGit(`${OID_A}\n${OID_B}\nfeat/x`);
    expect(revParseDisplay()).toEqual({ headCommit: OID_A, headTree: OID_B, branch: 'feat/x' });
    expect(gitCall().args).toEqual(['rev-parse', 'HEAD', 'HEAD^{tree}', '--abbrev-ref', 'HEAD']);
  });

  it('omits the branch on a detached HEAD', () => {
    stubGit(`${OID_A}\n${OID_B}\nHEAD`);
    expect(revParseDisplay()).toEqual({ headCommit: OID_A, headTree: OID_B });
  });

  it('is empty when rev-parse fails (unborn branch)', () => {
    stubGit('', 128);
    expect(revParseDisplay()).toEqual({});
  });
});

describe('refLockFiles', () => {
  it('is empty when the common directory cannot be found', () => {
    stubGit('', 128);
    expect(refLockFiles()).toEqual([]);
  });

  it('reports the lock files that exist with their age', () => {
    const common = mkdtempSync(join(normalizedTmpdir(), 'vv-ledger-locks-'));
    try {
      writeFileSync(join(common, 'packed-refs.lock'), '');
      // Relative to where git ran, as it answers in a repository's top level
      stubGit(`${relative(process.cwd(), common)}\n`);
      const found = refLockFiles();
      expect(found).toEqual([{ path: join(common, 'packed-refs.lock'), ageSecs: expect.any(Number) }]);
      expect(gitCall().args).toEqual(['rev-parse', '--git-common-dir']);
    } finally {
      rmSync(common, { recursive: true, force: true });
    }
  });
});

describe('openLedgerSession', () => {
  it('reads the tip, its top tree, a subtree and a blob by id', async () => {
    const child = stubNextSpawn(createLedgerObjects());
    const read = await readLedgerObjects(TREE);
    expect(read).toEqual({
      tip: OID_A,
      hashLength: 40,
      top: [{ mode: '040000', type: 'tree', oid: OID_C, name: 'ab' }],
      sub: [{ mode: '100644', type: 'blob', oid: OID_D, name: '1'.repeat(38) }],
      noteBytes: Buffer.from('note\n'),
    });
    expect(child.requests).toEqual([LEDGER_REF, OID_B, OID_C, OID_D]);
  });

  it('a subtree absent from the top tree reads as empty without a request', async () => {
    const child = stubNextSpawn(createLedgerObjects());
    const session = await openLedgerSession();
    expect(await session.readSubtree('zz')).toEqual([]);
    await session.close();
    expect(child.requests).toEqual([LEDGER_REF, OID_B]);
  });

  it('with no ledger, the hash length comes from the SHA-1 empty tree probe', async () => {
    stubGit('', 128);
    stubNextSpawn({ [SHA1_EMPTY_TREE]: { type: 'tree', content: Buffer.alloc(0) } });
    expect(await readLedgerObjects(TREE)).toEqual({ tip: null, hashLength: 40, top: [], sub: [], noteBytes: null });
  });

  it('with no ledger in a SHA-256 repository, the hash length is 64', async () => {
    stubGit('', 128);
    stubNextSpawn({ [SHA256_EMPTY_TREE]: { type: 'tree', content: Buffer.alloc(0) } });
    const session = await openLedgerSession();
    expect(session.hashLength).toBe(64);
    expect(await session.readSubtree('ab')).toEqual([]);
    await session.close();
  });

  it('with no ledger and neither empty tree known, opening fails', async () => {
    stubGit('', 128);
    stubNextSpawn({});
    await expect(openLedgerSession()).rejects.toThrow(/object format/);
  });

  it.each([
    ['the top tree', OID_B],
    ['the subtree', OID_C],
    ['the note blob', OID_D],
  ])('throws LedgerObjectMissingError when %s is missing', async (_label, oid) => {
    stubNextSpawn(createLedgerObjects({ [oid]: undefined }));
    await expect(readLedgerObjects(TREE)).rejects.toBeInstanceOf(LedgerObjectMissingError);
  });

  it('closes the session when a read fails', async () => {
    const child = stubNextSpawn(createLedgerObjects({ [OID_D]: undefined }));
    await expect(readLedgerObjects(TREE)).rejects.toThrow(LedgerObjectMissingError);
    expect(child.stdin.writableEnded).toBe(true);
  });

  it.each([
    ['the ref is not a commit', { [LEDGER_REF]: { type: 'blob', oid: OID_A, content: Buffer.from('x') } }, /not a commit/],
    ['the commit names no tree', { [LEDGER_REF]: { type: 'commit', oid: OID_A, content: Buffer.from('author x\n') } }, /no tree/],
    ['the top tree is a blob', { [OID_B]: { type: 'blob', content: Buffer.from('x') } }, /expected a tree/],
    ['a top entry is a gitlink', { [OID_B]: { type: 'tree', content: encodeTree([{ mode: '160000', name: 'ab', oid: OID_C }]) } }, /unsupported mode/],
    ['the subtree is a blob entry', { [OID_B]: { type: 'tree', content: encodeTree([{ mode: '100644', name: 'ab', oid: OID_C }]) } }, /not a tree/],
    ['the note entry is a tree', { [OID_C]: { type: 'tree', content: encodeTree([{ mode: '40000', name: '1'.repeat(38), oid: OID_D }]) } }, /not a blob/],
    ['the note object is a tree', { [OID_D]: { type: 'tree', content: Buffer.alloc(0) } }, /expected a blob/],
    ['a tree is truncated', { [OID_B]: { type: 'tree', content: Buffer.from('40000 ab') } }, /malformed tree/],
  ] as const)('rejects a damaged ledger: %s', async (_label, overrides, message) => {
    stubNextSpawn(createLedgerObjects(overrides as Record<string, FakeObject>));
    await expect(readLedgerObjects(TREE)).rejects.toThrow(message);
  });
});

describe('note size cap', () => {
  it('is 8 MiB', () => {
    expect(LEDGER_NOTE_MAX_BYTES).toBe(8 * 1024 * 1024);
  });

  it('readLedgerNote sizes maxBuffer to the cap plus the header margin', () => {
    stubGit(Buffer.from(`${LEDGER_REF}:ab/${'1'.repeat(38)} missing\n`));
    stubGit('');
    readLedgerNote(TREE);
    expect(gitCall().options).toMatchObject({ maxBuffer: LEDGER_NOTE_MAX_BYTES + 256 });
    stubGit(Buffer.from(`${OID_D} blob 3\nabc\n`));
    readLedgerNote(TREE, 16);
    expect(gitCall(2).options).toMatchObject({ maxBuffer: 16 + 256 });
  });

  it('readLedgerNote reports oversize from the header of a truncated, failed read (maxBuffer overrun)', () => {
    stubGit(Buffer.from(`${OID_D} blob 5000\nabcdefgh`), 1);
    expect(readLedgerNote(TREE, 1024)).toEqual({ kind: 'oversize', size: 5000 });
  });

  it('readLedgerNote reports oversize when the whole note arrived but is over the cap', () => {
    stubGit(Buffer.from(`${OID_D} blob 5\nabcde\n`));
    expect(readLedgerNote(TREE, 4)).toEqual({ kind: 'oversize', size: 5 });
  });

  it('readLedgerNote returns a note exactly at the cap', () => {
    stubGit(Buffer.from(`${OID_D} blob 4\nabcd\n`));
    const read = readLedgerNote(TREE, 4);
    expect(read.kind === 'bytes' && read.bytes.toString()).toBe('abcd');
  });

  it('readLedgerNote throws when a read under the cap failed', () => {
    stubGit(Buffer.from(`${OID_D} blob 3\nab`), 1);
    expect(() => readLedgerNote(TREE, 1024)).toThrow(/exit code 1/);
    stubGit(Buffer.from(`${LEDGER_REF}:ab/${'1'.repeat(38)} missing\n`), 1);
    expect(() => readLedgerNote(TREE)).toThrow(/exit code 1/);
  });

  it('session readBlob defaults to the cap and reports oversize; readLedgerObjects reads any size', async () => {
    stubNextSpawn(createLedgerObjects());
    const session = await openLedgerSession();
    expect(await session.readBlob(OID_D, 2)).toEqual({ kind: 'oversize', size: 5 });
    expect(await session.readBlob(OID_D)).toEqual({ kind: 'bytes', bytes: Buffer.from('note\n') });
    await session.close();
  });
});

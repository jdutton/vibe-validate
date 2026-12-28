/**
 * Git plumbing for the verdict ledger (spec 2.3, 2.4, 2.6, 2.12).
 *
 * Verdicts live as notes under one ref, {@link LEDGER_REF}: a parentless commit
 * whose tree holds the note for tree hash T at `T[0:2]/T[2:]`. Writers build
 * new objects with `hash-object`, `mktree` and `commit-tree` and publish them
 * with a compare-and-swap `update-ref`. The reader, writer and prune built on
 * these functions live in `@vibe-validate/history`.
 *
 * Every spawn inherits the ambient git environment (inside a hook the exported
 * `GIT_DIR` names the repository, exactly as for the tree hash) and sets
 * `LC_ALL=C`. Nothing here parses stderr: every outcome comes from the exit
 * code and stdout, because the two ref backends fail with different texts.
 *
 * @packageDocumentation
 */

import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { openCatFileSession, parseBatchHeader, type CatFileSession } from './cat-file-session.js';
import { executeGitCommand, validateGitRef, type GitBinaryExecutionResult } from './git-executor.js';

/** The one ref holding every ledger note. */
export const LEDGER_REF = 'refs/vibe-validate/ledger';

/**
 * The largest note read as a whole (spec 2.3: 8 MiB). A larger note is
 * `oversize`, which the answer rule treats as unreadable as a whole. Readers
 * take it as an optional parameter so tests can lower it.
 */
export const LEDGER_NOTE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Room for the `cat-file --batch` header and trailing newline above the cap:
 * `<64 hex> blob <size>\n` plus `\n` is under 100 bytes.
 */
const BATCH_HEADER_MARGIN = 256;

/** Applied to every ledger spawn, over the inherited environment. */
const LEDGER_ENV = { LC_ALL: 'C' } as const;

/** The identity `commit-tree` runs under; CI runners usually have none (2.6 step 5). */
const IDENTITY_NAME = 'vibe-validate';
const IDENTITY_EMAIL = 'vibe-validate@localhost';
const LEDGER_IDENTITY = {
  GIT_AUTHOR_NAME: IDENTITY_NAME,
  GIT_AUTHOR_EMAIL: IDENTITY_EMAIL,
  GIT_COMMITTER_NAME: IDENTITY_NAME,
  GIT_COMMITTER_EMAIL: IDENTITY_EMAIL,
} as const;

const TREE_HASH = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** The empty tree's id in each object format; git knows it without storing it. */
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';

const TREE_MODE = '040000';
/** Raw tree modes to their ls-tree form and object type. Gitlinks have no place in a ledger. */
const RAW_MODES: Readonly<Record<string, { mode: string; type: TreeEntry['type'] }>> = {
  '40000': { mode: TREE_MODE, type: 'tree' },
  '100644': { mode: '100644', type: 'blob' },
  '100755': { mode: '100755', type: 'blob' },
  '120000': { mode: '120000', type: 'blob' },
};
const WRITABLE_MODES = new Set(Object.values(RAW_MODES).map((entry) => entry.mode));

/**
 * A blob read under a size cap: its bytes, or `oversize` with the size from the
 * `cat-file` header when it exceeds the cap (its content is never buffered).
 */
export type BlobRead = { kind: 'bytes'; bytes: Buffer } | { kind: 'oversize'; size: number };

/**
 * The result of reading one note for the answer rule (2.4): `missing` (no
 * ledger, directory or note), its bytes, or `oversize` (over
 * {@link LEDGER_NOTE_MAX_BYTES}: unreadable as a whole, 2.3).
 */
export type NoteRead = { kind: 'missing' } | BlobRead;

/** One tree entry, in `ls-tree` form (trees are `040000`). */
export interface TreeEntry {
  mode: string;
  type: 'blob' | 'tree';
  oid: string;
  name: string;
}

/** Everything the writer's step 1 reads, pinned to one tip (2.6 step 1). */
export interface LedgerTipRead {
  /** The ledger commit, or `null` when the ref does not exist yet. */
  tip: string | null;
  /** Object id length in hex: 40 for SHA-1 repositories, 64 for SHA-256. */
  hashLength: 40 | 64;
  /** The tip's top tree entries (the fanout directories). */
  top: TreeEntry[];
  /** Entries of the note's fanout directory `T[0:2]`; empty when it is absent. */
  sub: TreeEntry[];
  /** The note's bytes, or `null` when the tree has no note. */
  noteBytes: Buffer | null;
}

/**
 * An object the ledger tip names is not in the object store: a damaged
 * repository, never an empty note (2.6 step 1).
 */
export class LedgerObjectMissingError extends Error {
  constructor(public readonly oid: string, what: string) {
    super(`ledger ${what} ${oid} is missing from the object store`);
    this.name = 'LedgerObjectMissingError';
  }
}

/**
 * A `cat-file --batch` session pinned to one ledger tip, for reading several
 * notes and subtrees as of the same commit (the writer's step 1, and prune).
 */
export interface LedgerSession {
  /** The ledger commit the session is pinned to, or `null` with no ledger. */
  readonly tip: string | null;
  /** Object id length in hex for this repository. */
  readonly hashLength: 40 | 64;
  /** The tip's top tree entries; empty with no ledger. */
  readonly top: TreeEntry[];
  /**
   * Entries of one fanout directory as of the tip; empty when the top tree has
   * no such directory.
   * @throws LedgerObjectMissingError when the directory's tree is missing
   */
  readSubtree(dir: string): Promise<TreeEntry[]>;
  /**
   * One blob's bytes, exactly, or `oversize` (size from the header, content
   * discarded as it streams) when it is larger than `maxBytes`.
   * @param maxBytes - Defaults to {@link LEDGER_NOTE_MAX_BYTES}; pass
   *   `Number.POSITIVE_INFINITY` to read any size (the writer appends to a note
   *   regardless of size, 2.6)
   * @throws LedgerObjectMissingError when the blob is missing
   */
  readBlob(oid: string, maxBytes?: number): Promise<BlobRead>;
  /** End the `cat-file` process. */
  close(): Promise<void>;
}

const OLD_VALUE = 'old value';
const UPDATE_REF = 'update-ref';
/** A symbolic ref is changed itself, not the ref it names, which can be a branch */
const NO_DEREF = '--no-deref';

/** Throw unless `value` is a full object id. */
function assertObjectId(value: string, what: string): void {
  if (!OBJECT_ID.test(value)) throw new Error(`${what} is not a full object id: ${JSON.stringify(value)}`);
}

/** Validate a ref name for use as an argument or a `--stdin` line. */
function assertRef(ref: string): void {
  validateGitRef(ref);
  if (/\s/.test(ref)) throw new Error(`Invalid git ref: contains whitespace: ${JSON.stringify(ref)}`);
}

/** stdout of a binary spawn as one trimmed line (an object id). */
function stdoutLine(result: GitBinaryExecutionResult): string {
  return result.stdout.toString('utf8').trim();
}

/** Run git in byte-exact mode under the ledger environment; throw on a non-zero exit. */
function runBinary(args: string[], stdin?: Buffer, env: Record<string, string> = LEDGER_ENV): GitBinaryExecutionResult {
  const result = executeGitCommand(args, { binary: true, stdin, env, ignoreErrors: true, suppressStderr: true });
  if (!result.success) throw new Error(`git ${args[0]} failed with exit code ${result.exitCode}`);
  return result;
}

/** Run git for text output under the ledger environment; throw on a non-zero exit. */
function runText(args: string[], stdin?: string): string {
  const result = executeGitCommand(args, {
    stdin,
    env: LEDGER_ENV,
    ignoreErrors: true,
    suppressStderr: true,
    trimOutput: false,
  });
  if (!result.success) throw new Error(`git ${args[0]} failed with exit code ${result.exitCode}`);
  return result.stdout;
}

/** Run git for its exit status only, under the ledger environment. */
function runStatus(args: string[], stdin?: string): boolean {
  return executeGitCommand(args, { stdin, env: LEDGER_ENV, ignoreErrors: true, suppressStderr: true }).success;
}

/** Split NUL-terminated output, dropping the empty tail. */
function splitNul(output: string): string[] {
  return output.split('\0').filter((part) => part.length > 0);
}

/**
 * Where the note for a tree lives in the ledger: `T[0:2]` and `T[2:]` (2.3).
 *
 * @param tree - A full tree hash, 40 or 64 lowercase hex digits
 * @throws Error for anything else, before any path is built
 */
export function notePath(tree: string): { dir: string; file: string } {
  if (!TREE_HASH.test(tree)) throw new Error(`Invalid tree hash for a ledger note: ${JSON.stringify(tree)}`);
  return { dir: tree.slice(0, 2), file: tree.slice(2) };
}

/** The `cat-file` name of a tree's note at the current ledger tip. */
function noteObjectName(tree: string): string {
  const { dir, file } = notePath(tree);
  return `${LEDGER_REF}:${dir}/${file}`;
}

/** Whether there is a ledger, readable or not: the ref can name a commit that is lost. */
function ledgerExists(): boolean {
  return runStatus(['rev-parse', '--verify', LEDGER_REF]);
}

/** The ledger ref exists, and objects that it needs do not. */
function damagedLedger(): Error {
  return new Error(`${LEDGER_REF} cannot be read: objects it names are missing`);
}

/** @throws Error when the ledger exists and cannot be searched */
function isNoteListed(tree: string): boolean {
  const { dir, file } = notePath(tree);
  const list = (): ReturnType<typeof executeGitCommand> =>
    executeGitCommand(['ls-tree', '--full-tree', LEDGER_REF, `${dir}/${file}`], { env: LEDGER_ENV, ignoreErrors: true, suppressStderr: true });
  let listed = list();
  if (!listed.success) {
    if (!ledgerExists()) return false;
    // The first run to record anything may have made the ledger just now
    listed = list();
    if (!listed.success) throw damagedLedger();
  }
  return listed.stdout !== '';
}

/**
 * Read one note. No ledger, no fanout directory and no note all answer
 * `missing`.
 *
 * @param tree - The tree hash whose note to read
 * @throws Error when git fails, an object is missing or the path names something other than a blob
 */
export function readLedgerNote(tree: string, maxBytes: number = LEDGER_NOTE_MAX_BYTES): NoteRead {
  const read = requestLedgerNote(tree, maxBytes);
  // `cat-file` says "missing" of a lost object too
  if (read.kind !== 'missing' || !isNoteListed(tree)) return read;
  // Another run may have written the note just now
  const again = requestLedgerNote(tree, maxBytes);
  if (again.kind === 'missing') throw damagedLedger();
  return again;
}

/** One `cat-file --batch` request `refs/vibe-validate/ledger:<dir>/<file>` (2.4). */
function requestLedgerNote(tree: string, maxBytes: number): NoteRead {
  // maxBuffer covers a note at the cap. A larger one overruns it, and the
  // truncated stdout still begins with the header, whose size decides
  // `oversize` without parsing any error text.
  const result = executeGitCommand(['cat-file', '--batch'], {
    binary: true,
    stdin: Buffer.from(`${noteObjectName(tree)}\n`),
    env: LEDGER_ENV,
    ignoreErrors: true,
    suppressStderr: true,
    maxBuffer: maxBytes + BATCH_HEADER_MARGIN,
  });
  const newline = result.stdout.indexOf(0x0a);
  if (newline === -1) throw new Error(`git cat-file failed with exit code ${result.exitCode} and no response`);
  const header = parseBatchHeader(result.stdout.subarray(0, newline).toString('utf8'));
  if (header.kind === 'object' && header.type !== 'blob') {
    throw new Error(`ledger note for ${tree} is not a blob (${header.type})`);
  }
  if (header.kind === 'object' && header.size > maxBytes) return { kind: 'oversize', size: header.size };
  if (!result.success) throw new Error(`git cat-file failed with exit code ${result.exitCode}`);
  if (header.kind === 'missing') return { kind: 'missing' };
  const end = newline + 1 + header.size;
  if (result.stdout.length < end + 1) throw new Error('git cat-file --batch returned an incomplete response');
  return { kind: 'bytes', bytes: result.stdout.subarray(newline + 1, end) };
}

/**
 * Parse raw tree object content into entries.
 *
 * @throws Error for a malformed tree or an entry mode a ledger never holds
 */
function parseTree(content: Buffer, hashLength: 40 | 64, oid: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const idBytes = hashLength / 2;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    const nul = space === -1 ? -1 : content.indexOf(0x00, space);
    if (nul === -1 || nul + 1 + idBytes > content.length) throw new Error(`malformed tree ${oid}`);
    const rawMode = content.subarray(offset, space).toString('latin1');
    const known = RAW_MODES[rawMode];
    if (!known) throw new Error(`ledger tree ${oid} has an entry with unsupported mode ${rawMode}`);
    entries.push({
      mode: known.mode,
      type: known.type,
      oid: content.subarray(nul + 1, nul + 1 + idBytes).toString('hex'),
      name: decoder.decode(content.subarray(space + 1, nul)),
    });
    offset = nul + 1 + idBytes;
  }
  return entries;
}

/** Ask the session for an object by id and require its type; over `maxBytes` it is `oversize`. */
async function requestObject(
  session: CatFileSession,
  oid: string,
  type: 'tree' | 'blob',
  what: string,
  maxBytes: number,
): Promise<BlobRead> {
  const response = await session.request(oid, maxBytes);
  if (response.kind === 'missing') throw new LedgerObjectMissingError(oid, what);
  if (response.type !== type) throw new Error(`ledger ${what} ${oid}: expected a ${type}, found a ${response.type}`);
  if (response.kind === 'oversize') return { kind: 'oversize', size: response.size };
  return { kind: 'bytes', bytes: response.content };
}

/** A tree object's raw content; trees are read without a cap. */
async function requestTree(session: CatFileSession, oid: string, what: string): Promise<Buffer> {
  const read = await requestObject(session, oid, 'tree', what, Number.POSITIVE_INFINITY);
  // Unreachable: nothing exceeds an infinite cap.
  if (read.kind === 'oversize') throw new Error(`ledger ${what} ${oid} reported oversize without a cap`);
  return read.bytes;
}

/** The hash length of a repository with no ledger, from which empty tree it knows. */
async function probeHashLength(session: CatFileSession): Promise<40 | 64> {
  if ((await session.request(EMPTY_TREE_SHA1)).kind === 'object') return 40;
  if ((await session.request(EMPTY_TREE_SHA256)).kind === 'object') return 64;
  throw new Error('cannot determine the repository object format: neither empty tree id is known');
}

/** Resolve the ledger tip and its top tree in an open session. */
async function readTip(session: CatFileSession): Promise<{ tip: string | null; hashLength: 40 | 64; top: TreeEntry[] }> {
  let head = await session.request(LEDGER_REF);
  if (head.kind === 'missing') {
    if (!ledgerExists()) return { tip: null, hashLength: await probeHashLength(session), top: [] };
    // The first run to record anything may have made the ledger just now
    head = await session.request(LEDGER_REF);
    if (head.kind === 'missing') throw damagedLedger();
  }
  // Requested without a cap, so a commit is never `oversize`.
  if (head.kind !== 'object' || head.type !== 'commit') throw new Error(`${LEDGER_REF} is not a commit (${head.type})`);
  const tip = head.oid;
  const hashLength = tip.length === 64 ? 64 : 40;
  const treeLine = /^tree ([0-9a-f]+)\n/.exec(head.content.toString('latin1'));
  if (!treeLine?.[1]) throw new Error(`ledger commit ${tip} names no tree`);
  const topOid = treeLine[1];
  const top = parseTree(await requestTree(session, topOid, 'top tree'), hashLength, topOid);
  return { tip, hashLength, top };
}

/**
 * Open a `cat-file --batch` session pinned to the current ledger tip: one
 * request resolves `refs/vibe-validate/ledger`, then everything else is read by
 * the object ids that commit names, so a ref moved meanwhile changes nothing
 * the session returns. With no ledger, `tip` is `null`, `top` is empty and the
 * hash length comes from which empty tree id the repository knows.
 *
 * @returns The session; callers must `close()` it
 * @throws Error when the ledger's commit is missing
 * @throws LedgerObjectMissingError when the tip's top tree is missing
 */
export async function openLedgerSession(): Promise<LedgerSession> {
  const session = openCatFileSession();
  let tipRead: Awaited<ReturnType<typeof readTip>>;
  try {
    tipRead = await readTip(session);
  } catch (error) {
    await session.close();
    throw error;
  }
  const { tip, hashLength, top } = tipRead;
  return {
    tip,
    hashLength,
    top,
    async readSubtree(dir: string): Promise<TreeEntry[]> {
      const entry = top.find((candidate) => candidate.name === dir);
      if (!entry) return [];
      if (entry.type !== 'tree') throw new Error(`ledger entry ${dir} is not a tree`);
      return parseTree(await requestTree(session, entry.oid, `subtree ${dir}`), hashLength, entry.oid);
    },
    readBlob(oid: string, maxBytes: number = LEDGER_NOTE_MAX_BYTES): Promise<BlobRead> {
      return requestObject(session, oid, 'blob', 'blob', maxBytes);
    },
    async close(): Promise<void> {
      await session.close();
    },
  };
}

/**
 * The writer's step 1 (2.6): one session reads the ledger ref, then by object
 * id the tip's tree, the subtree `T[0:2]` and the note blob. The note is read
 * whatever its size, since writers append to a note regardless of size (2.6);
 * the cap applies to readers ({@link readLedgerNote}, {@link LedgerSession.readBlob}).
 *
 * @param tree - The tree hash whose note the writer will append to
 * @throws LedgerObjectMissingError when an object the tip names is missing
 */
export async function readLedgerObjects(tree: string): Promise<LedgerTipRead> {
  const { dir, file } = notePath(tree);
  const session = await openLedgerSession();
  try {
    const sub = await session.readSubtree(dir);
    const note = sub.find((entry) => entry.name === file);
    if (note && note.type !== 'blob') throw new Error(`ledger note ${dir}/${file} is not a blob`);
    const read = note ? await session.readBlob(note.oid, Number.POSITIVE_INFINITY) : null;
    // Unreachable with an infinite cap; thrown rather than read as "no note".
    if (read?.kind === 'oversize') throw new Error(`ledger note ${dir}/${file} reported oversize without a cap`);
    const noteBytes = read ? read.bytes : null;
    return { tip: session.tip, hashLength: session.hashLength, top: session.top, sub, noteBytes };
  } finally {
    await session.close();
  }
}

/**
 * Write a blob with `git hash-object -w --stdin`, byte for byte.
 *
 * @returns The blob's object id
 */
export function hashObject(bytes: Buffer): string {
  return stdoutLine(runBinary(['hash-object', '-w', '--stdin'], bytes));
}

/**
 * Write a tree with `git mktree -z` from the given entries (git sorts them).
 *
 * @returns The tree's object id
 * @throws Error for an entry name holding `/` or NUL, a bad id or a mode a
 *   ledger never holds, before spawning
 */
export function mkTree(entries: TreeEntry[]): string {
  const lines = entries.map((entry) => {
    if (entry.name.length === 0 || /[/\0]/.test(entry.name)) {
      throw new Error(`Invalid tree entry name: ${JSON.stringify(entry.name)}`);
    }
    assertObjectId(entry.oid, `tree entry ${entry.name} object id`);
    if (!WRITABLE_MODES.has(entry.mode)) throw new Error(`Invalid tree entry mode ${entry.mode} for ${entry.name}`);
    return `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`;
  });
  return stdoutLine(runBinary(['mktree', '-z'], Buffer.from(lines.join(''))));
}

/**
 * Commit a tree with no parent (2.3), as `vibe-validate <vibe-validate@localhost>`
 * for both author and committer, so it works where no git identity is set.
 *
 * @returns The commit's object id
 */
export function commitTree(tree: string, message: string): string {
  assertObjectId(tree, 'tree');
  return stdoutLine(runBinary(['commit-tree', tree, '-m', message], undefined, { ...LEDGER_ENV, ...LEDGER_IDENTITY }));
}

/**
 * Move `ref` to `next` only if it is at `old`; `old: null` means create-only
 * (an empty old value). `update-ref --no-deref -m <message> <ref> <next> <old>`.
 *
 * @returns `true` when the ref was updated, `false` on any failure (a moved
 *   tip, a held lock, an unrelated reftable update); the caller retries
 */
export function updateRefCas(ref: string, next: string, old: string | null, message: string): boolean {
  assertRef(ref);
  assertObjectId(next, 'new value');
  if (old !== null) assertObjectId(old, OLD_VALUE);
  return runStatus([UPDATE_REF, NO_DEREF, '-m', message, ref, next, old ?? '']);
}

/**
 * Delete `ref` only if it is at `old` (`update-ref --no-deref -d <ref> <old>`).
 *
 * @returns `true` when the ref was deleted
 */
export function deleteRefCas(ref: string, old: string): boolean {
  assertRef(ref);
  assertObjectId(old, OLD_VALUE);
  return runStatus([UPDATE_REF, NO_DEREF, '-d', ref, old]);
}

/**
 * List the commit refs matching a `for-each-ref` pattern with their committer
 * time. Refs that do not point at a commit are left out.
 *
 * @param pattern - A `for-each-ref` pattern, e.g. `refs/notes/vibe-validate/`,
 *   or several, all answered by the one spawn
 * @throws Error when `for-each-ref` fails
 */
export function listRefs(pattern: string | readonly string[]): Array<{ ref: string; oid: string; committerUnix: number }> {
  const patterns = typeof pattern === 'string' ? [pattern] : [...pattern];
  if (patterns.length === 0) throw new Error('listRefs needs at least one pattern');
  for (const candidate of patterns) validateGitRef(candidate);
  const output = runText([
    'for-each-ref',
    '--format=%(objecttype)%00%(refname)%00%(objectname)%00%(committerdate:raw)',
    ...patterns,
  ]);
  return output
    .split('\n')
    .map((line) => line.split('\0'))
    .filter(([type]) => type === 'commit')
    .map(([, ref = '', oid = '', time = '']) => ({ ref, oid, committerUnix: Number.parseInt(time, 10) }));
}

/**
 * Delete several refs, each at its old id, in one `update-ref --stdin`
 * transaction: all are deleted or none.
 *
 * @returns `true` when every ref was deleted (trivially for an empty list)
 */
export function deleteRefsTransaction(refs: Array<{ ref: string; oid: string }>): boolean {
  if (refs.length === 0) return true;
  const lines = refs.map(({ ref, oid }) => {
    assertRef(ref);
    assertObjectId(oid, `old value of ${ref}`);
    // For the next command only. Older git rejects --no-deref beside --stdin.
    return `option no-deref\ndelete ${ref} ${oid}\n`;
  });
  return runStatus([UPDATE_REF, '--stdin'], lines.join(''));
}

/**
 * Every path in a tree-ish, recursively (`ls-tree -r --name-only -z`).
 *
 * @throws Error when the tree-ish cannot be read (including a missing ref)
 */
export function lsTreeNames(ref: string): string[] {
  validateGitRef(ref);
  return splitNul(runText(['ls-tree', '-r', '--name-only', '-z', ref]));
}

/**
 * Paths that differ between two tree-ishes (`diff-tree -r --name-only -z`).
 *
 * @throws Error when either cannot be read
 */
export function diffNameOnly(fromTree: string, toTree: string): string[] {
  validateGitRef(fromTree);
  validateGitRef(toTree);
  return splitNul(runText(['diff-tree', '-r', '--name-only', '-z', '--no-renames', fromTree, toTree]));
}

/**
 * The record's display fields from one `rev-parse HEAD HEAD^{tree} --abbrev-ref
 * HEAD` (`--abbrev-ref` applies to the arguments after it, so it comes last).
 * Empty on an unborn branch, where `HEAD` does not resolve; `branch` is left
 * out on a detached HEAD.
 */
export function revParseDisplay(): { headCommit?: string; headTree?: string; branch?: string } {
  const result = executeGitCommand(['rev-parse', 'HEAD', 'HEAD^{tree}', '--abbrev-ref', 'HEAD'], {
    env: LEDGER_ENV,
    ignoreErrors: true,
    suppressStderr: true,
  });
  if (!result.success) return {};
  const [headCommit, headTree, branch] = result.stdout.split('\n').map((line) => line.trim());
  return {
    ...(headCommit ? { headCommit } : {}),
    ...(headTree ? { headTree } : {}),
    ...(branch && branch !== 'HEAD' ? { branch } : {}),
  };
}

/**
 * The ref lock files that can block a ledger update and exist now, with their
 * age (2.6): `<common>/refs/vibe-validate/ledger.lock`,
 * `<common>/packed-refs.lock` and `<common>/reftable/tables.list.lock`.
 *
 * @returns The lock files present; empty when the common directory cannot be
 *   found (this only feeds a warning)
 */
export function refLockFiles(): Array<{ path: string; ageSecs: number }> {
  const result = executeGitCommand(['rev-parse', '--git-common-dir'], {
    env: LEDGER_ENV,
    ignoreErrors: true,
    suppressStderr: true,
  });
  if (!result.success) return [];
  const common = resolve(result.stdout.trim());
  const candidates = [
    join(common, 'refs', 'vibe-validate', 'ledger.lock'),
    join(common, 'packed-refs.lock'),
    join(common, 'reftable', 'tables.list.lock'),
  ];
  const now = Date.now();
  return candidates.flatMap((path) => {
    const stats = statSync(path, { throwIfNoEntry: false });
    return stats ? [{ path, ageSecs: Math.max(0, Math.floor((now - stats.mtimeMs) / 1000)) }] : [];
  });
}

/**
 * Tests for deterministic git tree hash calculation
 *
 * CRITICAL: Git tree hash must be deterministic (content-based, no timestamps)
 * to ensure validation state caching works correctly across runs.
 */

import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  futimesSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  readdirSync,
  statSync,
  type BigIntStats,
  type Stats,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import * as utils from '@vibe-validate/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as gitExecutor from '../src/git-executor.js';
import type { GitExecutionOptions } from '../src/git-executor.js';
import { discoverRepository } from '../src/temp-index.js';
import {
  addTestSubmodule,
  commitTestChanges,
  configTestUser,
  initTestRepo,
  stageTestFiles,
} from '../src/test-helpers.js';
import { getGitTreeHash, getSubmodules } from '../src/tree-hash.js';

// Mock git-executor (use importOriginal for integration tests to call through)
vi.mock('../src/git-executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof gitExecutor>();
  return {
    ...actual,
    executeGitCommand: vi.fn(),
  };
});

// Mock fs operations (SECURITY: We use fs instead of shell commands)
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<{
    copyFileSync: typeof copyFileSync;
    existsSync: typeof existsSync;
    lstatSync: typeof lstatSync;
    unlinkSync: typeof unlinkSync;
    readdirSync: typeof readdirSync;
    statSync: typeof statSync;
  }>();
  return {
    ...actual,
    closeSync: vi.fn(),
    copyFileSync: vi.fn(),
    existsSync: vi.fn(),
    futimesSync: vi.fn(),
    lstatSync: vi.fn(actual.lstatSync),
    openSync: vi.fn(),
    readFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    readdirSync: vi.fn(),
    statSync: vi.fn(),
  };
});

// Mock @vibe-validate/utils
vi.mock('@vibe-validate/utils', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    isProcessRunning: vi.fn(),
  };
});

const mockCopyFileSync = copyFileSync as ReturnType<typeof vi.fn>;
const mockExistsSync = existsSync as ReturnType<typeof vi.fn>;
const mockUnlinkSync = unlinkSync as ReturnType<typeof vi.fn>;
const mockReaddirSync = readdirSync as ReturnType<typeof vi.fn>;
const mockStatSync = statSync as ReturnType<typeof vi.fn>;
const mockOpenSync = openSync as ReturnType<typeof vi.fn>;
const mockFutimesSync = futimesSync as ReturnType<typeof vi.fn>;
const mockCloseSync = closeSync as ReturnType<typeof vi.fn>;
const mockReadFileSync = readFileSync as ReturnType<typeof vi.fn>;
const mockLstatSync = lstatSync as ReturnType<typeof vi.fn>;
const mockIsProcessRunning = utils.isProcessRunning as ReturnType<typeof vi.fn>;

/**
 * The three repository questions arrive as ONE `rev-parse`, one answer per line:
 * `--is-inside-work-tree`, `--absolute-git-dir`, `--show-toplevel`. Named rather
 * than inlined so that collapsing or re-splitting them again touches one line.
 */
const DISCOVERY_STDOUT = 'true\n.git\n/repo/root';

/** `git submodule status` succeeding with an empty listing: the repository has no submodules. */
const NO_SUBMODULES = { success: true, stdout: '', stderr: '', exitCode: 0 };

/**
 * Helper to mock initial git commands (repo discovery, add)
 * Reduces duplication in test setup
 */
function mockInitialGitCommands() {
  return vi.mocked(gitExecutor.executeGitCommand)
    .mockReturnValueOnce({ success: true, stdout: DISCOVERY_STDOUT, stderr: '', exitCode: 0 })  // git rev-parse (combined discovery)
    .mockReturnValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 });  // git add
}

/**
 * Helper to mock standard git command sequence for tree hash calculation
 * Reduces duplication in test setup
 */
function mockStandardGitCommands(writeTreeOutput = 'abc123\n') {
  mockInitialGitCommands()
    .mockReturnValueOnce({ success: true, stdout: writeTreeOutput, stderr: '', exitCode: 0 })  // git write-tree
    .mockReturnValueOnce(NO_SUBMODULES);  // git submodule status (temp index, no submodules)
}

/** The real index's times, as `statSync(path, { bigint: true })` reports them. */
const INDEX_ATIME_NS = 1_699_999_990_250_000_000n;
const INDEX_MTIME_NS = 1_700_000_000_999_999_999n;
/** The same times floored to whole seconds -- what the copy must be stamped with. */
const INDEX_ATIME_SECONDS = 1_699_999_990;
const INDEX_MTIME_SECONDS = 1_700_000_000;

/** The current process's temp index path. */
const TEMP_INDEX_PATH = /vibe-validate-temp-index-\d+$/;

/** The descriptor the mocked `openSync` hands back for the temp index. */
const TEMP_INDEX_FD = 42;

/** How the temp index must be opened for stamping: writable, never through a symlink. */
const STAMP_OPEN_FLAGS = fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);

/** One entry for {@link buildIndexV2}. */
interface FakeIndexEntry {
  path: string;
  oid: string;
  assumeUnchanged?: boolean;
}

/**
 * Build a version-2 SHA-1 index file, laid out as git's index format documents.
 *
 * Hand-built rather than produced by git because these unit tests mock the
 * filesystem; the parser itself is tested against real git output in
 * `index-flags.test.ts`.
 *
 * @param entries - Entries in path order
 * @returns The index file bytes
 */
function buildIndexV2(entries: FakeIndexEntry[]): Buffer {
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  const parts = [header];
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const size = (62 + name.length + 8) & ~7;
    const bytes = Buffer.alloc(size);
    bytes.writeUInt32BE(0o100644, 24);
    Buffer.from(entry.oid, 'hex').copy(bytes, 40);
    bytes.writeUInt16BE((entry.assumeUnchanged ? 0x8000 : 0) | Math.min(name.length, 0xfff), 60);
    name.copy(bytes, 62);
    parts.push(bytes);
  }
  parts.push(Buffer.alloc(20));
  return Buffer.concat(parts);
}

const actualFsModule = await vi.importActual<{ readFileSync: typeof readFileSync; lstatSync: typeof lstatSync }>('node:fs');

/** The repository root {@link DISCOVERY_STDOUT} reports. */
const REPO_ROOT = '/repo/root';

/** A successful git result with this stdout. */
function gitOk(stdout = ''): gitExecutor.GitExecutionResult {
  return { success: true, stdout, stderr: '', exitCode: 0 };
}

/**
 * Answer git by subcommand: discovery, `write-tree`, and `ls-files` canned;
 * `git add` attempts answered in order from `addResults` (then success).
 *
 * @param options - `lsFiles` is the listing stdout; `addResults` the add outcomes
 */
function mockGitBySubcommand(options: { lsFiles?: string; addResults?: gitExecutor.GitExecutionResult[] } = {}): void {
  const addResults = [...(options.addResults ?? [])];
  vi.mocked(gitExecutor.executeGitCommand).mockImplementation((args) => {
    if (args[0] === 'rev-parse') return gitOk(DISCOVERY_STDOUT);
    if (args[0] === 'write-tree') return gitOk('abc123\n');
    if (args[0] === 'ls-files') return gitOk(options.lsFiles ?? '');
    if (args[0] === 'add') return addResults.shift() ?? gitOk();
    return gitOk();
  });
}

/** The arguments of every `git add` attempt, in order. */
function addAttempts(): string[][] {
  return vi.mocked(gitExecutor.executeGitCommand).mock.calls
    .map(call => call[0])
    .filter(args => args[0] === 'add');
}

/** The stdin of the single `update-index --index-info` call, or undefined if none ran. */
function reAddedRecords(): Buffer | undefined {
  const update = vi.mocked(gitExecutor.executeGitCommand).mock.calls.find(call => call[0].includes('update-index'));
  return update?.[1]?.stdin as Buffer | undefined;
}

/**
 * One `git ls-files -s -v -z` record, as latin1 text (how the fallback reads it).
 *
 * @param tag - The `-v` tag (`H` plain, `h` assume-unchanged, `S` skip-worktree)
 * @param path - Raw path bytes
 * @param stage - Merge stage
 */
function lsFilesRecord(tag: string, path: Buffer, stage = 0): string {
  return `${tag} 100644 ${'b'.repeat(40)} ${stage}\t${path.toString('latin1')}\0`;
}

/** The `--index-info` record the re-add must send for `path`. */
function indexInfoFor(path: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`100644 ${'b'.repeat(40)}\t`, 'latin1'), path, Buffer.from([0])]);
}

/**
 * Make `lstat` under {@link REPO_ROOT} fail with `code` for paths ending in
 * `failing`, and succeed for every other path there.
 *
 * @param failing - Path suffix whose lstat throws
 * @param code - The errno code it throws
 */
function mockWorkTreeLstat(failing: string, code: string): void {
  mockLstatSync.mockImplementation((path: unknown) => {
    const text = Buffer.isBuffer(path) ? path.toString('latin1') : String(path);
    if (!text.startsWith(`${REPO_ROOT}/`)) return actualFsModule.lstatSync(path as string);
    if (text.endsWith(failing)) throw Object.assign(new Error(`${code}: ${text}`), { code });
    return {} as Stats;
  });
}

/** A failed `git add --sparse` attempt. */
function addFailure(exitCode: number, stderr: string): gitExecutor.GitExecutionResult {
  return { success: false, stdout: '', stderr, exitCode };
}

const ADD_SPARSE = ['add', '--all', '--sparse'];
const ADD_PLAIN = ['add', '--all'];
/** Modern git's usage text for `git add`, which mentions --sparse and sparse-checkout. */
const MODERN_ADD_USAGE =
  'usage: git add [<options>] [--] <pathspec>...\n' +
  '    --sparse              allow updating entries outside of the sparse-checkout cone';

/**
 * Serve `index` as the temp copy's bytes; every other path reads for real.
 *
 * @param index - What the parser should find in the temp index
 */
function mockTempIndexBytes(index: Buffer): void {
  mockReadFileSync.mockImplementation((path: unknown, ...rest: unknown[]) => {
    if (typeof path === 'string' && TEMP_INDEX_PATH.test(path)) return index;
    return (actualFsModule.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  });
}

/**
 * Answer `statSync` the way each real call site asks it.
 *
 * The two callers ask different questions: the temp index reads the REAL index
 * with `{ bigint: true }` for its nanosecond times, while the stale-index reaper
 * stats each candidate without options and reads `mtimeMs`. A single canned
 * return value cannot model both, and handing one caller's shape to the other
 * is how a bigint-vs-number mix would hide.
 *
 * @param staleCandidateMtimeMs - `mtimeMs` for reaper candidates; omitted means
 *   such a stat fails as if the file had vanished
 */
function mockFileStats(staleCandidateMtimeMs?: number): void {
  mockStatSync.mockImplementation((_path: string, options?: { bigint?: boolean }) => {
    if (options?.bigint) {
      return { atimeNs: INDEX_ATIME_NS, mtimeNs: INDEX_MTIME_NS } as Partial<BigIntStats>;
    }
    if (staleCandidateMtimeMs === undefined) {
      throw new Error('ENOENT: no such file or directory');
    }
    return { mtimeMs: staleCandidateMtimeMs } as Partial<Stats>;
  });
}

/** The default temp index: it stats, stamps and parses normally, with no trust flags. */
function mockCleanTempIndex(): void {
  // The real index stats normally; there are no reaper candidates
  mockFileStats();
  // clearAllMocks keeps implementations, so a test's throwing stamp would leak
  mockOpenSync.mockReset().mockReturnValue(TEMP_INDEX_FD);
  mockFutimesSync.mockReset();
  mockCloseSync.mockReset();
  mockLstatSync.mockReset().mockImplementation(actualFsModule.lstatSync);
  // The temp copy is a valid index with no trust flags
  mockTempIndexBytes(buildIndexV2([]));
}

describe('getGitTreeHash', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: .git/index exists (most common case)
    mockExistsSync.mockReturnValue(true);
    // Default: no stale temp index files to clean up
    mockReaddirSync.mockReturnValue([]);
    mockCleanTempIndex();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('temp index timestamp (racy-clean detection)', () => {
    it('stamps the copy with the real index times, floored to whole seconds', async () => {
      mockStandardGitCommands();

      await getGitTreeHash();

      // Floored, never rounded: a copy even nanoseconds LATER than the real
      // index turns racy entries back into trusted ones.
      expect(mockFutimesSync).toHaveBeenCalledTimes(1);
      expect(mockFutimesSync).toHaveBeenCalledWith(
        TEMP_INDEX_FD,
        INDEX_ATIME_SECONDS,
        INDEX_MTIME_SECONDS,
      );
      expect(mockCloseSync).toHaveBeenCalledWith(TEMP_INDEX_FD);
    });

    it('stamps through a descriptor opened without following symlinks', async () => {
      mockStandardGitCommands();

      await getGitTreeHash();

      // A path-based stamp after the copy would retime whatever a symlink
      // swapped in between points at. The descriptor pins the file that was
      // opened, and O_NOFOLLOW refuses to open a link at all.
      expect(mockOpenSync).toHaveBeenCalledTimes(1);
      expect(mockOpenSync).toHaveBeenCalledWith(expect.stringMatching(TEMP_INDEX_PATH), STAMP_OPEN_FLAGS);
    });

    it('reads the real index times before copying and stamps after', async () => {
      mockStandardGitCommands();

      await getGitTreeHash();

      // After the copy, the real index's own stat would still be right, but a
      // stamp written BEFORE the copy is overwritten by it.
      const statOrder = mockStatSync.mock.invocationCallOrder[0] ?? Infinity;
      const copyOrder = mockCopyFileSync.mock.invocationCallOrder[0] ?? -Infinity;
      const stampOrder = mockFutimesSync.mock.invocationCallOrder[0] ?? -Infinity;
      expect(mockStatSync).toHaveBeenCalledWith('.git/index', { bigint: true });
      expect(statOrder).toBeLessThan(copyOrder);
      expect(copyOrder).toBeLessThan(stampOrder);
    });

    it('makes every entry racy when the real index times cannot be read', async () => {
      mockStandardGitCommands();
      mockStatSync.mockImplementation(() => {
        throw new Error('EIO: i/o error');
      });

      // A missing optimisation must not become a missing answer...
      await expect(getGitTreeHash()).resolves.toMatchObject({ hash: 'abc123' });

      // ...nor a stale one: one second past the epoch is older than every file,
      // so git re-hashes them all. Not 0, which git reads as "unknown" and then
      // trusts every cached stat.
      expect(mockFutimesSync).toHaveBeenCalledWith(TEMP_INDEX_FD, 1, 1);
    });

    it('fails rather than staging into a copy left with a fresh mtime', async () => {
      mockInitialGitCommands();
      mockFutimesSync.mockImplementation(() => {
        throw new Error('EPERM: operation not permitted');
      });

      await expect(getGitTreeHash()).rejects.toThrow(/EPERM/);

      // Nothing was staged against the unstamped copy; the descriptor was
      // closed and the copy still removed.
      expect(vi.mocked(gitExecutor.executeGitCommand)).toHaveBeenCalledTimes(1);
      expect(mockCloseSync).toHaveBeenCalledWith(TEMP_INDEX_FD);
      expect(mockUnlinkSync).toHaveBeenCalledWith(expect.stringMatching(TEMP_INDEX_PATH));
    });

    it('fails when the copy turns out to be a symlink at stamping time', async () => {
      mockInitialGitCommands();
      mockOpenSync.mockImplementation(() => {
        throw Object.assign(new Error('ELOOP: too many symbolic links encountered'), { code: 'ELOOP' });
      });

      await expect(getGitTreeHash()).rejects.toThrow(/ELOOP/);
      expect(mockFutimesSync).not.toHaveBeenCalled();
    });
  });

  describe('trust flags in the temp index', () => {
    const FLAGGED_OID = 'a'.repeat(40);

    it('spawns nothing extra when no entry carries a trust flag', async () => {
      mockStandardGitCommands();
      mockTempIndexBytes(buildIndexV2([{ path: 'plain.md', oid: FLAGGED_OID }]));

      await getGitTreeHash();

      // Every argument, not just the first: a `-c` override would hide the subcommand.
      const commands = vi.mocked(gitExecutor.executeGitCommand).mock.calls.flatMap(call => call[0]);
      expect(commands).not.toContain('update-index');
      expect(commands).not.toContain('ls-files');
    });

    it('re-adds flagged entries in ONE update-index spawn, before staging', async () => {
      mockTempIndexBytes(buildIndexV2([
        { path: 'flagged.md', oid: FLAGGED_OID, assumeUnchanged: true },
        { path: 'plain.md', oid: FLAGGED_OID },
      ]));
      vi.mocked(gitExecutor.executeGitCommand).mockImplementation((args) => {
        if (args[0] === 'rev-parse') return { success: true, stdout: DISCOVERY_STDOUT, stderr: '', exitCode: 0 };
        if (args[0] === 'write-tree') return { success: true, stdout: 'abc123\n', stderr: '', exitCode: 0 };
        return { success: true, stdout: '', stderr: '', exitCode: 0 };
      });

      await getGitTreeHash();

      const calls = vi.mocked(gitExecutor.executeGitCommand).mock.calls;
      const updates = calls.filter(call => call[0].includes('update-index'));
      expect(updates).toHaveLength(1);
      // Under core.ignoreStat git would set assume-unchanged on the re-added
      // entry itself, so the override is load-bearing.
      expect(updates[0]?.[0]).toEqual(['-c', 'core.ignoreStat=false', 'update-index', '-z', '--index-info']);
      // Only the flagged entry, re-added with its mode and object ID: a fresh
      // entry carries no flags and zeroed stat data, so `git add` re-reads it.
      expect(String(updates[0]?.[1]?.stdin)).toBe(`100644 ${FLAGGED_OID}\tflagged.md\0`);
      expect(updates[0]?.[1]?.env).toEqual(
        expect.objectContaining({ GIT_INDEX_FILE: expect.stringMatching(TEMP_INDEX_PATH) }),
      );

      const updateOrder = calls.findIndex(call => call[0].includes('update-index'));
      const addOrder = calls.findIndex(call => call[0][0] === 'add');
      expect(updateOrder).toBeLessThan(addOrder);
      // The re-add rewrote the copy, so the stamp must come after it.
      const stampOrder = mockFutimesSync.mock.invocationCallOrder[0] ?? -Infinity;
      const updateCallOrder = vi.mocked(gitExecutor.executeGitCommand).mock.invocationCallOrder[updateOrder] ?? Infinity;
      expect(updateCallOrder).toBeLessThan(stampOrder);
    });

    it('asks git for the flags when the index cannot be parsed, keeping raw path bytes', async () => {
      mockTempIndexBytes(Buffer.from('not an index the parser can walk'));
      const assumed = Buffer.from('assumed.md');
      const nonUtf8 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x6d, 0x64]); // "caf\xe9.md", latin1
      mockGitBySubcommand({
        lsFiles: [
          lsFilesRecord('H', Buffer.from('plain.md')),
          lsFilesRecord('h', assumed),
          lsFilesRecord('h', Buffer.from('conflicted.md'), 2),
          lsFilesRecord('h', nonUtf8),
        ].join(''),
      });

      await getGitTreeHash();

      const listing = vi.mocked(gitExecutor.executeGitCommand).mock.calls.find(call => call[0][0] === 'ls-files');
      expect(listing?.[0]).toEqual(['ls-files', '-s', '-v', '-z']);
      // latin1 maps each byte to one character and back; utf8 would replace 0xe9.
      expect(listing?.[1]).toEqual(expect.objectContaining({ encoding: 'latin1' }));
      // Only flagged stage-0 entries, with the non-UTF-8 name byte for byte.
      expect(reAddedRecords()).toEqual(Buffer.concat([indexInfoFor(assumed), indexInfoFor(nonUtf8)]));
    });

    it.each([
      ['ENOENT', false],
      ['ENOTDIR', false],
      ['EACCES', true],
      ['ELOOP', true],
    ])('a skip-worktree path whose lstat fails with %s counts as present: %s', async (code, present) => {
      mockTempIndexBytes(Buffer.from('not an index the parser can walk'));
      const onDisk = Buffer.from('on-disk.md');
      mockGitBySubcommand({
        lsFiles: lsFilesRecord('S', onDisk) + lsFilesRecord('S', Buffer.from('probed.md')),
      });
      mockWorkTreeLstat('probed.md', code);

      await getGitTreeHash();

      // Absent keeps the flag (a sparse checkout's off-disk entry stays an
      // entry). Any other error clears it, so git reads the path and fails
      // loudly rather than the hash keeping a stale committed ID.
      const expected = present ? [onDisk, Buffer.from('probed.md')] : [onDisk];
      expect(reAddedRecords()).toEqual(Buffer.concat(expected.map(indexInfoFor)));
    });

    it('spawns no update-index when every flagged entry is a skip-worktree file absent from disk', async () => {
      mockTempIndexBytes(Buffer.from('not an index the parser can walk'));
      mockGitBySubcommand({ lsFiles: lsFilesRecord('S', Buffer.from('out-of-cone.md')) });
      mockWorkTreeLstat('out-of-cone.md', 'ENOENT');

      await getGitTreeHash();

      expect(reAddedRecords()).toBeUndefined();
    });
  });

  describe('staging retry without --sparse', () => {
    it('stages once when git accepts --sparse', async () => {
      mockGitBySubcommand();

      await getGitTreeHash();

      expect(addAttempts()).toEqual([ADD_SPARSE]);
    });

    it.each([
      ['English, exit 129', addFailure(129, "error: unknown option `sparse'")],
      ['German, exit 129', addFailure(129, "Fehler: Unbekannte Option: `sparse'")],
      ['English, status changed by a wrapper', addFailure(1, "error: unknown option `sparse'")],
    ])('retries plain --all when git rejects the option itself (%s)', async (_label, rejection) => {
      mockGitBySubcommand({ addResults: [rejection] });

      await expect(getGitTreeHash()).resolves.toMatchObject({ hash: 'abc123' });

      expect(addAttempts()).toEqual([ADD_SPARSE, ADD_PLAIN]);
    });

    it.each([
      ['a usage error about something else', addFailure(129, MODERN_ADD_USAGE)],
      ['another unknown option', addFailure(129, "error: unknown option `bogus'")],
      ['an ordinary failure', addFailure(128, 'fatal: unable to index file sparse.md')],
    ])('fails without retrying on %s', async (_label, failure) => {
      mockGitBySubcommand({ addResults: [failure] });

      // A plain add here could succeed while keeping committed IDs for files
      // outside the cone; no answer is safe, a stale one is not.
      await expect(getGitTreeHash()).rejects.toThrow(/git add failed/);

      expect(addAttempts()).toEqual([ADD_SPARSE]);
    });

    it('fails when the plain retry fails too', async () => {
      mockGitBySubcommand({
        addResults: [addFailure(129, "error: unknown option `sparse'"), addFailure(128, 'fatal: unable to index file x')],
      });

      await expect(getGitTreeHash()).rejects.toThrow(/unable to index file x/);
      expect(addAttempts()).toEqual([ADD_SPARSE, ADD_PLAIN]);
    });
  });

  it('should calculate tree hash using git write-tree', async () => {
    // Mock git commands
    vi.mocked(gitExecutor.executeGitCommand)
      .mockReturnValueOnce({
        success: true,
        stdout: DISCOVERY_STDOUT,
        stderr: '',
        exitCode: 0,
      })  // git rev-parse (combined: is-inside-work-tree, absolute-git-dir, show-toplevel)
      .mockReturnValueOnce({
        success: true,
        stdout: '',
        stderr: '',
        exitCode: 0,
      })  // git add --all (with temp index)
      .mockReturnValueOnce({
        success: true,
        stdout: 'abc123def456\n',
        stderr: '',
        exitCode: 0,
      })  // git write-tree (with temp index)
      .mockReturnValueOnce(NO_SUBMODULES);  // git submodule status (with temp index)

    const result = await getGitTreeHash();

    expect(result.hash).toBe('abc123def456');
    expect(result.submoduleHashes).toBeUndefined();
    expect(result.submodules).toEqual({});
    expect(result.topLevel).toBe('/repo/root');

    // 4 times: rev-parse (combined discovery), add, write-tree, submodule status.
    // There is no `.gitmodules` fast path: a gitlink can be staged without one,
    // so the listing always runs, on the temporary index (spec 2.2, 3.4).
    //
    // ⭐ This count is the POINT of the assertion, not incidental bookkeeping.
    // Every git call in this package is `spawnSync`, so they are strictly serial
    // and process creation — far dearer on Windows than on Unix — is a fixed
    // per-spawn tax. It was 7 while three of those spawns asked `rev-parse` three
    // separate questions it answers in one invocation. If this number rises,
    // something re-split them or added a spawn, and the pinned Nth-call
    // assertions below say which.
    expect(gitExecutor.executeGitCommand).toHaveBeenCalledTimes(4);

    // Verify fs.copyFileSync was called (SECURITY: replaces cp shell command)
    expect(mockCopyFileSync).toHaveBeenCalledTimes(1);
    expect(mockCopyFileSync).toHaveBeenCalledWith(
      expect.stringContaining('index'),
      expect.stringContaining('vibe-validate-temp-index')
    );

    // Verify correct git commands were called
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      1,
      ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir', '--show-toplevel'],
      expect.any(Object)
    );
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      2,
      ['add', '--all', '--sparse'],
      expect.objectContaining({
        env: expect.objectContaining({
          GIT_INDEX_FILE: expect.stringContaining('vibe-validate-temp-index')
        }),
        cwd: expect.any(String)
      })
    );
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      3,
      ['write-tree'],
      expect.objectContaining({
        env: expect.objectContaining({
          GIT_INDEX_FILE: expect.stringContaining('vibe-validate-temp-index')
        }),
        cwd: expect.any(String)
      })
    );
    // The listing reads the TEMPORARY index: an embedded repository staged by
    // `git add --all` exists only there, and the real index reads clean.
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      4,
      ['submodule', 'status'],
      expect.objectContaining({
        env: expect.objectContaining({
          GIT_INDEX_FILE: expect.stringContaining('vibe-validate-temp-index')
        }),
        cwd: '/repo/root'
      })
    );

    // Verify fs.unlinkSync was called (SECURITY: replaces rm shell command)
    expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockUnlinkSync).toHaveBeenCalledWith(
      expect.stringContaining('vibe-validate-temp-index')
    );
  });

  it('re-asks one question at a time when the combined rev-parse output is ambiguous', async () => {
    // A repository whose own path contains a newline makes the combined output
    // unsplittable: three answers arrive as more than three lines and nothing
    // marks which break was git's. Splitting blind would truncate `gitDir` and
    // the temp index would be created outside the repository — so the collapsed
    // fast path must DECLINE here and fall back to one spawn per question, which
    // is unambiguous because each answer is the whole of its own stdout.
    vi.mocked(gitExecutor.executeGitCommand)
      .mockReturnValueOnce({ success: true, stdout: 'true\n/od\nd/.git\n/od\nd', stderr: '', exitCode: 0 })  // 5 lines, not 3
      .mockReturnValueOnce({ success: true, stdout: '/od\nd/.git', stderr: '', exitCode: 0 })  // rev-parse --absolute-git-dir
      .mockReturnValueOnce({ success: true, stdout: '/od\nd', stderr: '', exitCode: 0 })  // rev-parse --show-toplevel
      .mockReturnValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 })  // git add
      .mockReturnValueOnce({ success: true, stdout: 'oddHash\n', stderr: '', exitCode: 0 })  // git write-tree
      .mockReturnValueOnce(NO_SUBMODULES);  // git submodule status (temp index)

    const result = await getGitTreeHash();

    expect(result.hash).toBe('oddHash');
    expect(result.topLevel).toBe('/od\nd');
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      2,
      ['rev-parse', '--absolute-git-dir'],
      expect.any(Object)
    );
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      3,
      ['rev-parse', '--show-toplevel'],
      expect.any(Object)
    );
    // The temp index is named from the RECOVERED git dir, which is the whole
    // point of declining: the truncated `/od` would have put it elsewhere.
    expect(mockCopyFileSync).toHaveBeenCalledWith(
      expect.stringContaining('/od\nd/.git'),
      expect.stringContaining('/od\nd/.git/vibe-validate-temp-index')
    );
  });

  it('finds the git directory with git older than 2.13, which prints an option it does not know', async () => {
    vi.mocked(gitExecutor.executeGitCommand)
      .mockReturnValueOnce({ success: true, stdout: 'true\n--absolute-git-dir\n/repo/root', stderr: '', exitCode: 0 })
      .mockReturnValueOnce({ success: true, stdout: '.git', stderr: '', exitCode: 0 });  // git rev-parse --git-dir

    expect(discoverRepository({ timeout: 1000, cwd: '/repo/root', scrubGitEnv: false })).toEqual({
      gitDir: resolve('/repo/root', '.git'),
      repoRoot: '/repo/root',
    });
  });

  it('should return same hash for identical content', async () => {
    // Simulate running twice with same content
    vi.mocked(gitExecutor.executeGitCommand)
      .mockReturnValueOnce({ success: true, stdout: DISCOVERY_STDOUT, stderr: '', exitCode: 0 })  // git rev-parse (combined discovery, 1st run)
      .mockReturnValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 })  // git add (1st run)
      .mockReturnValueOnce({ success: true, stdout: 'sameHash123\n', stderr: '', exitCode: 0 })  // git write-tree (1st run)
      .mockReturnValueOnce(NO_SUBMODULES)  // git submodule status (1st run, temp index)
      .mockReturnValueOnce({ success: true, stdout: DISCOVERY_STDOUT, stderr: '', exitCode: 0 })  // git rev-parse (combined discovery, 2nd run)
      .mockReturnValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 })  // git add (2nd run)
      .mockReturnValueOnce({ success: true, stdout: 'sameHash123\n', stderr: '', exitCode: 0 })  // git write-tree (2nd run)
      .mockReturnValueOnce(NO_SUBMODULES);  // git submodule status (2nd run, temp index)

    const result1 = await getGitTreeHash();
    const result2 = await getGitTreeHash();

    expect(result1.hash).toBe('sameHash123');
    expect(result2.hash).toBe('sameHash123');
    expect(result1.hash).toBe(result2.hash);

    // Verify fs operations were called twice (once per run)
    expect(mockCopyFileSync).toHaveBeenCalledTimes(2);
    expect(mockUnlinkSync).toHaveBeenCalledTimes(2);
  });

  it('should use temporary index file to avoid corrupting real index', async () => {
    vi.mocked(gitExecutor.executeGitCommand).mockImplementation((args) => {
      if (args[0] === 'write-tree') {
        return { success: true, stdout: 'abc123\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
        return { success: true, stdout: '.git', stderr: '', exitCode: 0 };
      }
      return { success: true, stdout: '', stderr: '', exitCode: 0 };
    });

    await getGitTreeHash();

    // Verify temp index is created (SECURITY: fs.copyFileSync instead of cp)
    expect(mockCopyFileSync).toHaveBeenCalledTimes(1);
    expect(mockCopyFileSync).toHaveBeenCalledWith(
      expect.stringContaining('index'),
      expect.stringContaining('vibe-validate-temp-index')
    );

    // Verify GIT_INDEX_FILE is used for git operations
    const writeTreeCall = vi.mocked(gitExecutor.executeGitCommand).mock.calls.find(
      ([args]) => args[0] === 'write-tree'
    );
    expect(writeTreeCall?.[1]).toHaveProperty('env');
    expect((writeTreeCall?.[1] as GitExecutionOptions).env).toHaveProperty('GIT_INDEX_FILE');

    // Verify temp index is cleaned up (SECURITY: fs.unlinkSync instead of rm)
    expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockUnlinkSync).toHaveBeenCalledWith(
      expect.stringContaining('vibe-validate-temp-index')
    );
  });

  it('should trim whitespace from hash', async () => {
    mockStandardGitCommands('  abc123  \n\n');

    const result = await getGitTreeHash();

    expect(result.hash).toBe('abc123');
  });

  it('should handle git errors gracefully', async () => {
    vi.mocked(gitExecutor.executeGitCommand).mockImplementation(() => {
      throw new Error('git command failed');
    });

    await expect(getGitTreeHash()).rejects.toThrow('Failed to calculate git tree hash');
  });

  it('should handle empty repository', async () => {
    mockStandardGitCommands('4b825dc642cb6eb9a060e54bf8d69288fbee4904\n');

    const result = await getGitTreeHash();

    expect(result.hash).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  it('should not include timestamps in hash', async () => {
    // This is a critical test - hash should be content-based only
    // We verify this by checking that git write-tree is used (not git stash create)
    vi.mocked(gitExecutor.executeGitCommand).mockReturnValue({ success: true, stdout: 'abc123\n', stderr: '', exitCode: 0 });
    vi.mocked(gitExecutor.executeGitCommand).mockReturnValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 });  // git rev-parse --is-inside-work-tree
    vi.mocked(gitExecutor.executeGitCommand).mockReturnValueOnce({ success: true, stdout: '.git', stderr: '', exitCode: 0 });  // git rev-parse --absolute-git-dir
    vi.mocked(gitExecutor.executeGitCommand).mockReturnValueOnce({ success: true, stdout: '/repo/root', stderr: '', exitCode: 0 });  // git rev-parse --show-toplevel

    await getGitTreeHash();

    // Ensure we never call git stash create (which includes timestamps)
    const stashCall = vi.mocked(gitExecutor.executeGitCommand).mock.calls.find(
      ([args]) => Array.isArray(args) && args.join(' ').includes('stash create')
    );
    expect(stashCall).toBeUndefined();

    // Ensure we DO call git write-tree (content-based, deterministic)
    const writeTreeCall = vi.mocked(gitExecutor.executeGitCommand).mock.calls.find(
      ([args]) => args[0] === 'write-tree'
    );
    expect(writeTreeCall).toBeDefined();
  });

  it('should clean up temp index even if write-tree fails', async () => {
    mockInitialGitCommands()
      .mockImplementationOnce(() => {  // git write-tree throws
        throw new Error('write-tree failed');
      });

    await expect(getGitTreeHash()).rejects.toThrow();

    // Verify cleanup happened despite error (SECURITY: fs.unlinkSync in finally block)
    expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
    expect(mockUnlinkSync).toHaveBeenCalledWith(
      expect.stringContaining('vibe-validate-temp-index')
    );
  });

  describe('PID-based temp index naming', () => {
    it('should use PID suffix in temp index filename', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([]);

      await getGitTreeHash();

      // Verify temp index filename includes PID
      expect(mockCopyFileSync).toHaveBeenCalledWith(
        expect.stringContaining('index'),
        expect.stringMatching(/vibe-validate-temp-index-\d+$/)
      );
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringMatching(/vibe-validate-temp-index-\d+$/)
      );
    });

    it('should create unique temp index files for different processes', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([]);

      const originalPid = process.pid;
      try {
        // Simulate different PIDs
        Object.defineProperty(process, 'pid', { value: 12345, writable: true });
        await getGitTreeHash();
        const firstCall = mockCopyFileSync.mock.calls[0];

        vi.clearAllMocks();
        mockStandardGitCommands();
        mockReaddirSync.mockReturnValue([]);

        Object.defineProperty(process, 'pid', { value: 67890, writable: true });
        await getGitTreeHash();
        const secondCall = mockCopyFileSync.mock.calls[0];

        // Different PIDs should create different temp index files
        expect(firstCall[1]).toContain('vibe-validate-temp-index-12345');
        expect(secondCall[1]).toContain('vibe-validate-temp-index-67890');
        expect(firstCall[1]).not.toBe(secondCall[1]);
      } finally {
        Object.defineProperty(process, 'pid', { value: originalPid, writable: true });
      }
    });
  });

  describe('cleanupStaleIndexes', () => {
    const fiveMinutesAgo = Date.now() - (5 * 60 * 1000 + 1000); // 5 minutes + 1 second ago
    const fourMinutesAgo = Date.now() - (4 * 60 * 1000); // 4 minutes ago

    beforeEach(() => {
      // Default: cleanup doesn't find any files
      mockReaddirSync.mockReturnValue([]);
      // Suppress console.warn in tests (we verify it was called, don't want noise)
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('should skip recent temp index files (< 5 minutes old)', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([
        'vibe-validate-temp-index-12345',
        'other-file.txt'
      ]);
      mockFileStats(fourMinutesAgo);
      mockIsProcessRunning.mockReturnValue(false);

      await getGitTreeHash();

      // Should not clean up files younger than 5 minutes
      expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
      expect(mockUnlinkSync).not.toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-12345')
      );
    });

    it('should skip temp index files from running processes', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index-12345']);
      mockFileStats(fiveMinutesAgo);
      mockIsProcessRunning.mockReturnValue(true); // Process still running

      await getGitTreeHash();

      // Should not clean up files from running processes
      expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
      expect(mockUnlinkSync).not.toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-12345')
      );
    });

    it('should remove old temp index files from dead processes', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([
        'vibe-validate-temp-index-12345',
        'other-file.txt'
      ]);
      mockFileStats(fiveMinutesAgo);
      mockIsProcessRunning.mockReturnValue(false); // Process not running

      await getGitTreeHash();

      // Should clean up stale file AND current process temp index
      expect(mockUnlinkSync).toHaveBeenCalledTimes(2);
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-12345')
      );
    });

    it('should warn when cleaning up stale files', async () => {
      const warnSpy = vi.spyOn(console, 'warn');
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index-99999']);
      mockFileStats(fiveMinutesAgo);
      mockIsProcessRunning.mockReturnValue(false);

      await getGitTreeHash();

      // Should warn about cleanup (bug detection canary)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Cleaned up stale temp index from PID 99999')
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('s old')
      );
    });

    it('should handle legacy temp index (no PID suffix)', async () => {
      const warnSpy = vi.spyOn(console, 'warn');
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index']);
      mockFileStats(fiveMinutesAgo);

      await getGitTreeHash();

      // Should clean up legacy temp index
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('.git/vibe-validate-temp-index')
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Cleaned up legacy temp index')
      );
    });

    it('should skip recent legacy temp index', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index']);
      mockFileStats(fourMinutesAgo);

      await getGitTreeHash();

      // Should not clean up recent legacy file
      // Only current process temp index cleanup (1 call)
      expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
      // Verify it's NOT the legacy file (no PID suffix) - should be current process file (has PID)
      const unlinkedPath = mockUnlinkSync.mock.calls[0][0];
      expect(unlinkedPath).toMatch(/vibe-validate-temp-index-\d+$/);
      expect(unlinkedPath).not.toMatch(/vibe-validate-temp-index$/);
    });

    it('should fail gracefully if cleanup fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn');
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index-12345']);
      mockFileStats(fiveMinutesAgo);
      mockIsProcessRunning.mockReturnValue(false);

      // Mock unlinkSync to fail for stale file but succeed for current process
      mockUnlinkSync.mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied');
      }).mockImplementationOnce(() => {
        // Current process cleanup succeeds
      });

      // Should not throw - cleanup failures are warnings only
      await expect(getGitTreeHash()).resolves.toBeDefined();

      // Should warn about cleanup failure
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to clean up stale temp index')
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('EACCES: permission denied')
      );
    });

    it('should handle errors reading file stats gracefully', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue(['vibe-validate-temp-index-12345']);
      mockStatSync.mockImplementation(() => {
        throw new Error('File vanished');
      });

      // Should not throw - stat errors are ignored (file may have been deleted)
      await expect(getGitTreeHash()).resolves.toBeDefined();
    });

    it('should handle expected errors reading directory gracefully (ENOENT)', async () => {
      mockStandardGitCommands();
      const enoentError = new Error('ENOENT: directory not found') as NodeJS.ErrnoException;
      enoentError.code = 'ENOENT';
      mockReaddirSync.mockImplementation(() => {
        throw enoentError;
      });

      // Should not throw - ENOENT is expected (fail-safe)
      await expect(getGitTreeHash()).resolves.toBeDefined();
    });

    it('should handle expected errors reading directory gracefully (ENOTDIR)', async () => {
      mockStandardGitCommands();
      const enotdirError = new Error('ENOTDIR: not a directory') as NodeJS.ErrnoException;
      enotdirError.code = 'ENOTDIR';
      mockReaddirSync.mockImplementation(() => {
        throw enotdirError;
      });

      // Should not throw - ENOTDIR is expected (fail-safe)
      await expect(getGitTreeHash()).resolves.toBeDefined();
    });

    it('should warn on unexpected errors reading directory (EPERM)', async () => {
      const warnSpy = vi.spyOn(console, 'warn');
      mockStandardGitCommands();
      const epermError = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
      epermError.code = 'EPERM';
      mockReaddirSync.mockImplementation(() => {
        throw epermError;
      });

      // Should not throw - unexpected errors are warnings (fail-safe)
      await expect(getGitTreeHash()).resolves.toBeDefined();

      // Should warn about unexpected error (debugging aid)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unexpected error during temp index cleanup')
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('EPERM: operation not permitted')
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('This may indicate a bug')
      );
    });

    it('should clean up multiple stale files', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([
        'vibe-validate-temp-index-11111',
        'vibe-validate-temp-index-22222',
        'vibe-validate-temp-index-33333',
        'other-file.txt'
      ]);
      mockFileStats(fiveMinutesAgo);
      mockIsProcessRunning.mockReturnValue(false);

      await getGitTreeHash();

      // Should clean up all 3 stale files + current process temp index
      expect(mockUnlinkSync).toHaveBeenCalledTimes(4);
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-11111')
      );
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-22222')
      );
      expect(mockUnlinkSync).toHaveBeenCalledWith(
        expect.stringContaining('vibe-validate-temp-index-33333')
      );
    });

    it('should ignore non-temp-index files', async () => {
      mockStandardGitCommands();
      mockReaddirSync.mockReturnValue([
        'index',
        'HEAD',
        'config',
        'vibe-validate-something-else',
        'temp-index-12345'
      ]);

      await getGitTreeHash();

      // Should only clean up current process temp index (not other files)
      expect(mockUnlinkSync).toHaveBeenCalledTimes(1);
      // The reaper stats no candidate; the only stat is the real index's own,
      // read for the temp copy's timestamp.
      expect(mockStatSync.mock.calls.map(call => call[0])).toEqual(['.git/index']);
    });
  });
});

/**
 * Integration tests for composite hash with submodules
 *
 * These tests use real git commands (not mocked) to verify submodule detection and hashing.
 *
 * NOTE: These tests are placed after unit tests and use vi.doMock/doUnmock to
 * temporarily restore real implementations.
 */
/**
 * Helper: Create a submodule repository outside the main test directory
 * @returns The submodule directory path
 */
function setupExternalSubmodule(testDir: string, submoduleName: string, content = 'sub'): string {
  const subDir = join(dirname(testDir), submoduleName);
  try {
    rmSync(subDir, { recursive: true, force: true });
  } catch {
    // Ignore if directory doesn't exist
  }
  mkdirSyncReal(subDir, { recursive: true });
  initTestRepo(subDir);
  configTestUser(subDir);
  writeFileSync(join(subDir, 'sub.txt'), content);
  stageTestFiles(subDir);
  commitTestChanges(subDir, 'init');
  return subDir;
}

/**
 * Helper: Create main repo with a submodule
 * @returns The submodule directory path (for cleanup)
 */
function setupMainRepoWithSubmodule(testDir: string, submoduleName: string, submoduleContent = 'sub'): string {
  // Create main repo
  writeFileSync('main.txt', 'main');
  stageTestFiles(process.cwd());
  commitTestChanges(process.cwd(), 'init');

  // Create external submodule and add to main repo
  const subDir = setupExternalSubmodule(testDir, submoduleName, submoduleContent);
  addTestSubmodule(process.cwd(), subDir, 'libs/auth');
  stageTestFiles(process.cwd());
  commitTestChanges(process.cwd(), 'add submodule');

  return subDir;
}

describe('getGitTreeHash with submodules (integration)', () => {
  const testDir = join(process.cwd(), 'test-fixtures', 'composite-hash-test');
  let originalCwd: string;

  beforeEach(async () => {
    // Save original cwd BEFORE any operations
    originalCwd = process.cwd();

    // For integration tests, restore real git execution and fs operations
    const actualExecutor = await vi.importActual('../src/git-executor.js');
    const actualFs = await vi.importActual('node:fs');

    vi.mocked(gitExecutor.executeGitCommand).mockImplementation(actualExecutor.executeGitCommand);
    mockReaddirSync.mockImplementation(actualFs.readdirSync as any);
    mockExistsSync.mockImplementation(actualFs.existsSync);
    mockCopyFileSync.mockImplementation(actualFs.copyFileSync);
    mockUnlinkSync.mockImplementation(actualFs.unlinkSync);
    mockStatSync.mockImplementation(actualFs.statSync as any);
    mockOpenSync.mockImplementation(actualFs.openSync as any);
    mockFutimesSync.mockImplementation(actualFs.futimesSync as any);
    mockCloseSync.mockImplementation(actualFs.closeSync as any);
    mockReadFileSync.mockImplementation(actualFs.readFileSync as any);

    // Import real modules
    const fs = await import('node:fs');

    // Make sure we're in original directory before cleanup
    try {
      process.chdir(originalCwd);
    } catch {
      // Ignore if already in the directory or directory doesn't exist
    }

    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist
    }

    mkdirSyncReal(testDir, { recursive: true });
    process.chdir(testDir);

    initTestRepo(testDir);
    configTestUser(testDir);
  });

  afterEach(async () => {
    const fs = await import('node:fs');
    process.chdir(originalCwd);
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist
    }

    // Clear mocks for next test
    vi.clearAllMocks();
  });

  it('should return TreeHashResult without submoduleHashes for repo without submodules', async () => {
    const fs = await import('node:fs');
    const { getGitTreeHash: realGetGitTreeHash } = await vi.importActual('../src/tree-hash.js');

    fs.writeFileSync('file.txt', 'content');
    stageTestFiles(process.cwd());
    commitTestChanges(process.cwd(), 'init');

    const result = await realGetGitTreeHash();

    expect(result.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(result.submoduleHashes).toBeUndefined();
  });

  it('should include submodule hashes when submodules exist', async () => {
    const { getGitTreeHash: realGetGitTreeHash } = await vi.importActual('../src/tree-hash.js');

    const subDir = setupMainRepoWithSubmodule(testDir, 'sub-repo-temp', 'sub');
    const result = await realGetGitTreeHash();

    // Cleanup submodule temp dir
    try {
      rmSync(subDir, { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist or already deleted
    }

    expect(result.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(result.submoduleHashes).toBeDefined();
    expect(result.submoduleHashes?.['libs/auth']).toMatch(/^[0-9a-f]{40}$/);
  });

  it('should produce different submodule hash when submodule content changes', async () => {
    const { getGitTreeHash: realGetGitTreeHash } = await vi.importActual('../src/tree-hash.js');

    const subDir = setupMainRepoWithSubmodule(testDir, 'sub-repo-temp2', 'original');
    const result1 = await realGetGitTreeHash();

    // Modify submodule working tree
    writeFileSync('libs/auth/sub.txt', 'modified');

    const result2 = await realGetGitTreeHash();

    // Cleanup submodule temp dir
    try {
      rmSync(subDir, { recursive: true, force: true });
    } catch {
      // Ignore if directory doesn't exist or already deleted
    }

    // Parent hash should stay the same (parent content unchanged)
    expect(result1.hash).toBe(result2.hash);

    // But submodule hash should differ (cache invalidation works!)
    expect(result1.submoduleHashes?.['libs/auth']).toBeDefined();
    expect(result2.submoduleHashes?.['libs/auth']).toBeDefined();
    expect(result1.submoduleHashes?.['libs/auth']).not.toBe(result2.submoduleHashes?.['libs/auth']);
  });
});

/** `git ls-files --stage` failing, so a cause falls back to git's own error text. */
const LS_FILES_FAILED = { success: false, stdout: '', stderr: 'fatal: index unreadable', exitCode: 128 };

/**
 * A `runGit` stub answering `git submodule status` with `status` and
 * `git ls-files --stage` with `lsFiles`, recording each call.
 */
function createSubmoduleStatusRunner(
  status: gitExecutor.GitExecutionResult,
  lsFiles: gitExecutor.GitExecutionResult = LS_FILES_FAILED,
) {
  return vi.fn((args: string[], _options?: { ignoreErrors?: boolean; maxBuffer?: number }) =>
    args[0] === 'ls-files' ? lsFiles : status);
}

/** A top level with no `.gitmodules`, so no gitlink is mapped. */
const NO_GITMODULES_ROOT = join(normalizedTmpdir(), 'vv-no-such-repo-for-gitmodules');

const UNMAPPED_STATUS_FAILURE = {
  success: false,
  stdout: '',
  stderr: "fatal: no submodule mapping found in .gitmodules for path 'vendor/emb'\n",
  exitCode: 128,
};

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

describe('getSubmodules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists every submodule from one git submodule status on the given (temporary) index', () => {
    const runGit = createSubmoduleStatusRunner({
      success: true,
      stdout: ` ${SHA_A} libs/a (heads/main)\n-${SHA_B} libs/b\n+${SHA_C} vendor/c (v1.0-2-gabc)\n`,
      stderr: '',
      exitCode: 0,
    });

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing).toEqual({
      ok: true,
      submodules: [
        { path: 'libs/a', status: ' ', gitlink: SHA_A },
        { path: 'libs/b', status: '-', gitlink: SHA_B },
        { path: 'vendor/c', status: '+', gitlink: SHA_C },
      ],
    });
    expect(runGit).toHaveBeenCalledTimes(1);
    expect(runGit.mock.calls[0]?.[0]).toEqual(['submodule', 'status']);
    // Failures are read, never thrown: a non-zero exit is an answer ("unknown").
    expect(runGit.mock.calls[0]?.[1]).toMatchObject({ ignoreErrors: true });
  });

  // Replaces "should return empty array when .gitmodules does not exist (fast
  // path)". A missing .gitmodules proves nothing (a gitlink can be staged
  // without one), so "no submodules" comes only from a listing that succeeded
  // empty, and nothing else is asked first.
  it('reports no submodules only when the listing itself succeeds empty', () => {
    const runGit = createSubmoduleStatusRunner(NO_SUBMODULES);

    expect(getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT })).toEqual({ ok: true, submodules: [] });
    expect(runGit).toHaveBeenCalledTimes(1);
    expect(gitExecutor.executeGitCommand).not.toHaveBeenCalled();
  });

  // Replaces "should fall back to git submodule status when fast path check
  // fails", whose silent half read a non-zero exit as "no submodules". An
  // unmapped gitlink is exactly what makes the listing exit 128.
  it('a non-zero exit is unknown, naming the unmapped gitlink path', () => {
    const runGit = createSubmoduleStatusRunner(UNMAPPED_STATUS_FAILURE);

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing.ok).toBe(false);
    const cause = listing.ok ? '' : listing.cause;
    expect(cause).toContain("'vendor/emb'");
    expect(cause).toContain('160000');
  });

  // git stops at the first unmapped gitlink, so one `ls-files --stage` on the
  // same (temporary) index names them all.
  it('a failed listing names every unmapped gitlink the index holds', () => {
    const runGit = createSubmoduleStatusRunner(UNMAPPED_STATUS_FAILURE, {
      success: true,
      stdout: [`160000 ${SHA_A} 0\tvendor/emb`, `100644 ${SHA_B} 0\tREADME.md`, `160000 ${SHA_C} 0\tvendor/two`, ''].join('\u0000'),
      stderr: '',
      exitCode: 0,
    });

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing).toEqual({
      ok: false,
      cause: "unmapped gitlink (mode 160000) with no .gitmodules entry at 'vendor/emb', 'vendor/two'",
    });
    expect(runGit.mock.calls.map(([args]) => args)).toEqual([['submodule', 'status'], ['ls-files', '--stage', '-z']]);
  });

  it("falls back to git's own error text when the index listing fails too", () => {
    const runGit = createSubmoduleStatusRunner(UNMAPPED_STATUS_FAILURE, LS_FILES_FAILED);

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing).toEqual({
      ok: false,
      cause: "unmapped gitlink (mode 160000) with no .gitmodules entry at 'vendor/emb'",
    });
  });

  it('runs the index listing only after git submodule status fails', () => {
    const runGit = createSubmoduleStatusRunner({
      success: true,
      stdout: ` ${SHA_A} libs/a (heads/main)\n-${SHA_B} libs/b\n`,
      stderr: '',
      exitCode: 0,
    });

    expect(getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT }).ok).toBe(true);
    expect(runGit.mock.calls.map(([args]) => args)).toEqual([['submodule', 'status']]);
  });

  it('a non-zero exit for any other reason is unknown, naming the failed command and its stderr', () => {
    const runGit = createSubmoduleStatusRunner({
      success: false,
      stdout: '',
      stderr: 'fatal: something else went wrong\n',
      exitCode: 1,
    });

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing).toEqual({
      ok: false,
      cause: 'git submodule status failed (exit 1): fatal: something else went wrong',
    });
  });

  // Replaces "warns rather than reporting no submodules when the spawn itself
  // failed". A warning beside an empty list still fed `{}` into the cache key;
  // the failure now travels in the result instead.
  it('a spawn failure is unknown rather than a warning beside an empty list', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runGit = createSubmoduleStatusRunner({
      success: false,
      stdout: ` ${SHA_A} libs/a (heads/main)\n`,
      stderr: '',
      exitCode: 0,
      error: new Error('stdout maxBuffer length exceeded'),
    });

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing.ok).toBe(false);
    expect(listing.ok ? '' : listing.cause).toContain('maxBuffer');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a line it cannot parse is unknown rather than skipped', () => {
    const runGit = createSubmoduleStatusRunner({
      success: true,
      stdout: ` ${SHA_A} libs/a (heads/main)\nsomething unexpected\n`,
      stderr: '',
      exitCode: 0,
    });

    const listing = getSubmodules({ runGit, repoRoot: NO_GITMODULES_ROOT });

    expect(listing.ok).toBe(false);
    expect(listing.ok ? '' : listing.cause).toContain('something unexpected');
  });
});

describe('getGitTreeHash submodule map (mocked git)', () => {
  beforeEach(() => {
    // The real-git describe above installs pass-through implementations, which
    // survive clearAllMocks; reset them so these tests run on mocks alone.
    for (const mock of [vi.mocked(gitExecutor.executeGitCommand), mockCopyFileSync, mockUnlinkSync, mockStatSync]) {
      mock.mockReset();
    }
    mockExistsSync.mockReset().mockReturnValue(true);
    mockReaddirSync.mockReset().mockReturnValue([]);
    mockCleanTempIndex();
  });

  it('an uninitialized submodule maps to its recorded gitlink without hashing it', async () => {
    mockInitialGitCommands()
      .mockReturnValueOnce({ success: true, stdout: 'parentTree\n', stderr: '', exitCode: 0 })
      .mockReturnValueOnce({ success: true, stdout: `-${SHA_B} libs/b\n`, stderr: '', exitCode: 0 });

    const result = await getGitTreeHash();

    expect(result.submodules).toEqual({ 'libs/b': SHA_B });
    expect(result.submoduleHashes).toEqual({ 'libs/b': SHA_B });
    expect(gitExecutor.executeGitCommand).toHaveBeenCalledTimes(4);
  });

  it('a submodule whose hash fails makes the whole map unknown, naming it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockInitialGitCommands()
      .mockReturnValueOnce({ success: true, stdout: 'parentTree\n', stderr: '', exitCode: 0 })
      .mockReturnValueOnce({ success: true, stdout: ` ${SHA_A} libs/a (heads/main)\n`, stderr: '', exitCode: 0 })
      // The submodule's own hash: discovery succeeds, its `git add --all` fails.
      .mockReturnValueOnce({ success: true, stdout: 'true\n/repo/root/.git/modules/libs/a\n/repo/root/libs/a', stderr: '', exitCode: 0 })
      .mockReturnValueOnce({ success: false, stdout: '', stderr: "error: unable to index file 'locked.txt'", exitCode: 128 });

    const result = await getGitTreeHash();

    expect(result.hash).toBe('parentTree');
    expect(result.topLevel).toBe('/repo/root');
    expect(result.submodules).toBe('unknown');
    expect(result.submoduleUnknownCause).toContain("submodule 'libs/a'");
    expect(result.submoduleUnknownCause).toContain('locked.txt');
    expect(result.submoduleHashes).toBeUndefined();
    // The submodule is hashed from its absolute path, not by moving the process.
    expect(gitExecutor.executeGitCommand).toHaveBeenNthCalledWith(
      5,
      ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir', '--show-toplevel'],
      expect.objectContaining({ cwd: expect.stringMatching(/libs[/\\]a$/), scrubGitEnv: true })
    );
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

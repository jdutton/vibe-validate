/**
 * The throwaway-index mechanism shared by every "what does the working tree
 * look like right now" operation in this package.
 *
 * `git ls-files -s` and `git write-tree` both read *an index*, and the real one
 * describes what was last staged — for a tracked file with unsaved edits it
 * reports the **committed** blob, which is a confident wrong answer rather than
 * a miss. The fix is a disposable index: copy `.git/index` to a temp file, point
 * `GIT_INDEX_FILE` at the copy, `git add --all` into it, and read *that*. The
 * real index and the working tree are never written.
 *
 * ## Two honest costs
 *
 * - `git add --all` **writes loose blob objects** into the target repository's
 *   `.git/objects`. This is not a pure read. It writes only objects — never refs
 *   and never the real index — so nothing is reachable and `git gc` reclaims it,
 *   but a read-only filesystem will fail here.
 * - `git add --all` re-hashes whatever the index's stat cache reports as
 *   changed, so a clean tree reads nothing and a wholly-dirty tree reads
 *   everything. The cost scales with dirtiness, not with tree size.
 *
 * @packageDocumentation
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
} from 'node:fs';
import { join, resolve } from 'node:path';

import { isProcessRunning } from '@vibe-validate/utils';

import { executeGitCommand, type GitExecutionResult } from './git-executor.js';
import { findTrustFlaggedEntries, type TrustFlaggedEntry } from './index-flags.js';

const GIT_TIMEOUT = 30000; // 30 seconds timeout for git operations

/**
 * Minimum age (milliseconds) before cleaning up stale temp index files
 *
 * Rationale: 5 minutes balances:
 * - Avoiding false positives (very slow validations in progress)
 * - Timely cleanup (don't accumulate too many stale files)
 * - Typical validation duration (< 2 minutes in most projects)
 */
const STALE_INDEX_AGE_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Refuse to write to a destination that is a symbolic link.
 *
 * `copyFileSync` resolves a symlink at the destination and writes through it, so
 * a link planted at our PID-named temp path would redirect index bytes onto its
 * target — an arbitrary-overwrite primitive for anyone who can already write
 * into `.git`. `lstatSync` is what makes this checkable: it describes the link
 * itself where `statSync` would describe what it points at.
 *
 * @param filePath - Absolute path about to be written
 * @throws When the path exists and is a symbolic link
 */
function refuseSymlinkDestination(filePath: string): void {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(
        `refusing to write the temp index through a symlink at ${filePath}`,
      );
    }
  } catch (error) {
    // Absent is the ordinary case. Rethrow only our own refusal — an ENOENT
    // here means there is nothing to write through, which is what we wanted.
    if (error instanceof Error && error.message.startsWith('refusing to write')) {
      throw error;
    }
  }
}

/**
 * The index timestamp that makes git re-check every entry by content.
 *
 * Not 0: git reads an index mtime of 0 as "unknown" and then treats NO entry as
 * racy, which is the stale-OID bug in its purest form. One second past the epoch
 * is older than any real file, so every entry compares as racy.
 */
const ALL_ENTRIES_RACY_SECONDS = 1;

/** Access and modification times, in whole seconds, for `futimesSync`. */
interface IndexTimestamp {
  atime: number;
  mtime: number;
}

/**
 * Read the real index's times, rounded DOWN to the whole second, BEFORE it is
 * copied (the copy's own mtime is the thing being replaced). Reading first also
 * gets a concurrent rewrite the right way round: git replaces the index by
 * rename, so content newer than the time read here only makes the copy look
 * OLDER, which is the safe direction (see {@link keepRacyTimestamp}).
 *
 * Never throws. If the times cannot be read, the answer is
 * {@link ALL_ENTRIES_RACY_SECONDS}: every file is re-hashed, which costs time
 * but cannot report a stale object ID. Failing the snapshot instead would turn
 * a missing optimisation into a missing answer.
 *
 * @param indexPath - The real index
 * @returns Times to stamp onto the copy
 */
function readIndexTimestamp(indexPath: string): IndexTimestamp {
  try {
    const source = statSync(indexPath, { bigint: true });
    const wholeSeconds = (ns: bigint): number =>
      Math.max(ALL_ENTRIES_RACY_SECONDS, Number(ns / 1_000_000_000n));
    return { atime: wholeSeconds(source.atimeNs), mtime: wholeSeconds(source.mtimeNs) };
  } catch {
    return { atime: ALL_ENTRIES_RACY_SECONDS, mtime: ALL_ENTRIES_RACY_SECONDS };
  }
}

/**
 * Give the temp index the real index's mtime, rounded DOWN to the whole second.
 *
 * Git trusts an entry's cached stat to mean "unchanged" unless the entry is
 * *racy*: its mtime is not older than the index file's own mtime. A racy entry
 * is compared by content instead. `copyFileSync` stamps the copy with "now", so
 * every entry that was racy against the real index turns trusted in the copy,
 * and a file rewritten in the same second as the last index write, at the same
 * size, keeps its OLD object ID in the snapshot.
 *
 * Why the whole second rather than the exact time: Node's `futimesSync` takes
 * seconds as a double (or a millisecond `Date`), so a nanosecond mtime cannot be
 * written back exactly, and the rounding can land a few hundred nanoseconds
 * LATER than the source. Later is the unsafe direction, because git built with
 * `USE_NSEC` compares sub-second mtimes and an entry inside that gap would turn
 * trusted again. An integer second is exact in a double and never later than
 * the source, so every entry that was racy stays racy. The cost is that files
 * written in the index's final second are re-hashed, which is git's own
 * behaviour without `USE_NSEC`.
 *
 * **Stamped through a descriptor, never a path.** A path-based `utimes` after
 * the copy follows a symlink swapped in at the temp name in between, and
 * retimes its target. The descriptor pins the file that was opened, and
 * `O_NOFOLLOW` (where the platform has it) refuses to open a link at all; the
 * symlink refusal before the copy still stands.
 *
 * **Throws if the stamp cannot be written**, and that is deliberate: a copy left
 * with its fresh mtime is exactly the stale-OID bug, and the only other fix
 * would need the same write that just failed. The error propagates out of
 * {@link withStagedTempIndex}: `getGitTreeSnapshot` turns it into its
 * documented `null`, while `getGitTreeHash` rethrows it as "Failed to calculate
 * git tree hash: ...". Either way the caller learns there is no answer; a stale
 * copy would instead hand it a cache hit on changed code.
 *
 * On Windows, an antivirus scanner or indexer holding the fresh copy open makes
 * the open fail, so the snapshot fails with it -- by design, for the same reason.
 *
 * @param tempIndexFile - The freshly copied index
 * @param timestamp - From {@link readIndexTimestamp}, taken before the copy
 */
function keepRacyTimestamp(tempIndexFile: string, timestamp: IndexTimestamp): void {
  const fd = openSync(tempIndexFile, fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    futimesSync(fd, timestamp.atime, timestamp.mtime);
  } finally {
    closeSync(fd);
  }
}

/** The stdin record `git update-index -z --index-info` reads for one entry. */
function indexInfoRecord(entry: TrustFlaggedEntry): Buffer {
  const mode = entry.mode.toString(8).padStart(6, '0');
  return Buffer.concat([Buffer.from(`${mode} ${entry.oid}\t`, 'latin1'), entry.path, Buffer.from([0])]);
}

/** A tag from `git ls-files -v`: lowercase means assume-unchanged, `S`/`s` skip-worktree. */
const LS_FILES_RECORD = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]*)$/;

/**
 * Ask git for the flagged entries, for an index {@link findTrustFlaggedEntries}
 * declined to read (a split index, or a layout it does not know). One spawn.
 *
 * The listing is decoded as latin1, which maps every byte to one character and
 * back, so each path returns to its exact bytes -- a non-UTF-8 name included. (A
 * UTF-8 decode would turn such a name into a different, nonexistent path, which
 * the re-add would stage as a deletion while the real entry kept its flag.)
 *
 * @param runGit - Runs git against the throwaway index
 * @returns The flagged stage-0 entries
 */
function listTrustFlaggedEntriesViaGit(runGit: StagedIndexContext['runGit']): TrustFlaggedEntry[] {
  const listing = runGit(['ls-files', '-s', '-v', '-z'], { maxBuffer: 1024 * 1024 * 1024, encoding: 'latin1' });
  const flagged: TrustFlaggedEntry[] = [];
  for (const record of listing.stdout.split('\0')) {
    const match = LS_FILES_RECORD.exec(record);
    if (!match) continue;
    const [, tag = '', mode = '', oid = '', stage = '', path = ''] = match;
    const assumeUnchanged = tag !== tag.toUpperCase();
    const skipWorktree = tag.toUpperCase() === 'S';
    if ((assumeUnchanged || skipWorktree) && stage === '0') {
      flagged.push({ path: Buffer.from(path, 'latin1'), mode: Number.parseInt(mode, 8), oid, assumeUnchanged, skipWorktree });
    }
  }
  return flagged;
}

/** lstat errors that mean nothing is at the path. */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Whether a root-relative path exists on disk (as anything, links included).
 *
 * ENOTDIR -- a parent directory was replaced by a file -- is absent, like
 * ENOENT: plain `git add` stages that file in the entry's place. Any other
 * error (EACCES, ELOOP, ...) counts as PRESENT, deliberately: clearing the flag
 * makes `git add` read the path itself, so it either stages what is there or
 * fails loudly, and a failed snapshot is safe where a stale object ID is not.
 * Treating it as absent would keep the flag and so the committed ID.
 *
 * @param repoRoot - Working tree top level
 * @param path - Raw path bytes from the index
 * @returns true when something is there, or when that cannot be ruled out
 */
function existsInWorkTree(repoRoot: string, path: Buffer): boolean {
  const full = Buffer.concat([Buffer.from(`${repoRoot}/`, 'utf8'), path]);
  try {
    lstatSync(full);
    return true;
  } catch (error) {
    return !ABSENT_CODES.has((error as NodeJS.ErrnoException).code ?? '');
  }
}

/**
 * Re-add, unflagged, every temp-index entry `git add` would otherwise trust
 * instead of reading the file.
 *
 * `git add --all` skips an assume-unchanged or skip-worktree entry outright, so
 * an edited file keeps its COMMITTED object ID: a stale ID, the same failure the
 * racy-timestamp fix addresses. Re-adding the entry through
 * `update-index --index-info` writes a fresh one with no flags and zeroed stat
 * data, so the staging that follows reads the file.
 *
 * - **assume-unchanged** is cleared on every entry. A file that is gone then
 *   stages as a deletion, which is what is on disk.
 * - **skip-worktree** is cleared only where the file exists. An entry a sparse
 *   checkout keeps off disk must stay an entry -- re-adding it would turn the
 *   whole out-of-cone tree into deletions.
 *
 * Only the throwaway copy changes; the real index keeps the user's flags.
 *
 * The re-add runs with `core.ignoreStat=false`: under `core.ignoreStat=true`
 * git marks every entry it writes assume-unchanged, the re-added ones included,
 * which would put back the very flag this removes.
 *
 * Cost: the flags are found by reading the copy's bytes (see `index-flags.ts`),
 * so an index with none -- the common case -- spawns nothing, and one with some
 * spawns one `update-index`. An index the parser declines adds one `ls-files`.
 *
 * @param tempIndexFile - The throwaway index
 * @param repoRoot - Working tree top level
 * @param runGit - Runs git against the throwaway index
 */
function clearTrustFlags(tempIndexFile: string, repoRoot: string, runGit: StagedIndexContext['runGit']): void {
  const flagged = findTrustFlaggedEntries(readFileSync(tempIndexFile)) ?? listTrustFlaggedEntriesViaGit(runGit);
  const reAdd = flagged.filter(entry => !entry.skipWorktree || existsInWorkTree(repoRoot, entry.path));
  if (reAdd.length === 0) return;
  runGit(['-c', 'core.ignoreStat=false', 'update-index', '-z', '--index-info'], {
    stdin: Buffer.concat(reAdd.map(indexInfoRecord)),
  });
}

/**
 * Try to clean up a legacy temp index file (no PID suffix)
 * @param gitDir - Git directory path
 */
function tryCleanupLegacyTempIndex(gitDir: string): void {
  try {
    const filePath = join(gitDir, 'vibe-validate-temp-index');
    const stats = statSync(filePath);
    const ageMs = Date.now() - stats.mtimeMs;

    if (ageMs >= STALE_INDEX_AGE_MS) {
      unlinkSync(filePath);
      console.warn(`⚠️  Cleaned up legacy temp index (${Math.round(ageMs/1000)}s old)`);
    }
  } catch {
    // Ignore cleanup errors (file may not exist or be in use)
  }
}

/**
 * Try to clean up a PID-suffixed temp index file if it's stale
 * @param gitDir - Git directory path
 * @param file - Filename to check
 * @param pid - Process ID from filename
 */
function tryCleanupPidTempIndex(gitDir: string, file: string, pid: number): void {
  try {
    const filePath = join(gitDir, file);
    const stats = statSync(filePath);
    const ageMs = Date.now() - stats.mtimeMs;

    // Skip if younger than threshold
    if (ageMs < STALE_INDEX_AGE_MS) return;

    // Skip if process is still running.
    //
    // This is manual PID liveness, the strategy `packages/cli/src/utils/pid-lock.ts`
    // records migrating away from ("99.9% vs ~40% reliability") — so why is it
    // acceptable here? Because the two failure directions are not symmetric, and
    // neither one costs correctness at this call site:
    //
    // - False "running" (PID reuse): we skip a cleanup. The stale file survives
    //   another cycle. Wasteful, not wrong.
    // - False "not running": we unlink a live run's temp index. Only reachable
    //   on Windows, where `tasklist` being unavailable is caught as `false`
    //   (Unix maps EPERM/EACCES back to "running", so its only false is ESRCH —
    //   the process really is gone).
    //
    // ⚠️ That second direction is NOT harmless, and an earlier version of this
    // comment claimed it was — "the loser rebuilds", on the reasoning that the
    // index is a throwaway `git add --all` repopulates. That holds only when the
    // unlink lands BEFORE the loser's `add`. Land it in the window between the
    // loser's `add` and its `write-tree` and nothing rebuilds anything: git
    // writes a fresh empty index and `write-tree` returns the empty-tree OID
    // (4b825dc6…) with exit 0. That constant is identical in every repository on
    // earth, so it is the worst possible value to produce spuriously — and it is
    // a legitimate answer for a genuinely empty repository, which is what stops
    // the consumer rejecting it on sight.
    //
    // The window is now detected rather than argued away: `withStagedTempIndex`
    // re-checks that the index still exists after staging and throws if it does
    // not (see below). This branch stays as-is because widening liveness
    // detection belongs in `isProcessRunning`, which conflates "not running"
    // with "could not tell" for every caller, not just this one.
    if (isProcessRunning(pid)) return;

    // Stale file - clean it up
    try {
      unlinkSync(filePath);
      const ageSec = Math.round(ageMs / 1000);
      console.warn(`⚠️  Cleaned up stale temp index from PID ${pid} (${ageSec}s old, process not running)`);
    } catch (err) {
      const error = err as Error;
      console.warn(`⚠️  Failed to clean up stale temp index ${file}: ${error.message}`);
    }
  } catch {
    // Ignore errors reading file stats (file may have been deleted)
  }
}

/**
 * Clean up stale temp index files from crashed processes
 *
 * Scans git directory for temp index files and removes those that are:
 * - Older than 5 minutes AND
 * - Process no longer running
 *
 * Warns to stderr when cleanup occurs (bug detection canary).
 * Fails gracefully if cleanup fails (warn and continue).
 *
 * @param gitDir - Absolute path to the repository's git directory
 */
function cleanupStaleIndexes(gitDir: string): void {
  const pattern = /^vibe-validate-temp-index-(\d+)$/;

  try {
    const files = readdirSync(gitDir);

    for (const file of files) {
      // Handle legacy temp index (no PID suffix)
      if (file === 'vibe-validate-temp-index') {
        tryCleanupLegacyTempIndex(gitDir);
        continue;
      }

      // Handle PID-suffixed temp index
      const match = pattern.exec(file);
      if (!match) continue;

      const pid = Number.parseInt(match[1], 10);
      tryCleanupPidTempIndex(gitDir, file, pid);
    }
  } catch (error) {
    // Expected errors (fail-safe, no action needed):
    // - ENOENT: .git directory doesn't exist (fresh repo)
    // - ENOTDIR: gitDir points to a file, not directory
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return; // Expected failure - skip cleanup
    }

    // Unexpected errors (should warn for debugging)
    console.warn(`⚠️  Unexpected error during temp index cleanup: ${err.message}`);
    console.warn(`   Git dir: ${gitDir}`);
    console.warn(`   This may indicate a bug - please report if you see this often`);
  }
}

/** Where a staged-index callback runs, and how it talks to git. */
export interface StagedIndexContext {
  /** Absolute path to the repository's git directory. */
  gitDir: string;
  /** Absolute path to the working tree's top level. */
  repoRoot: string;
  /**
   * Run one git command at {@link repoRoot} against the throwaway index.
   *
   * @param args - Git arguments after the binary
   * @param options - `ignoreErrors` returns a failed result instead of throwing;
   *   `maxBuffer` raises the output cap for commands that enumerate; `stdin`
   *   feeds commands that read records from standard input; `encoding` decodes
   *   the output (`latin1` keeps raw path bytes recoverable)
   * @returns The command result
   */
  runGit(
    args: string[],
    options?: { ignoreErrors?: boolean; maxBuffer?: number; stdin?: string | Buffer; encoding?: BufferEncoding },
  ): GitExecutionResult;
}

/** How to find the repository, and whether to trust the ambient environment. */
export interface StagedIndexOptions {
  /**
   * Directory to discover the repository from. Defaults to `process.cwd()`.
   *
   * Every git call runs at the resolved **repository root**, not here — see
   * {@link withStagedTempIndex} for why that is load-bearing rather than tidy.
   */
  cwd?: string;
  /**
   * Drop inherited git redirection vars before running anything.
   *
   * **Derived from `cwd` rather than defaulted**, because the rule "a
   * caller-supplied path must scrub" was previously enforced only by this
   * sentence. Two independent optional fields meant the next caller could pass
   * a `cwd` and omit the scrub — it compiles, it runs, and it silently reports
   * on the repository named by an inherited `GIT_DIR` instead of the path it
   * was handed, which is the exact bug this module exists to prevent.
   *
   * Set it explicitly only to say something the `cwd` does not: ambient callers
   * that have moved the process themselves (a `chdir`) pass `true` with no
   * `cwd`, because standing somewhere new does not change what the environment
   * says.
   *
   * @default `cwd !== undefined`
   */
  scrubGitEnv?: boolean;
}

type Discovery = { timeout: number; cwd: string | undefined; scrubGitEnv: boolean };

const ABSOLUTE_GIT_DIR = '--absolute-git-dir';

/** Git before 2.13 does not know the option: `rev-parse` prints it back, and succeeds. */
function absoluteGitDir(answer: string, discovery: Discovery): string {
  if (answer !== ABSOLUTE_GIT_DIR) return answer;
  return resolve(discovery.cwd ?? process.cwd(), executeGitCommand(['rev-parse', '--git-dir'], discovery).stdout.trim());
}

/** Where the repository lives, as git itself spells it. */
export interface RepositoryLocation {
  /** Absolute path to the git directory (`--absolute-git-dir`). */
  gitDir: string;
  /** Absolute path to the working tree's top level (`--show-toplevel`). */
  repoRoot: string;
}

/**
 * Ask git where the repository is — in ONE spawn where git allows it.
 *
 * `git rev-parse` accepts several queries at once and answers them in the order
 * given, one per line, so the three questions this module has always asked cost
 * one process instead of three. That matters far more than it looks: every git
 * call in this package goes through `spawnSync`, so they are strictly serial and
 * nothing overlaps, and process creation on Windows is roughly an order of
 * magnitude dearer than on Unix. Three spawns to learn three constants was a
 * third of the fixed cost of taking a snapshot at all.
 *
 * `--is-inside-work-tree` is asked purely for its failure: outside a repository
 * `rev-parse` exits non-zero and {@link executeGitCommand} throws, which is the
 * contract {@link withStagedTempIndex} documents. Combining does not weaken it —
 * a combined invocation fails as a whole — and its "true" line is discarded here
 * exactly as its stdout was discarded before.
 *
 * ## Why the line count is checked rather than assumed
 *
 * `rev-parse` writes paths raw and separates them with newlines, so a repository
 * whose own path CONTAINS a newline makes the joined output ambiguous — three
 * answers arriving as four or more lines, with no way to tell which break was
 * git's. Splitting blind would hand back a truncated `gitDir`, and the temp index
 * would then be created somewhere other than the repository. Three separate
 * spawns have no such ambiguity, because each answer is the whole of its own
 * stdout. So the fast path is taken only when the shape is unambiguous, and the
 * pathological repository silently keeps the behaviour it has today.
 *
 * @param discovery - Timeout, `cwd` and env-scrub policy, as the callers build it
 * @returns The git directory and working-tree root
 * @throws When git cannot answer — not a repository, or not a work tree
 */
export function discoverRepository(
  discovery: Discovery,
): RepositoryLocation {
  // CRITICAL: `--absolute-git-dir`, never plain `--git-dir`, which returns a
  // path relative to the cwd (`.git` vs `../.git`) and so differs between a
  // repository root and a subdirectory of it (Issue #127).
  const combined = executeGitCommand(
    ['rev-parse', '--is-inside-work-tree', ABSOLUTE_GIT_DIR, '--show-toplevel'],
    discovery,
  );

  const lines = combined.stdout.split('\n').map((line) => line.trim());
  if (lines.length === 3) {
    // Index 0 is the `--is-inside-work-tree` answer, deliberately unread.
    return { gitDir: absoluteGitDir(lines[1] ?? '', discovery), repoRoot: lines[2] ?? '' };
  }

  // Ambiguous output (see above). Re-ask one question at a time, which is what
  // this function did before it was collapsed.
  //
  // Raw `rev-parse` rather than `git-commands.ts`'s `isGitRepository()` /
  // `getRepositoryRoot()`, which wrap these same arguments. Not an oversight,
  // and not yet fixable: neither forwards `cwd`/`scrubGitEnv`, and there is no
  // wrapper at all for `--absolute-git-dir`. Consolidating means extending both
  // with an options passthrough first. Flagged so that whoever does it finds the
  // split named rather than rediscovering it: two paths answering "is this a
  // repo" can drift in error semantics if only one changes.
  return {
    gitDir: absoluteGitDir(executeGitCommand(['rev-parse', ABSOLUTE_GIT_DIR], discovery).stdout.trim(), discovery),
    repoRoot: executeGitCommand(['rev-parse', '--show-toplevel'], discovery).stdout.trim(),
  };
}

/**
 * Git's exit status for a usage error, which is how an unknown option ends.
 *
 * Git translates its option-parser errors (git 2.33 de.po: "Unbekannte Option:
 * `%s'"), so English text alone matches only for users in an English locale.
 * Forcing `LC_ALL=C` on the call would fix the text but also reach clean
 * filters run by `git add`, whose output -- and so the object IDs -- could then
 * differ from the user's own `git add`.
 */
const GIT_USAGE_ERROR_EXIT = 129;

/**
 * The option name, which translations leave untranslated, as a word of its own:
 * not `--sparse` or `sparse-checkout`, both of which a modern git's usage
 * text for `git add` contains.
 */
const SPARSE_OPTION_NAMED = /(?<![-\w])sparse(?![-\w])/;

/** How git older than 2.34 rejects `git add --sparse`, in English. */
const SPARSE_UNSUPPORTED = /unknown option [`']sparse'/;

/**
 * Whether a failed `git add --sparse` failed because git does not know the option.
 *
 * @param result - The failed attempt
 * @returns true for a usage error naming the option, or the English message
 */
function rejectedSparseOption(result: GitExecutionResult): boolean {
  return (
    (result.exitCode === GIT_USAGE_ERROR_EXIT && SPARSE_OPTION_NAMED.test(result.stderr)) ||
    SPARSE_UNSUPPORTED.test(result.stderr)
  );
}

/**
 * `git add --all --sparse`, falling back to plain `--all` on git that predates
 * `--sparse` (added in git 2.34; vibe-validate documents git 2.0 as its floor).
 *
 * In a sparse checkout, plain `git add --all` refuses whenever a file exists on
 * disk outside the cone (an untracked file, or one materialised by hand), so the
 * snapshot failed outright. `--sparse` lets it stage those paths. It does not
 * turn the cone's skip-worktree entries, which are absent from disk by design,
 * into deletions; and outside a sparse checkout it changes nothing.
 *
 * The fallback runs only when git rejected the option itself: a usage error
 * (exit 129) whose message names `sparse` as a bare word -- the untranslated
 * option name, so this works in any locale -- or the English message, for a
 * wrapper that changes the status. Exit 129 alone is not enough. A git that
 * knows `--sparse` can still exit 129 for another reason, and a plain
 * `git add --all` retried there could succeed while keeping committed object
 * IDs for files outside the cone: a stale snapshot instead of a failed one. The
 * refusal and the option arrived in the same release (git 2.34), so a git that
 * rejects `--sparse` never refuses for this reason and the retry loses nothing.
 *
 * @param runGit - Runs git against the throwaway index
 * @returns The result of the attempt that git accepted the options of
 */
function stageAll(runGit: StagedIndexContext['runGit']): GitExecutionResult {
  const sparse = runGit(['add', '--all', '--sparse'], { ignoreErrors: true });
  if (sparse.success || !rejectedSparseOption(sparse)) {
    return sparse;
  }
  return runGit(['add', '--all'], { ignoreErrors: true });
}

/** Where this process keeps its throwaway index; {@link cleanupStaleIndexes} knows the name. */
function tempIndexPath(gitDir: string): string {
  return `${gitDir}/vibe-validate-temp-index-${process.pid}`;
}

/**
 * Copy an index so that git trusts no more of the copy than of the original.
 *
 * @param change - Rewrites the copy before it is stamped, since a rewrite gives it a fresh mtime again
 */
function copyIndex(index: string, copy: string, change?: () => void): void {
  // SECURITY: Use Node.js fs.copyFileSync instead of shell cp command
  // Prevents potential command injection if gitDir contains malicious characters
  //
  // `copyFileSync` FOLLOWS a symlink at the destination, writing index bytes
  // through it into whatever it points at, and the caller's cleanup would
  // then unlink the link and leave the damage. The temp name carries our own
  // PID, so a symlink sitting there was placed deliberately. Refuse rather
  // than clear it: this path has no legitimate reason to encounter one, and
  // a tool that quietly repairs a planted file teaches nobody anything.
  refuseSymlinkDestination(copy);
  const indexTimestamp = readIndexTimestamp(index);
  copyFileSync(index, copy);
  change?.();
  keepRacyTimestamp(copy, indexTimestamp);
}

function removeTempIndex(tempIndexFile: string): void {
  try {
    // SECURITY: Use Node.js fs.unlinkSync instead of shell rm command
    // Prevents potential command injection if tempIndexFile contains malicious characters
    unlinkSync(tempIndexFile);
  } catch {
    // Ignore cleanup errors - temp file cleanup is best effort
    // unlinkSync throws if file doesn't exist (same as rm -f behavior)
  }
}

/**
 * Run `fn` on a copy of an index as it is, for git commands that would write to the index they read.
 *
 * @param gitDir - Absolute path of the git directory; a split index is completed from there
 * @param index - The index, which need not exist: git takes that for an empty one
 * @param fn - Receives the path of the copy, for `GIT_INDEX_FILE`
 */
export function withIndexCopy<T>(gitDir: string, index: string, fn: (copy: string) => T): T {
  const copy = tempIndexPath(gitDir);
  try {
    if (existsSync(index)) copyIndex(index, copy);
    return fn(copy);
  } finally {
    removeTempIndex(copy);
  }
}

/**
 * Stage the whole working tree into a throwaway index, then run `fn` against it.
 *
 * The index is created under the repository's own git directory, named with this
 * process's PID so a crash leaves a file the next run can recognise and reap
 * (see {@link cleanupStaleIndexes}), and is unlinked on the way out whether `fn`
 * returned or threw.
 *
 * **Every git call runs at the repository root.** This is not cosmetic:
 * `git add --all` invoked from a subdirectory stages only that subdirectory
 * (Issue #127), and `git ls-files` likewise *scopes* its listing to the cwd —
 * `--full-name` changes only how the paths it already chose are spelled, not
 * which paths it chose. Running at the root makes "this is the whole tree" true
 * by construction rather than by flag.
 *
 * Membership is `git add --all` **without** `--force`, i.e.
 * `tracked ∪ (untracked ∧ ¬ignored)`. Gitignored paths are deliberately absent:
 * checksumming build output and secrets is a liability, not a feature, and it
 * would make the result differ between two developers with the same commit.
 *
 * @param options - Repository discovery and environment policy
 * @param fn - Receives the staged context; its return value is passed through
 * @returns Whatever `fn` returned
 * @throws Error if the directory is not a git work tree, or `git add` fails
 */
export function withStagedTempIndex<T>(
  options: StagedIndexOptions,
  fn: (context: StagedIndexContext) => T,
): T {
  const { cwd } = options;
  // Not `?? false`: a caller-supplied path is itself the statement that the
  // ambient environment must not be trusted, so the pairing is derived here
  // instead of being restated correctly at every call site.
  const scrubGitEnv = options.scrubGitEnv ?? cwd !== undefined;
  const discovery = { timeout: GIT_TIMEOUT, cwd, scrubGitEnv };

  const { gitDir, repoRoot } = discoverRepository(discovery);

  cleanupStaleIndexes(gitDir);
  const tempIndexFile = tempIndexPath(gitDir);

  try {
    // Step 1: Copy current index to temp index (if it exists)
    const currentIndex = `${gitDir}/index`;

    // CRITICAL: In fresh repos (git init, no commits), .git/index doesn't exist yet
    // Only copy if index exists; git add will create temp index if it doesn't
    // Whether this repository had an index of its own. A repository that has one
    // has content, and content means the temp index below MUST exist once
    // staging succeeds — which is what makes its later absence detectable rather
    // than merely unlikely. A fresh `git init` legitimately has neither, and
    // `git add --all` with nothing to stage writes no index file at all
    // (verified, not assumed): treating THAT as a fault would reject the empty
    // repository whose empty snapshot is a correct answer.
    const hadRealIndex = existsSync(currentIndex);

    const runGit: StagedIndexContext['runGit'] = (args, runOptions) =>
      executeGitCommand(args, {
        timeout: GIT_TIMEOUT,
        // Set AFTER the scrub, not before: an inherited GIT_INDEX_FILE from an
        // outer hook is precisely the index we are trying not to touch.
        env: { GIT_INDEX_FILE: tempIndexFile },
        cwd: repoRoot,
        scrubGitEnv,
        ...runOptions,
      });

    if (hadRealIndex) {
      copyIndex(currentIndex, tempIndexFile, () => clearTrustFlags(tempIndexFile, repoRoot, runGit));
    }

    // Step 2: Stage all changes (tracked + untracked) in temp index
    // CRITICAL: Must use `git add --all` (NOT `--intent-to-add` or `--force`)
    //
    // Why NOT --intent-to-add:
    //   - Only adds empty placeholders, not actual file content
    //   - git write-tree skips intent-to-add entries (treats as non-existent)
    //   - Result: unstaged modifications NOT included in tree hash
    //
    // Why NOT --force:
    //   - Includes files in .gitignore (secrets, build artifacts, etc.)
    //   - Security risk: checksums API keys, passwords, credentials
    //   - Non-deterministic: different devs have different ignored files
    //   - Breaks cache sharing: same code produces different hashes
    const addResult = stageAll(runGit);

    // A failed `add` must throw, because the alternative is the exact wrong
    // answer this module exists to prevent: an empty temp index still yields a
    // valid `write-tree`, so the caller receives the COMMITTED tree wearing the
    // name of the working tree, and vv's cache key does not move when the code
    // does.
    //
    // This deliberately does NOT forgive any particular stderr text. It used to
    // exempt anything containing "nothing" — intended for a hypothetical
    // "nothing to add", but a substring match against the whole of stderr, and
    // git echoes PATHS into its errors. A repository holding a file whose name
    // contains "nothing" plus any unaddable file (a permissions error, or on
    // Windows a file locked by another process — an ordinary
    // `error: unable to index file`) took this branch and reported the
    // committed tree as a confident wrong answer. Modern `git add --all` on a
    // clean tree exits 0 silently, so the exemption was protecting nothing.
    if (!addResult.success) {
      throw new Error(`git add failed: ${addResult.stderr}`);
    }

    // A repository that had an index must still have a temp one. If the
    // stale-index reaper (or a PID collision across containers on a bind-mounted
    // repo) unlinked it while we were staging, git silently starts a fresh empty
    // one and `write-tree` returns the empty-tree OID with exit 0 — a
    // valid-looking hash that is the same constant in every repository on earth
    // and describes none of this one's content. Throwing converts that into the
    // documented `null`, which callers already handle, instead of a confident
    // wrong cache key.
    //
    // Gated on `hadRealIndex` so the fresh-`git init` case, which legitimately
    // produces no index file and whose empty tree is the right answer, is not
    // swept up.
    if (hadRealIndex && !existsSync(tempIndexFile)) {
      throw new Error(
        `temp index disappeared while staging: ${tempIndexFile} — ` +
          `refusing to report a tree built from an empty index`,
      );
    }

    return fn({ gitDir, repoRoot, runGit });
  } finally {
    removeTempIndex(tempIndexFile);
  }
}

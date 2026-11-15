/**
 * Deterministic Git Tree Hash Calculation
 *
 * Provides content-based hashing of working tree state including:
 * - Staged changes (index)
 * - Unstaged changes (working tree modifications)
 * - Untracked files
 *
 * CRITICAL FIX: Uses git write-tree instead of git stash create for determinism.
 * git stash create includes timestamps, making hashes non-deterministic.
 * git write-tree produces content-based hashes only (no timestamps).
 *
 * The throwaway-index mechanism this relies on lives in `./temp-index.js` and is
 * shared with {@link "./tree-snapshot".getGitTreeSnapshot}.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { executeGitCommand } from './git-executor.js';
import { withStagedTempIndex, type StagedIndexContext, type StagedIndexOptions } from './temp-index.js';
import type { SubmoduleMap, TreeHash, TreeHashResult } from './types.js';

/**
 * Opt out of inheriting the ambient git environment.
 *
 * The functions here take no path and therefore mean "the repository this
 * process is standing in", for which inheriting is correct — inside a hook the
 * exported `GIT_DIR` *is* that repository. A submodule is the exception: it is
 * hashed from its own path, and the inherited value would point back at the
 * parent repository.
 */
interface AmbientOverride {
  /**
   * Remove the inherited git redirection variables before each subprocess.
   *
   * @default false
   */
  scrubGitEnv?: boolean;
}

const GIT_TIMEOUT = 30000; // 30 seconds timeout for git operations

/**
 * Get deterministic git tree hash representing current working tree state
 *
 * Implementation, four git spawns for a repository without submodules:
 * 1. Discover the repository and stage the whole working tree into a throwaway
 *    index (`rev-parse`, `add --all`; see `./temp-index.js`)
 * 2. Calculate the tree hash with `git write-tree` on that index
 * 3. List submodules with `git submodule status` on that same index
 * 4. Hash each initialized submodule (recursively) into the submodule map
 *
 * Why this is better than git stash create:
 * - git stash create: includes timestamps in commit → different hash each time
 * - git write-tree: content-based only → same content = same hash (deterministic)
 *
 * ## The submodule map is complete or `'unknown'`
 *
 * vv caches verdicts per tree hash, so a map that silently drops a submodule
 * keys two different trees the same. The map therefore holds every initialized
 * submodule (nested ones under their full path) and every uninitialized one (as
 * its recorded gitlink), or it is `'unknown'` with
 * {@link TreeHashResult.submoduleUnknownCause} naming why:
 * - `git submodule status` failed. An unmapped gitlink (mode 160000 with no
 *   `.gitmodules` entry, such as a repository copied into the tree and staged
 *   by `git add --all`) makes it exit 128.
 * - A submodule could not be hashed, or its own map is unknown.
 *
 * There is no `.gitmodules` fast path: a missing `.gitmodules` proves nothing,
 * because a gitlink can be staged without one. The listing runs on the
 * temporary index because that is the only index holding such a gitlink; the
 * real index reads clean.
 *
 * AMBIENT BY CONTRACT: this function takes no path, so it means "the repository
 * I am in" — and inside a git hook the exported `GIT_DIR` *is* the repository
 * the caller is in. It therefore honours the inherited git environment rather
 * than scrubbing it. A caller that has a specific path in mind wants
 * {@link "./tree-snapshot".getGitTreeSnapshot}, which takes a `cwd` and scrubs.
 *
 * @returns TreeHashResult containing:
 *   - hash: Parent repository tree hash (Git SHA-1, 40 hex chars)
 *   - topLevel: Absolute working-tree top level, from the same discovery spawn
 *   - submodules: The complete submodule map, or `'unknown'`
 *   - submoduleUnknownCause: Why the map is unknown, only then
 *   - submoduleHashes: The map again, only when complete and non-empty
 *   Outside a repository: `{ hash: 'unknown' }` alone.
 *
 * @example
 * // Repository without submodules
 * const result = await getGitTreeHash();
 * // { hash: 'abc123...', topLevel: '/repo', submodules: {} }
 *
 * @throws Error if a git command fails (other than "not a git repository")
 */
export async function getGitTreeHash(options: AmbientOverride = {}): Promise<TreeHashResult> {
  const { scrubGitEnv = false } = options;
  return computeTreeHash({ scrubGitEnv });
}

/** What one pass over the temporary index learns. */
interface StagedTreeState {
  hash: TreeHash;
  topLevel: string;
  listing: SubmoduleListing;
}

/**
 * Hash the working tree named by `staged`, then resolve its submodule map.
 *
 * @param staged - Repository discovery and environment policy
 * @returns The tree hash result (see {@link getGitTreeHash})
 * @throws Error if a git command fails (other than "not a git repository")
 */
async function computeTreeHash(staged: StagedIndexOptions): Promise<TreeHashResult> {
  let state: StagedTreeState;
  try {
    // Content-based, no timestamps. The throwaway index is created, used and
    // removed entirely within this call; the submodule listing reads it too.
    state = withStagedTempIndex(staged, (context) => ({
      hash: context.runGit(['write-tree']).stdout.trim() as TreeHash,
      topLevel: context.repoRoot,
      listing: getSubmodules(context),
    }));
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (errorMessage.includes('not a git repository')) {
      // Not in git repo - return "unknown" (caller should skip caching)
      return {
        hash: 'unknown' as TreeHash
      };
    }

    throw new Error(`Failed to calculate git tree hash: ${errorMessage}`);
  }

  const resolved = await resolveSubmoduleMap(state.topLevel, state.listing);
  const result: TreeHashResult = {
    hash: state.hash,
    topLevel: state.topLevel,
    submodules: resolved.map,
  };
  if ('cause' in resolved) {
    result.submoduleUnknownCause = resolved.cause;
  } else if (Object.keys(resolved.map).length > 0) {
    result.submoduleHashes = { ...resolved.map };
  }
  return result;
}

/** A resolved submodule map, carrying its cause when unknown. */
type ResolvedSubmoduleMap =
  | { map: Exclude<SubmoduleMap, 'unknown'> }
  | { map: 'unknown'; cause: string };

function unknownMap(cause: string): ResolvedSubmoduleMap {
  return { map: 'unknown', cause };
}

/**
 * Turn a submodule listing into the complete map, or `'unknown'` on the first
 * listing or hashing failure (one failure decides the whole map, so the rest
 * are not hashed).
 *
 * @param topLevel - Absolute top level the listed paths are relative to
 * @param listing - The `git submodule status` listing from the temporary index
 * @returns The map, sorted by path, or `'unknown'` with its cause
 */
async function resolveSubmoduleMap(
  topLevel: string,
  listing: SubmoduleListing,
): Promise<ResolvedSubmoduleMap> {
  if (!listing.ok) return unknownMap(listing.cause);

  const map: Record<string, TreeHash> = {};
  const sorted = listing.submodules.toSorted((a, b) => a.path.localeCompare(b.path));
  for (const sub of sorted) {
    if (sub.status === '-') {
      // Uninitialized: no working tree to hash, so the recorded commit stands in.
      map[sub.path] = sub.gitlink as TreeHash;
      continue;
    }

    let subResult: TreeHashResult;
    try {
      subResult = await computeTreeHash({ cwd: join(topLevel, sub.path) });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return unknownMap(`submodule '${sub.path}' could not be hashed: ${errorMsg}`);
    }
    if (subResult.hash === ('unknown' as TreeHash) || subResult.submodules === undefined) {
      return unknownMap(`submodule '${sub.path}' could not be hashed: not a git repository`);
    }
    if (subResult.submodules === 'unknown') {
      return unknownMap(`submodule '${sub.path}': ${subResult.submoduleUnknownCause ?? 'submodule state unknown'}`);
    }

    map[sub.path] = subResult.hash;
    for (const [nestedPath, nestedHash] of Object.entries(subResult.submodules)) {
      map[`${sub.path}/${nestedPath}`] = nestedHash;
    }
  }
  return { map: Object.freeze(map) };
}

/**
 * Get tree hash for HEAD commit (committed state only, no working tree changes)
 *
 * This is useful for comparing committed state vs working tree state.
 *
 * @returns Git tree SHA-1 hash of HEAD commit as branded TreeHash type
 * @throws Error if not in a git repository or HEAD doesn't exist
 */
export async function getHeadTreeHash(): Promise<TreeHash> {
  try {
    const treeHash = executeGitCommand(['rev-parse', 'HEAD^{tree}'], {
      timeout: GIT_TIMEOUT
    }).stdout.trim();
    return treeHash as TreeHash;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to get HEAD tree hash: ${errorMessage}`);
  }
}

/**
 * Check if working tree has any changes compared to HEAD
 *
 * @returns true if working tree differs from HEAD, false if clean
 */
export async function hasWorkingTreeChanges(): Promise<boolean> {
  try {
    const workingTreeHash = await getGitTreeHash();
    const headTreeHash = await getHeadTreeHash();
    return workingTreeHash.hash !== headTreeHash;
  } catch {
    // If we can't determine, assume there are changes (safe default)
    return true;
  }
}

/**
 * Submodule information from git submodule status
 * @internal Exported for testing
 */
export interface SubmoduleInfo {
  /** Submodule path relative to repo root */
  path: string;
  /** Status character (' '=clean, '+'=modified, '-'=uninitialized, 'U'=conflict) */
  status: string;
  /**
   * The commit `git submodule status` printed: the recorded gitlink for an
   * uninitialized submodule (status '-'), the checked-out commit otherwise.
   */
  gitlink: string;
}

/**
 * The submodules `git submodule status` listed, or why the listing failed.
 * @internal Exported for testing
 */
export type SubmoduleListing =
  | { ok: true; submodules: SubmoduleInfo[] }
  | { ok: false; cause: string };

/**
 * The head of one `git submodule status` line: status character and commit. The
 * status character is optional because a clean submodule's leading space is
 * lost when the first line of the trimmed output is read.
 */
const SUBMODULE_STATUS_HEAD = /^([ +\-U]?)([0-9a-f]{40}|[0-9a-f]{64}) /;

/**
 * Parse one `git submodule status` line: status character, commit, path, and
 * for an initialized submodule a trailing ` (describe)`.
 *
 * @returns The submodule, or null when the line has another shape
 */
function parseSubmoduleStatusLine(line: string): SubmoduleInfo | null {
  const head = SUBMODULE_STATUS_HEAD.exec(line);
  if (!head) return null;
  let path = line.slice(head[0].length);
  const describeStart = path.lastIndexOf(' (');
  if (describeStart > 0 && path.endsWith(')')) path = path.slice(0, describeStart);
  if (!path) return null;
  return { status: head[1] || ' ', gitlink: head[2] ?? '', path };
}

/** git's message for a gitlink with no `.gitmodules` entry. */
const UNMAPPED_GITLINK = /no submodule mapping found in \.gitmodules for path '([^']+)'/g;

function unmappedGitlinkCause(paths: string[]): string {
  const quoted = paths.map((path) => "'" + path + "'").join(', ');
  return `unmapped gitlink (mode 160000) with no .gitmodules entry at ${quoted}`;
}

/** The value of a `path = <value>` line in `.gitmodules`, or null for any other line. */
function parseGitmodulesPathLine(line: string): string | null {
  const equals = line.indexOf('=');
  if (equals < 0 || line.slice(0, equals).trim() !== 'path') return null;
  return line.slice(equals + 1).trim() || null;
}

/**
 * Explain a failed `git submodule status` from its own output: every unmapped
 * gitlink path git reported (it stops at the first), or the failed command and
 * its stderr.
 */
function describeListingFailure(stderr: string, exitCode: number): string {
  const unmapped = [...stderr.matchAll(UNMAPPED_GITLINK)].map((match) => match[1] ?? '');
  if (unmapped.length > 0) return unmappedGitlinkCause(unmapped);
  return `git submodule status failed (exit ${exitCode}): ${stderr.trim()}`;
}

/** The submodule paths `.gitmodules` at the top level maps; none when it is absent. */
function readGitmodulesPaths(repoRoot: string): Set<string> {
  let content: string;
  try {
    content = readFileSync(join(repoRoot, '.gitmodules'), 'utf-8');
  } catch {
    return new Set();
  }
  const paths = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const path = parseGitmodulesPathLine(line);
    if (path) paths.add(path);
  }
  return paths;
}

/**
 * Every gitlink (mode 160000) in the temporary index that `.gitmodules` does not
 * map, from one `git ls-files --stage`. Run only after the listing failed, so a
 * successful hash never pays for it.
 *
 * @returns The unmapped paths, or null when the index could not be read
 */
function findUnmappedGitlinks(context: Pick<StagedIndexContext, 'runGit' | 'repoRoot'>): string[] | null {
  const staged = context.runGit(['ls-files', '--stage', '-z'], {
    ignoreErrors: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (!staged.success || staged.error) return null;

  const mapped = readGitmodulesPaths(context.repoRoot);
  const unmapped: string[] = [];
  for (const entry of staged.stdout.split('\0')) {
    // "<mode> <object> <stage>\t<path>"
    const tab = entry.indexOf('\t');
    if (tab < 0 || !entry.startsWith('160000 ')) continue;
    const path = entry.slice(tab + 1);
    if (!mapped.has(path) && !unmapped.includes(path)) unmapped.push(path);
  }
  return unmapped;
}

/**
 * List the submodules of the repository a staged temporary index describes.
 *
 * Runs `git submodule status` through `runGit`, so with `GIT_INDEX_FILE` set to
 * the temporary index inside {@link withStagedTempIndex}: a gitlink that
 * `git add --all` staged from an embedded repository exists only there. Every
 * failure is an answer, never "no submodules": a spawn failure, a non-zero exit
 * (an unmapped gitlink exits 128) and a line that does not parse all return
 * `ok: false` with the cause. Only a listing that succeeds empty means none.
 *
 * Output format: " abc123 libs/auth (heads/main)"
 *                 ^^^^^^  ^^^^^^^^^ (description)
 *                 hash    path
 *
 * git names only the first unmapped gitlink before exiting, so after a non-zero
 * exit one `git ls-files --stage` on the same index finds every one; if that
 * fails too, git's own error text is the cause.
 *
 * @param context - The staged index's `runGit` and the top level holding `.gitmodules`
 * @returns The listed submodules, or the cause of the failure
 *
 * @internal Exported for testing
 */
export function getSubmodules(context: Pick<StagedIndexContext, 'runGit' | 'repoRoot'>): SubmoduleListing {
  const result = context.runGit(['submodule', 'status'], {
    ignoreErrors: true,
    // ~60 bytes per submodule, so the 10 MiB default only runs out somewhere
    // past 100,000 of them, but a truncated listing would be a silent subset.
    maxBuffer: 256 * 1024 * 1024,
  });

  if (result.error) {
    return { ok: false, cause: `git submodule status could not run: ${result.error.message}` };
  }
  if (!result.success) {
    const unmapped = findUnmappedGitlinks(context);
    return {
      ok: false,
      cause: unmapped && unmapped.length > 0
        ? unmappedGitlinkCause(unmapped)
        : describeListingFailure(result.stderr, result.exitCode),
    };
  }

  const submodules: SubmoduleInfo[] = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;

    const submodule = parseSubmoduleStatusLine(line.replace(/\r$/, ''));
    if (!submodule) {
      return { ok: false, cause: `git submodule status printed a line it could not parse: ${line}` };
    }
    submodules.push(submodule);
  }

  return { ok: true, submodules };
}

/**
 * Calculate tree hash for a git submodule (recursive)
 *
 * Hashes the submodule from its own absolute path, so the process never moves
 * and an inherited `GIT_DIR` (which outranks the cwd and, inside a hook, names
 * the parent) is scrubbed: a `cwd` given to {@link withStagedTempIndex} implies
 * the scrub. Otherwise the parent's hash would be stored under the submodule's
 * name and two different submodule states would key the same.
 *
 * Recursive: the submodule's own submodule map is part of its result.
 *
 * @param submodulePath - Path to submodule, relative to the current directory
 * @returns Tree hash result for the submodule
 *
 * @example
 * const result = await getSubmoduleTreeHash('libs/auth');
 * // Returns TreeHashResult for libs/auth submodule
 *
 * @internal Exported for testing
 */
export async function getSubmoduleTreeHash(submodulePath: string): Promise<TreeHashResult> {
  return computeTreeHash({ cwd: resolve(submodulePath) });
}

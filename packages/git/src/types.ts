/**
 * Branded types for git objects
 *
 * These types prevent incorrect usage at compile time by ensuring only
 * properly validated values can be used with git operations.
 *
 * @example
 * // ✅ CORRECT - TreeHash from getGitTreeHash()
 * const treeHash = await getGitTreeHash();
 * addNote(notesRef, treeHash, content);
 *
 * // ❌ WRONG - Compilation error
 * addNote(notesRef, 'HEAD', content);
 * addNote(notesRef, 'main', content);
 */

/**
 * Branded type for git tree hashes
 *
 * Tree hashes are content-based identifiers for the working tree state.
 * They must be hexadecimal strings (4-40 chars) obtained from getGitTreeHash().
 *
 * Symbolic refs like 'HEAD', 'main', 'origin/main' are NOT valid tree hashes.
 */
export type TreeHash = string & { readonly __brand: 'TreeHash' };

/**
 * Branded type for git commit SHAs
 *
 * Commit SHAs are hexadecimal identifiers for git commits.
 * They must be 40-character hexadecimal strings.
 */
export type CommitSha = string & { readonly __brand: 'CommitSha' };

/**
 * Branded type for git notes references
 *
 * Notes refs are namespace paths like 'vibe-validate/run/abc123/cmd'.
 * They must not contain special characters that could enable command injection.
 */
export type NotesRef = string & { readonly __brand: 'NotesRef' };

/**
 * Every submodule of a working tree, or the explicit statement that the set
 * could not be established.
 *
 * Keys are paths from the top level, nested submodules under their full path
 * (`libs/a/vendor/b`). An initialized submodule maps to its working-tree hash;
 * an uninitialized one to the gitlink commit recorded for it. `{}` means the
 * listing succeeded and found none. `'unknown'` means a listing or hashing
 * failure: the map is never a silent subset, because a dropped submodule would
 * key two different trees the same.
 */
export type SubmoduleMap = Readonly<Record<string, TreeHash>> | 'unknown';

/**
 * Result of git tree hash calculation with submodule support
 *
 * @example
 * // Single repo (no submodules)
 * { hash: 'abc123...', topLevel: '/repo', submodules: {} }
 *
 * @example
 * // Repo with submodules
 * {
 *   hash: 'abc123...',
 *   topLevel: '/repo',
 *   submodules: { 'libs/auth': 'def456...', 'libs/auth/vendor/foo': '789ghi...' },
 *   submoduleHashes: { 'libs/auth': 'def456...', 'libs/auth/vendor/foo': '789ghi...' }
 * }
 *
 * @example
 * // Submodule state could not be established
 * {
 *   hash: 'abc123...',
 *   topLevel: '/repo',
 *   submodules: 'unknown',
 *   submoduleUnknownCause: "unmapped gitlink (mode 160000) with no .gitmodules entry at 'vendor/emb'"
 * }
 */
export interface TreeHashResult {
  /** Root repository tree hash (40-char SHA-1, git object) */
  hash: TreeHash;

  /**
   * The submodule map. Set on every successful hash; absent only on the
   * not-a-repository result (`hash: 'unknown'`).
   */
  submodules?: SubmoduleMap;

  /**
   * Why {@link submodules} is `'unknown'`: the unmapped gitlink path, the failed
   * `git submodule status`, or the submodule whose hash failed. Set only then.
   */
  submoduleUnknownCause?: string;

  /**
   * Absolute path of the working tree's top level, as `git rev-parse
   * --show-toplevel` spells it. Set on every successful hash.
   */
  topLevel?: string;

  /**
   * Submodule hashes (path to hash). Present only when {@link submodules} is
   * complete and non-empty, with the same entries.
   */
  submoduleHashes?: Record<string, TreeHash>;
}

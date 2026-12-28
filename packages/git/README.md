# @vibe-validate/git

Git utilities for vibe-validate - deterministic tree hash calculation, branch synchronization, and branch cleanup.

## Features

- **Deterministic Git Tree Hash with Automatic Work Protection**: Content-based hashing using `git write-tree` (no timestamps) - automatically creates recoverable snapshots of all files
- **Branch Sync Checking**: Safe branch synchronization verification without auto-merging
- **Branch Cleanup**: Deletes merged local branches, and lists those that need a decision

## Installation

```bash
npm install @vibe-validate/git
```

## Usage

### Git Tree Hash (Deterministic)

Calculate a content-based hash of the working tree including staged, unstaged, and untracked files:

```typescript
import { getGitTreeHash } from '@vibe-validate/git';

const { hash } = await getGitTreeHash();
console.log(`Tree hash: ${hash}`);
// Deterministic - same content = same hash (no timestamp variance)
```

### Branch Sync Checking

Check if the current branch is behind origin/main without auto-merging:

```typescript
import { BranchSyncChecker } from '@vibe-validate/git';

const checker = new BranchSyncChecker();
const result = await checker.checkSync();

if (!result.isUpToDate) {
  console.log(`Branch is ${result.behindBy} commits behind origin/main`);
  console.log('Manual merge required');
}
```

### Branch Cleanup

Delete the merged local branches. It asks nothing, so preview first:

```typescript
import { cleanupBranches } from '@vibe-validate/git';

const preview = await cleanupBranches({ dryRun: true });
console.log(preview.wouldDelete, preview.needsReview);

const result = await cleanupBranches();
console.log(`Deleted ${result.autoDeleted.length} merged branches`);
```

## API Reference

### `getGitTreeHash()`

Returns a deterministic content-based hash of the working tree.

**Implementation Details:**
- Runs `git add --all` against a temporary copy of the index, so your real
  `.git/index` is never modified and nothing needs restoring afterwards
- Uses `git write-tree` for content-based hashing (no timestamps)
- Covers tracked and untracked files, but **not ignored paths** (`.gitignore`,
  `.git/info/exclude`, or your global excludes file)

**Returns:** `Promise<TreeHashResult>`:
- `hash`: the tree hash, or `'unknown'` outside a repository
- `topLevel`: the top level of the working tree
- `submodules`: the hash of every submodule by path, or `'unknown'` when they
  cannot all be read; `submoduleUnknownCause` then says why. `hash` does not
  cover submodule content, so a cache key needs both

### `getGitTreeSnapshot({ cwd })`

The same tree hash, plus the per-path detail behind it, for a repository you
name rather than the one the process happens to be standing in. Use it to key
work off individual files.

```typescript
import { getGitTreeSnapshot, GIT_MODE_SYMLINK } from '@vibe-validate/git';

const snapshot = getGitTreeSnapshot({ cwd: projectRoot });
// { hash, entries: [{ path: 'src/a.ts', oid: '…', mode: '100644' }, …] }
```

- Returns `null` when git could not answer. That is **not** the same as an empty
  `entries`, which is a real answer for an initialized repository with no files.
- Paths are spelled from the **repository root**, and cover the whole
  repository — not just the subtree you named.
- `oid` is the blob OID of the bytes on disk *as git would store them*: under
  line-ending normalization or a clean filter (git-lfs) it will not match a hash
  you compute yourself from the file.
- `hash` does **not** cover submodule content. Editing a file inside a submodule
  leaves it unchanged.
- Skip `mode === GIT_MODE_SYMLINK` if you resolve entries to file contents — a
  symlink's blob is its target string.

⚠️ **It writes to the repository you point it at.** See "Storage and side
effects" below. Point it only at repositories you would `git add` in by hand.

**Returns:** `GitTreeSnapshot | null`

### `BranchSyncChecker`

Class for checking branch synchronization status.

**Methods:**
- `checkSync()`: Check if current branch is behind origin/main
- `printStatus(result)`: Display formatted status information
- `getExitCode(result)`: Get appropriate exit code (0=ok, 1=needs merge, 2=error)

### `cleanupBranches({ dryRun })`

Cleans up the local branches of the repository in the current directory, as
`vv cleanup` does:

1. Finds the default branch, from `origin/HEAD` when it is set
2. Switches to it if the current branch is merged or needs review. On a
   detached HEAD it switches nothing
3. Deletes every branch git lists as merged into it, unless the branch has
   commits its upstream lacks
4. Lists under `needsReview` the old unmerged branches that have no upstream, or
   whose remote branch this clone has no copy of, and merged ones it failed to
   delete, each with an assessment and a `deleteCommand`

With `dryRun: true` it switches and deletes nothing, and lists under
`wouldDelete` what it would delete. It does not fetch, pull or prune, and never
touches the remote.

**Returns:** `Promise<BranchCleanupResult>`. Throws without the GitHub CLI
(`gh`), which it uses to look up merged pull requests.

## Design Decisions

### Deterministic Git Tree Hash

**Problem**: `git stash create` includes timestamps, making hashes non-deterministic.

**Solution**: Use `git write-tree` against a temporary index:

```bash
# Old approach (non-deterministic - includes timestamps)
git stash create            # Different hash on each run even with same content

# New approach (deterministic - content-based only)
cp -p .git/index "$GIT_DIR/vibe-validate-temp-index-$$"   # -p: keep the index mtime
export GIT_INDEX_FILE="$GIT_DIR/vibe-validate-temp-index-$$"
git add --all --sparse      # Tracked edits + untracked files (--sparse: git 2.34+)
git write-tree              # Content-based hash (no timestamps)
```

`cp -p` matters: git compares each file's mtime with the index's own to decide
which files to re-read, so a copy with a fresh mtime hides an edit made in the
same second as the last index write, at the same size. `--sparse` stages files
outside a sparse-checkout cone; omit it on git older than 2.34. The library
also clears assume-unchanged, and skip-worktree on files that exist on disk, in
the copy, so those files are read too. One exception: with a sparse index
(`index.sparse`), a file on disk inside a directory the index holds as a single
collapsed entry is not read, and keeps the ID the index records.

`--all` is deliberate: `--intent-to-add` records empty placeholders that
`git write-tree` skips, which would drop unstaged modifications from the hash.

**Benefits:**
- Same content always produces same hash
- Enables reliable validation state caching
- Covers tracked and untracked files (ignored paths are excluded by design)
- Your real `.git/index`, HEAD, refs and working tree are never written
- Automatic work protection (hashed files stored as git objects)
- Recoverable snapshots of uncommitted work

### Safe Branch Sync

**Philosophy**: Never auto-merge. Always require manual conflict resolution.

**Why:**
- Preserves visibility of conflicts
- Prevents accidental code overwrites
- Explicit developer control over merges

### Branch Cleanup

**Safety Features:**
- Deletes only branches git lists as merged into the default branch. A squash-
  or rebase-merged branch is not, so it is listed for review instead
- Never deletes `main`, `master`, `develop` or the default branch
- Returns a `recoveryCommand` with each branch, `git branch <name> <SHA>`. It
  works until git prunes the commit, whether or not a reflog names it

## Automatic Work Protection

A valuable side benefit of the deterministic tree hash calculation is automatic work protection.

### Technical Implementation

When `getGitTreeHash()` runs, it:
1. Creates temporary index: `.git/vibe-validate-temp-index-<pid>`
2. Copies current index to temp index, keeping its modification time and
   clearing assume-unchanged / on-disk skip-worktree flags in the copy
3. Runs `git add --all --sparse` in temp index (stages everything; plain
   `--all` on git older than 2.34)
4. Runs `git write-tree` (creates git objects for all files)
5. Deletes temp index (your real index remains untouched)

Step 4 leaves git objects in `.git/objects/` for every file, even though the temp index is deleted. They stay readable through the tree hash until `git gc` prunes them (by default, unreferenced objects older than two weeks).

### What Gets Protected

Every file in your working directory (respecting .gitignore):
- ✅ Staged changes (in git index)
- ✅ Unstaged modifications (tracked files)
- ✅ Untracked files (new files not yet added)

**Not protected** (by design):
- ❌ Files in .gitignore (secrets, credentials, build artifacts)

### Storage and side effects

Git's content-addressable storage deduplicates identical content, so a file that
has not changed between validations costs nothing to re-hash. **New or modified
content does cost something**: each `write-tree` pass writes loose objects into
`.git/objects` for content git has not already stored. They are unreferenced and
`git gc` reclaims them, but the directory grows until it runs. That is the same
trade that makes the recovery examples above possible — the objects are the
snapshot.

Two further effects worth knowing before pointing `getGitTreeSnapshot` at a
repository you did not create:

- `git add --all` runs that repository's configured `filter.*.clean` filters and
  its `post-index-change` hook, as the calling user, honouring `core.hooksPath`.
- Under `core.splitIndex` it writes a `.git/sharedindex.<sha>` into the real git
  directory, which `gc` does not reclaim on the object path.

### Recovery Examples

```bash
# Scenario: Accidentally deleted file that was never committed
$ echo "Important work" > new-feature.ts
$ vv validate  # Tree hash: abc123...
$ rm new-feature.ts  # Oops!

# Recovery:
$ git cat-file -p abc123def:new-feature.ts > new-feature.ts

# Scenario: Want to see file content from 2 hours ago
$ vv history list
12/2/2025, 4:45:22 PM  def4567  main  ✓ PASSED  (6.8s)  suite=default  # Current
12/2/2025, 2:30:15 PM  abc1234  main  ✓ PASSED  (7.1s)  suite=default  # 2 hours ago

$ git cat-file -p abc123def:src/feature.ts  # View old version
```

See [Work Protection Guide](../../docs/work-protection.md) for more examples.

## License

MIT

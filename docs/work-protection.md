# Work protection

Each time `validate`, `pre-commit`, `state`, `snapshot` or `run` hashes your files, git stores a copy of them in its object database. So you can get back a file that you never committed, as it was at the last run. It costs you nothing: git stores a file again only when it has changed.

This is a safety net, not a backup. Commit what you want to keep.

## What is in a snapshot

- All files that git does not ignore, whether staged, modified or untracked.
- Not in it: ignored files such as `.env` and build output, on purpose. Changes inside a submodule are stored in the submodule's own repository.

A snapshot is named by its **tree hash**. It is taken when a run starts, so it exists even when a step fails or you stop the run.

## How long it lasts

Nothing protects a snapshot from git's own cleanup. `git gc`, which git also starts by itself now and then, deletes objects that no commit uses once they are older than two weeks (`gc.pruneExpire`), and `git gc --prune=now` deletes them at once. `vibe-validate history list` can therefore still show a tree hash whose files are gone.

To keep a snapshot, make a commit of it on a branch of its own. This does not touch your files:

```bash
git branch rescue "$(git commit-tree <tree-hash> -p HEAD -m 'snapshot')"
```

Snapshots are local. They are not pushed.

## Getting work back

### 1. Find the snapshot

```bash
vibe-validate history list
```

```
12/28/2026, 1:17:02 AM  8255ab0  main                  ✗ FAILED  (0.4s)  suite=default
12/28/2026, 1:16:59 AM  16e535a  main                  ✓ PASSED  (0.3s)  suite=default
```

The second column is the tree hash. The short form works in the commands below; `history list --yaml` prints the full one. `pre-commit` prints the hash at its start, too.

The list shows runs that executed steps. `vibe-validate snapshot` prints the hash of the files as they are now, so run it before something risky, not after.

### 2. Look before you restore

```bash
git ls-tree -r --name-only 16e535a        # files in the snapshot
git show 16e535a:src/feature.ts           # one file
git diff 16e535a -- src/                  # what changed since
git diff 16e535a 8255ab0                  # two snapshots
```

### 3. Restore

```bash
git restore --source=16e535a -- src/feature.ts    # one file
git restore --source=16e535a -- src/              # a folder
```

This overwrites the files in the working tree. For a folder it also deletes tracked files that the snapshot does not have. Run `vibe-validate snapshot` first, so that you can undo it.

A tree hash is not a commit. `git checkout -b`, `git merge` and `git cherry-pick` do not accept it; make a commit of it as shown above first.

## When it cannot help

- No run happened between the edit and the loss.
- The file was ignored by git.
- Git has already cleaned up the objects: `fatal: not a tree object` or `could not get object info`.

Then try the local history of your editor. For lost commits, use `git reflog`.

## Related documentation

- [Where results are stored](git-validation-tracking.md) - `history` and pruning
- [Caching](caching-internals.md#how-the-content-is-hashed) - how the hash is computed

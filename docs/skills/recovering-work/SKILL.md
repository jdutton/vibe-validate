---
name: recovering-work
description: Use when recovering lost work - deleted file, git restore wiped changes, failed rebase, editor crash, branch switch lost untracked files. Covers vv history, vv snapshot and tree-hash recovery with git cat-file and git checkout.
---

# recovering-work

## When to use

Reach for this skill the moment you think work may be lost:

- Deleted a file and it was never committed
- Ran `git restore .` or `git reset --hard` and wiped unstaged edits
- Switched branches and the untracked scratch file is gone
- A merge or rebase mangled a module
- Editor crashed before you saved
- Need to see what a file looked like yesterday afternoon
- A teammate asks "what did the code look like when that bug appeared?"

Before you panic: if you ran `vv validate`, `vv pre-commit`, or `vv run` recently, the file probably still exists inside git. Act soon: git deletes these objects some time later, by default after about two weeks. This skill explains how to find it and get it back.

## The mental model

Every run of `vv validate`, `vv pre-commit`, or `vv run` computes a deterministic git tree hash over the working directory. Computing that hash has a deliberate side effect: git writes blob and tree objects into `.git/objects/` for every file in the tree - staged, unstaged, and untracked (respecting `.gitignore`). `vv validate` and `vv pre-commit` also record the tree hash, so you can find it later with `vv history`.

Consequences:

- **The snapshot is a real git tree.** Anything git can do with a tree (cat-file, checkout, diff, ls-tree) works against a validation snapshot.
- **Content-addressable storage means zero overhead for unchanged files.** Running validation a hundred times costs almost no disk space if nothing changed.
- **Snapshots are not permanent.** Nothing keeps the objects alive unless a commit has the same content. `git gc`, which git also starts by itself, deletes such objects once they are older than `gc.pruneExpire` (two weeks by default). `git gc --prune=now` deletes them at once. The entry in `vv history` stays, but its files are gone.
- **To keep a snapshot, give it a commit:** `git branch rescue $(git commit-tree <tree-hash> -m "rescue")`. Do this first when the work matters.
- **What is NOT captured:** files matched by `.gitignore` (secrets, build artifacts, `node_modules`, `.env`). This is intentional security behavior, not a bug.

Rule of thumb: *if you validated in the last few days, what was in your working tree then is not lost.*

For the caching side of this mechanism — why tree hashes exist in the first place, how locking coordinates concurrent runs — see vibe-validate:caching-and-locking. This skill assumes the snapshot exists and focuses on getting files back out.

## Find the snapshot

### `vv history` — list recent validation snapshots

```
vv history list
vv history list --limit 20
vv history list --yaml       # machine-readable
```

Each row shows a timestamp, the short tree hash, the branch, the verdict, the duration and the suite. git and `vv history show` accept the short hash. Scan for the most recent validation from *before* the loss event. For a deletion that happened five minutes ago, `--limit 5` is usually enough. For something from yesterday, use the YAML output, which has the timestamps in UTC; the table shows dates in the format of your locale:

```
vv history list --limit 100 --yaml | grep -B3 "timestamp: 2026-04-19"
```

To inspect a specific snapshot in detail:

```
vv history show <tree-hash>
vv history show <tree-hash> --yaml
```

### `vv snapshot` — current worktree snapshot with recovery hints

When you just ran validation and want the most recent tree hash without scrolling, `vv snapshot` prints the current snapshot identifier along with ready-to-paste recovery commands. This is the fastest path after "I validated, then I did something bad."

## Recover files

Once you have a tree hash, everything is plain git. `<tree-hash>` below is the value from `vv history` or `vv snapshot`.

### Inspect a file without writing it

```
git cat-file -p <tree-hash>:path/to/file.ts | less
git cat-file -p <tree-hash>:path/to/file.ts > /tmp/preview.ts
```

This is safe — nothing in your worktree changes. Use it to confirm you picked the right snapshot before overwriting anything.

### Recover one file

```
git cat-file -p <tree-hash>:path/to/file.ts > path/to/file.ts
```

If you are not sure which version is better, back up first:

```
mv path/to/file.ts path/to/file.ts.current
git cat-file -p <tree-hash>:path/to/file.ts > path/to/file.ts
```

### Recover a directory (or the whole tree)

```
git checkout <tree-hash> -- src/
git checkout <tree-hash> -- src/ test/
git checkout <tree-hash> -- .
```

Unlike `git cat-file`, `git checkout` writes directly into your worktree — review with `git status` afterwards.

### List what is inside a snapshot

```
git ls-tree -r <tree-hash>
git ls-tree -r <tree-hash> src/
git ls-tree -r <tree-hash> | grep important-test
```

### Compare two snapshots (or snapshot vs. current)

```
git diff <old-tree-hash> <new-tree-hash>
git diff --name-status <old-tree-hash> <new-tree-hash>
git diff <tree-hash> HEAD
git diff <tree-hash>:path/to/file.ts path/to/file.ts
```

## Recovery scenarios

**Scenario: `git restore .` wiped three hours of unstaged edits.**
Run `vv history list --limit 1`, take the tree hash, then `git cat-file -p <tree-hash>:path/to/file.ts > path/to/file.ts` for each file, or `git checkout <tree-hash> -- .` if every unstaged change was good.

**Scenario: Deleted an untracked file that was never committed.**
Standard git can't help (no commit references it), but if you validated while it existed it's in a tree hash. `git ls-tree -r <tree-hash> | grep <filename>` confirms it's there, then `git cat-file -p <tree-hash>:<path> > <path>` restores it.

**Scenario: `git reset --hard HEAD` blew away uncommitted work.**
Same pattern as the first scenario. `git reflog` won't help — it tracks commits, not working-tree state. Validation snapshots do.

**Scenario: Bad find-and-replace, noticed 30 minutes later.**
`vv history list --limit 10` to find a validation from before the botched replace. `git diff <old> <new>` to confirm. Then selectively restore files with `git checkout <old-tree-hash> -- src/affected.ts` or the whole directory.

**Scenario: Merge/rebase went sideways, want to see the pre-operation state.**
If you validated before the merge, you have a full pre-merge tree. `git checkout <pre-merge-tree-hash> -- .` restores the worktree; or look at it on a branch of its own: `git switch -c investigate $(git commit-tree <pre-merge-tree-hash> -p HEAD -m "pre-merge state")`.

**Scenario: "What did `src/module.ts` look like yesterday afternoon?"**
`vv history list --limit 100 --yaml | grep -B3 "timestamp: 2026-04-19"` to find candidates, then `git cat-file -p <tree-hash>:src/module.ts > /tmp/module-yesterday.ts` to read it without touching the current file.

**Scenario: Teammate asks about exact code state.**
The tree hash alone is enough only if they have the same content already. Otherwise make a commit of the snapshot (see "To keep a snapshot" above) and push that branch: results and snapshots are local to your clone.

## What is NOT recoverable this way

Be honest about the limits so you don't burn time looking for something that was never captured:

- **Files matched by `.gitignore`.** `.env`, `node_modules/`, `dist/`, secrets — all intentionally excluded. If you lost a `.env`, recovery has to come from a password manager, a teammate, or OS-level tooling.
- **Changes made after the most recent validation.** If you edited for ten minutes *after* your last `vv validate` and then deleted the edits, those ten minutes were never snapshotted. Try editor local history (VS Code Timeline, IntelliJ Local History) or OS file-recovery tools.
- **Work from a repository where you never ran validation.** No validation, no snapshots. `git reflog` and commit history are your only fallbacks.
- **Snapshots that git has pruned.** See "Snapshots are not permanent" above.
- **Entries removed with `vv history prune`.** The files may still exist until `git gc` removes them, but you no longer have the list to find them. `git fsck --unreachable` lists such objects without names or dates.
- **Runs that were killed.** The snapshot may exist without an entry in `vv history`.

A note on temp files: `vv cleanup-temp` removes per-run scratch output under the system temp directory. It does **not** touch recorded results or git objects, so it has no effect on snapshots.

## Troubleshooting

**`fatal: Not a valid object name <tree-hash>`** - the hash was mistyped, you are in a different clone, or git has pruned the snapshot. Copy it again from `vv history list`. If that hash fails too, the snapshot is gone.

**`vv history list` shows nothing** — no validation has run in this clone, or the entries were pruned. Entries are not pushed or fetched, so a fresh clone starts empty. After an upgrade from 0.20 to 0.21 the list starts empty too.

**The snapshot exists but your file isn't in it** — the file may have been in `.gitignore` at the time, or it may have been deleted before the validation that you selected. Try an earlier snapshot and use `git ls-tree -r <tree-hash> | grep <filename>` to confirm.

## See also

- vibe-validate:vv-validate-dev-loop — the day-to-day loop where snapshots get produced as a side effect
- vibe-validate:caching-and-locking — the mechanism that creates tree hashes and why they are deterministic
- vibe-validate:vv-watch-pr - for failures that happened in CI rather than here

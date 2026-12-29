# Where results are stored

vibe-validate records which steps passed or failed for which content. This page describes that record: where it is, how to read it and how to remove it. For how a recorded pass is used, see [Caching](caching-internals.md).

## The ledger

Every run that executes a step appends one record to the git ref `refs/vibe-validate/ledger`. A record belongs to a **tree hash**: git's hash of all files in the working tree as they were when the run started, untracked files included and ignored files left out. When only line endings change and git normalises them (`core.autocrlf`, or `text` in `.gitattributes`), the hash stays the same. It holds, for each step, how the step ended and what identifies it, and the runtime, suite, branch, commit and time of the run.

- **It is local.** `git push`, `git fetch` and `git clone` do not transfer it. Every clone and every CI job builds its own. The exception is `git push --mirror`: it pushes every ref, this one with the extracted errors and branch names in it.
- **All worktrees of a clone share it.** A step that passed in one worktree counts in another one with the same content.
- **Records are only appended.** Several runs can write at the same time without losing each other's records.
- **Errors are included.** The errors extracted from a failed step are stored with it. Variable names from `validation.cacheEnv` are stored, their values never.

The format is not meant to be read directly. Use the commands below, or [`@vibe-validate/history`](../packages/history/README.md) from code.

## Reading it

```bash
vibe-validate state                      # what is recorded for the current content, per suite
vibe-validate history list               # one line per run, newest first
vibe-validate history list --branch main --limit 5
vibe-validate history show               # the runs of the current content
vibe-validate history show 16e535a       # the runs of another tree hash; an abbreviation will do
vibe-validate history health             # how much is stored
```

```
12/28/2026, 1:16:59 AM  16e535a  main                  ✓ PASSED  (0.3s)  suite=default
12/28/2026, 1:16:58 AM  16e535a  main                  ✓ PASSED  (0.2s)  suite=commit
```

Add `--yaml` to `list` or `show` to read them from a script.

## Removing it

Nothing breaks when records are gone: the steps run again.

```bash
vibe-validate history prune                       # records older than 90 days
vibe-validate history prune --older-than 30
vibe-validate history prune --tree <tree-hash>    # one tree, with the full hash
vibe-validate history prune --all                 # the whole ledger
vibe-validate history prune --run                 # the cache of `vibe-validate run`
```

Add `--dry-run` to see what a command would remove.

## The cache of `vibe-validate run`

Results of [`vibe-validate run`](commands/run.md) are kept apart, as git notes under `refs/notes/vibe-validate/run/<tree hash>/<key>`. They are local too. `history prune --all` leaves them alone; `history prune --run` removes them. `history list --run` lists them.

## Related documentation

- [Work protection](work-protection.md) - restore files from a tree hash
- [CLI reference](skills/vibe-validate/cli-reference.md)

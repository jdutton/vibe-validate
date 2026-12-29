# Caching

vibe-validate records which steps passed for which content of the working tree and on which runtime. It skips a step only when a pass of the same step, on the same content and runtime, is recorded. A failure is never replayed: the step runs again.

A pass of a step counts for every [suite](skills/setting-up-projects/configuration-reference.md) that contains the step. So when `pre-commit` ran the commit suite, `validate` runs only the remaining steps.

## What a pass depends on

| | A pass is no longer used when |
|---|---|
| **Content** | any file that git does not ignore is changed, added, renamed or deleted, whether staged or not. This includes the content of submodules |
| **Step** | its name, `command`, `cwd`, `env` or `continueOnError` changes |
| **Runtime** | the platform, architecture, C library or the version of Node.js or Bun that runs vibe-validate changes, or the value of a variable in `validation.cacheEnv` (by default `CI` and `NODE_ENV`) |

The versions of other tools do not matter, and that includes Bun when Node.js runs vibe-validate and only your steps use Bun. After updating such a tool without changing a file, run `validate --force` once.

What does not matter either: the time, the branch, whether the content is committed, and the step's `timeout`, `description`, `suites` and `needs`.

The key is the content of the whole repository, not of one package. Any change means that every step runs again. Use a build tool with its own cache, such as Turborepo, below vibe-validate to skip unaffected packages.

### What it cannot see

A step can depend on something outside the key: an ignored file such as `.env` or a build output, a database, or a global tool. A change there does not undo a recorded pass. Run the steps again with `--force`, or, for an environment variable, add its name to `validation.cacheEnv`.

## When a pass is not recorded

The steps still run and the verdict still counts, but the next run cannot use it. The last line of the output gives the reason:

- files changed during the run, for example because a step writes to a file that git does not ignore
- the run did not hold the lock: `--no-lock`, or another run held it for too long (see [Locking](locking-configuration.md))
- the state of a submodule could not be determined
- an earlier step that the step depends on did not pass (see [`needs`](skills/setting-up-projects/configuration-reference.md#needs)); passes of other steps are recorded
- the folder is not in a git repository

Failures are recorded in all cases but the last.

## Controlling it

```bash
vibe-validate validate --check          # ask only, run nothing
vibe-validate state                     # the same answer in detail, for every suite
vibe-validate validate --force          # run every step, whatever is recorded
VV_FORCE_EXECUTION=1 git commit         # the same for a commit hook, which takes no options
```

`--check` exits with `0` when every step has a pass, `1` when a failure is recorded, and `2` when at least one step has no usable record.

`validate` alone already runs only what has no pass, so after a failure there is nothing to clear. `--retry-failed` does the same and says so when nothing is left to retry.

## A step always runs again

1. Read the last line of the run. If it says that passes were not recorded because the tree changed, it names the files. Add generated files to `.gitignore`, or let the step write elsewhere.
2. Run `vibe-validate state`. The `reason` of a step says what is different, for example another Node.js version.
3. Run `git status`. An untracked file is part of the content; an ignored one is not.
4. Run `vibe-validate doctor`. It reports submodules whose state cannot be determined.

`git write-tree` does not print the hash vibe-validate uses, because it covers only what is staged. `vibe-validate snapshot` prints the right one.

## How the content is hashed

vibe-validate copies the git index, stages all changes and untracked files into that copy, and lets git compute the hash of the resulting tree. Your real index is never changed. Files marked `assume-unchanged` or `skip-worktree` are read too, when they are on disk. Submodules are hashed in the same way and are part of the key.

The files staged into the copy become objects in the git database, which is why a tree hash can also bring back lost work. See [Work protection](work-protection.md).

## Related documentation

- [Where results are stored](git-validation-tracking.md) - the ledger, `history` and pruning
- [`vibe-validate run`](commands/run.md) - the cache for single commands
- [Troubleshooting](troubleshooting.md)

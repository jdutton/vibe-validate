---
name: caching-and-locking
description: Use when a vibe-validate step ran again or was skipped
  unexpectedly, a run reports NOT VERIFIED, or two runs collide on the lock.
  Covers what a recorded pass is keyed on, lock scopes, --no-wait, --no-lock and
  cleanup-temp.
---

# caching-and-locking

## When to use

- A step ran again when you expected it to be skipped, or was skipped when you expected it to run.
- A run waits for another run, or ends with `NOT VERIFIED`.
- You are choosing `locking.concurrencyScope` for a project with fixed ports or a shared database.
- You are writing a background hook that must not wait.
- You want to free the space of old output files.

For the daily validate and fix loop, see `vibe-validate:vv-validate-dev-loop`. For the configuration keys, see `vibe-validate:setting-up-projects`.

This page describes 0.21. On 0.20 the unit is the whole run instead of the step: results are git notes, there are no suites, and `--no-wait` has another exit code (noted below). `vv --version` tells you which one you have.

## How results are reused

vv records which steps passed, for which content and on which runtime. A step is skipped only when a pass of the same step, for the same content and the same runtime, is recorded. Everything else runs.

A recorded pass counts when all three match:

| Part | What it is |
|------|------------|
| Content | The git tree hash of the working tree: tracked files plus untracked files that are not ignored. Timestamps and branch names do not matter, nor do line endings where git normalises them (`core.autocrlf` or `text` in `.gitattributes`). Submodule contents count. |
| Step | Its name, command, working directory, `env` and `continueOnError`. Changing `timeout`, `description`, `needs`, `suites` or the phase does not make a recorded pass useless, but editing the config file changes the content. |
| Runtime | Version of the Node.js or Bun that runs vv, operating system, CPU architecture, C library, and the value of each variable in `validation.cacheEnv` (default `CI` and `NODE_ENV`). |

Versions of other tools are not part of it, Bun included when only the steps use it. After updating one without changing a file, run `vv validate --force` once.

What follows from this:

- **A failure is never replayed.** The failed step runs again on the next run; the steps that passed are skipped. No flag is needed. (A step with `continueOnError` is the exception: its failure does not change the verdict, so it is not run again for the same content.)
- **Suites share passes.** A suite is a named selection of steps. A step that passed in the `commit` suite is skipped when `default` contains it too.
- **A step that passed can run again because of another one.** If a step has to run, the steps it depends on run first and the steps that depend on it run after it, even with a recorded pass, because vv records results and not files such as `dist/`, which may come from other content or be missing in a new worktree. `needs: [build]` on a step means exactly those steps, `needs: []` means none. Without `needs`, vv does not know, and counts every step of the suite before it: earlier phases, and in a phase that is not parallel the earlier steps of the same phase.
- **Going back to earlier content is free.** Switch branches, revert or commit: if the files are the same, the passes still count.
- **A step that did not run is never reported as passed.** A run ends as `PASSED`, `FAILED` or `NOT VERIFIED`. The last one means that vv has no answer.

Results live in one git ref, `refs/vibe-validate/ledger`. It is local to the clone and shared by its worktrees. It is not pushed or fetched, so CI and your colleagues have their own. Only `git push --mirror` sends it along, with the extracted errors and branch names in it.

## Read what happened

```bash
vv validate           # says per step: CACHED, PASSED, FAILED, and why a step had to run
vv validate --check   # asks only, runs nothing
vv state              # the recorded answer for the current files, as YAML
vv history list       # recent runs
```

The verdict line sums it up:

```
PASSED suite=default tree=dac2d86c0b49 node=v24.21.0 (1 executed, 2 cached)
```

`vv validate --check` exits 0 when every step of the suite has a recorded pass, 1 when a failure is recorded, and 2 when there is no answer yet.

## A step ran again

vv prints the reason above the steps, for example `never ran: Unit tests` or `recorded failure in run <id>: Unit tests`. Common causes:

- **The files changed.** Look at `git status --short`. A generated file that is not ignored (`coverage/`, `.tsbuildinfo`, `.DS_Store`, build output) changes the content each time. Add it to `.gitignore`.
- **The step failed last time.** It always runs again.
- **A step that has to run depends on it, or it depends on that step.** Without `needs`, this applies to every step before and after the one that has to run; vv then says `run again, because ...` and names the steps on which to declare `needs`.
- **It passed only in a suite without a step whose output it may read.** vv says `passed only in a run without <step>`. Name that step in `needs`, or declare `needs: []`.
- **The runtime changed.** Another Node version, or `CI` set in one shell and not in the other.
- **The pass was not recorded.** vv says so when it happens. It records no pass when the files changed during the run, when the run did not hold the lock (`--no-lock`, or the wait ran out), when it could not read the state of a submodule, for a step when an earlier step it depends on did not pass, or outside a git repository.
- **`--force` was given.** It runs every step, recorded or not.

If a step changes files that are not ignored, the passes of that run are not recorded, because the content at the end is not the content that was tested. Ignore the files or write them elsewhere.

## A step was skipped but should have run

The key covers files and runtime only. A step whose result depends on anything else can have a pass that is out of date:

- **An ignored file** such as `.env`, or `node_modules` after a manual change.
- **An environment variable.** Add its name to `validation.cacheEnv`. Your list replaces the default, so keep `CI` and `NODE_ENV` in it. Never list a secret.
- **The network, a database, the clock or a tool installed on the machine.**

Run `vv validate --force` once. If a step now fails, that failure replaces the old pass. Then remove the hidden dependency; do not make `--force` a habit.

## Locking

One validation runs at a time per lock scope, so that two runs do not fight over build output, ports or databases. A second run waits up to 300 seconds. When the first one finishes, the second asks for the recorded passes again, so for the same content it usually has nothing left to run. A run that has nothing to execute does not wait at all.

| `locking.concurrencyScope` | One run at a time per | Use when |
|----------------------------|-----------------------|----------|
| `directory` (default) | working directory | Worktrees can validate in parallel |
| `project` | project, across worktrees and clones | Steps use fixed ports or a shared database |

<!-- config:partial -->
```yaml
locking:
  concurrencyScope: project
  projectId: my-app   # optional: default is the repository name from the git remote, then the package.json name
```

### Flags

| Flag | Effect |
|------|--------|
| `--wait-timeout <seconds>` | How long to wait. When the time is over, vv runs without the lock and records no pass. `0` tries once. |
| `--no-wait` | Do not wait. If another run holds the lock, end with `NOT VERIFIED` and exit code 3. On 0.20 the exit code is 0. |
| `--no-lock` | Do not take the lock. The steps run, but no pass is recorded. |

To switch locking off for a project whose steps never disturb each other, set `locking.enabled: false`. Its passes are recorded as usual.

### Background hooks

A hook that must never make somebody wait uses `--no-wait`. Exit code 3 then means "another run is busy, nothing was verified". Let that through only where the check is a convenience:

```bash
rc=0
npx vibe-validate validate --no-wait || rc=$?
[ "$rc" -eq 3 ] && exit 0   # busy: not verified, do not block
exit "$rc"
```

Do not do this in a gate that others rely on, such as CI.

### Lock files

They are in a private folder of your user under the system temp directory (`vibe-validate-<uid>/locks`). A running validation refreshes its lock. The lock of a process that died is taken over automatically after about a minute, so there is nothing to delete by hand. Two processes with different `TMPDIR` values do not see each other's locks.

## Free space

vv keeps the full output of commands in the same private temp folder. `cleanup-temp` deletes that of `vv run` (folder `runs`) and of validation steps (folder `steps`), except for a validation that is still going on:

```bash
vv cleanup-temp --dry-run         # show what would go
vv cleanup-temp                   # older than 7 days
vv cleanup-temp --older-than 30
vv cleanup-temp --all
```

With `VV_TEMP_DIR` set, it cleans the two folders there. It never touches recorded results. To remove recorded results, use `vv history prune`, with `--dry-run` first. The affected steps then run again, and the entries are gone from `vv history`, which you may want for `vibe-validate:recovering-work`.

## Problems

| You see | Do this |
|---------|---------|
| Every run executes every step | Compare the `tree=` value of two runs without an edit between them. If it differs, a step or tool writes files that are not ignored: `git status --short` shows them. If it is the same, read the reason vv prints. |
| `NOT VERIFIED`, exit code 3 | Another run holds the lock and you passed `--no-wait`. Wait for it, or drop the flag. |
| `NOT VERIFIED`, exit code 2 | `--check` found no answer. Run `vv validate`. |
| Worktrees wait for each other | `concurrencyScope` is `project`. Use `directory` if the steps share nothing. |
| A run waits, and you do not know for what | The message names the process id and start time of the run that holds the lock. |
| The ledger or the lock folder is reported as unusable | Run `vv doctor`; it names the cause and the fix. |

## See also

- `vibe-validate:vv-validate-dev-loop` for the daily loop.
- `vibe-validate:setting-up-projects` for suites, `cacheEnv` and `locking`. The full list of keys is in its `configuration-reference.md`.
- `vibe-validate:recovering-work` for getting files back from an earlier run.
- How recorded results are stored: https://github.com/jdutton/vibe-validate/blob/main/docs/git-validation-tracking.md

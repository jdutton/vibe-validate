---
name: vv-validate-dev-loop
description: Use when running validation during day-to-day coding - vv validate, vv pre-commit, vv state, vv run. Covers the edit, validate, fix loop, reading extracted errors, suites, and wrapping single commands.
---

# vv-validate-dev-loop

## When to use

Use this skill for the daily loop: edit, validate, read the errors, fix, validate again. It covers `vv validate`, `vv pre-commit`, `vv state`, `vv run` and `vv sync-check`.

vibe-validate gives you **confidence checkpoints**, not mandatory gates. Where a checkpoint goes is the project's choice: a pre-commit hook, a pre-push hook, a command an agent runs after each change, CI, or several of these.

## The loop

1. Edit.
2. `vv validate`
3. Passed: go on. Failed: read the errors. They are in the output, and `vv state` shows them again without running anything.
4. Fix them and go back to 2, until it passes.

Two rules:

- **Do not run validation again just to see the errors.** Use `vv state`.
- **After a fix, run validation again before you call the change done.** The fix may have broken another step.

vv skips a step only when it already passed for exactly these files, so running it twice costs almost nothing. After an edit the files are different and all steps run. After a failure without an edit, the failed steps run again, with the steps they `needs`, and the other passed ones are skipped. More in `vibe-validate:caching-and-locking`.

## `vv validate`

Runs the steps from `vibe-validate.config.yaml`.

```bash
vv validate                   # the default suite
vv validate --suite commit    # another suite of the project
vv validate --check           # runs nothing; says whether these files already passed
vv validate --force           # runs every step, also those with a recorded pass
vv validate --yaml            # result as YAML on stdout
```

- **`--suite`**: a suite is a named selection of steps, such as a quick one for commits. See `validation.suites` in the config. While you iterate, use the small one; run the larger one before you hand over. Steps that passed in one are skipped in the other. Not on 0.20.
- **`--force`**: when a step depends on something outside the files, such as a database. For a flaky step you do not need it.
- **`--retry-failed`**: on 0.21 the same as plain `vv validate`, which always repeats failed steps. On 0.20 you need this flag to repeat a failure without an edit.

The last line gives the verdict:

```
PASSED suite=default tree=dac2d86c0b49 node=v24.21.0 (1 executed, 2 cached)
```

`FAILED` means that a step failed. `NOT VERIFIED` means that vv has no answer, for example because another run was busy: it is **not** a pass. A step that did not run is never reported as passed.

| Exit code | Meaning |
|-----------|---------|
| 0 | Passed |
| 1 | Failed, or could not run (such as a config error) |
| 2 | Only with `--check`: no answer yet. On 0.20: 1 |
| 3 | Only with `--no-wait`: another run is busy, not verified. On 0.20: 0 |

## `vv state`

Shows the recorded answer for the current files, as YAML. It runs nothing.

```bash
vv state
vv state --suite commit
```

Shortened example after a failure:

```yaml
passed: false
verdict: failed
suite: default
summary: TypeScript failed
failedStep: TypeScript
phases:
  - name: Checks
    passed: false
    steps:
      - name: TypeScript
        outcome: failed
        extraction:
          summary: 1 type error(s), 0 warning(s)
          totalErrors: 1
          errors:
            - file: src/feature.ts
              line: 42
              column: 5
              code: TS2322
              message: "Type 'string' is not assignable to type 'number'"
```

- If you edited since the last run, there is no result for the new files, and `vv state` says so. Run `vv validate`.
- Ignore steps with `stoppedByFailFast: true`: they were stopped because another step failed.
- It exits 0 also for a failure. In a script, use `vv validate --check`.

## `vv pre-commit`

What a git pre-commit hook runs. It takes the suite from `hooks.preCommit.suite`, and does this before the steps:

- Refuses partially staged files, because vv checks the whole file and git would commit a part.
- Tells you when the branch is behind the main branch or its own remote branch. This is a notice; the project can turn it into a block.
- Scans the staged files for secrets, if the project enabled it.
- Checks that the lock file matches `package.json`, if steps have to run.

```bash
vv pre-commit
```

Its suite may be smaller than what CI runs. The output says which steps were not part of the check. Use `vv validate` for those.

**Never use `git commit --no-verify` to get past a failure.** It skips the secret scan as well.

To bring a branch up to date: `git fetch origin`, then `git merge origin/main` or `git rebase origin/main`.

## `vv run <command>`

Runs one command and prints a short YAML result with the extracted errors instead of the full output.

```bash
vv run npx vitest path/to/foo.test.ts
vv run npx tsc --noEmit
vv run "npm test | tee out.txt"        # quote anything meant for the shell
vv run --cwd packages/core npm test    # options come before the command
```

```yaml
exitCode: 1
extraction:
  totalErrors: 1
  errors:
    - file: foo.test.ts
      line: 42
      message: "Expected 5 to equal 6"
  summary: "1 test failure"
```

The exit code is that of the command. If the command passed before for the same files, vv answers from that (`isCachedResult: true`); a failure always runs again. `--force` runs it anyway, `--check` only looks.

Good for tests, lint, type checks and builds. Not for watch modes, interactive commands, `vv validate` itself, or output you want to read in full. These results are separate from those of `vv validate`.

## `vv sync-check`

Says whether the branch is behind the main branch. Exits 1 if it is.

## For AI agents

- Report a result only from a verdict line or exit code you have seen. `NOT VERIFIED` is not a pass.
- Say which suite passed when it was not `default`.
- If the repository documents its own command, such as `npm run validate`, use that.
- `vv` and `vibe-validate` are the same program. Without an installed command: `npx vibe-validate validate`, `pnpm exec vv validate`, `bunx vibe-validate validate`.

## Common situations

| Situation | Do this |
|-----------|---------|
| Every run executes all steps, without an edit | A generated file changes the content each time. `vibe-validate:caching-and-locking` |
| It waits for another validation | Normal: one at a time per folder. `vibe-validate:caching-and-locking` |
| A step fails, then passes without an edit | It is flaky, and vv warns about it. Find the cause |
| A step fails with `totalErrors: 0` | `vibe-validate:authoring-extractors` |
| Passes here, fails in CI | `vibe-validate:vv-watch-pr` |
| You lost files that were validated | `vibe-validate:recovering-work` |
| You want other steps or suites | `vibe-validate:setting-up-projects` |

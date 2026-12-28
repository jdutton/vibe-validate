# Migrating to vibe-validate 0.21

0.21 changes what a pass means. vibe-validate used to remember the result of a whole run. It now records which steps passed, for which content of the working tree and on which runtime. A step is skipped only when that same step already passed on the same content and runtime, and a recorded failure is never replayed as the answer.

That closes several cases in which older versions reported a pass for code that nothing had checked. The [changelog](../CHANGELOG.md) lists them.

## What to do

Work through these in order. Most projects need only the first.

### 1. Update, and expect one full run

If no step in your configuration has `runScope`, it keeps working as it is. Results of older versions are not read, so every step runs once more in each clone.

Update everyone who shares a clone, and any global installation, at about the same time. 0.20 and 0.21 use different lock files, so they do not wait for each other.

Then run:

```bash
npx vibe-validate doctor
```

Consider declaring `needs` on your steps. Only steps without a pass run now, but vibe-validate stores results and not build output, so a step must not run on a `dist/` that other content left there. As long as steps do not say what they need, the steps before and after one that has to run also run again. That is safe and slow. `needs: [build]` runs only the build again, and `needs: []`, for example on lint, nothing. See [`needs`](skills/setting-up-projects/configuration-reference.md#needs).

### 2. Replace `runScope` with suites

A configuration with `runScope` no longer loads. The error names the steps and shows the [recipes below](#replacing-runscope).

### 3. Pass `--suite` in CI, if CI ran other steps than your machine

vibe-validate no longer looks at the `CI` variable to choose steps. A CI job that should run more than the `default` suite has to say so:

```bash
npm run validate -- --suite full   # npm needs the --
pnpm validate --suite full         # pnpm, yarn and bun do not
```

If `generate-workflow` made your workflow, set `ci.suite` and run `npx vibe-validate generate-workflow` again.

`CI` still matters in one way: a pass is valid only for the values of `CI` and `NODE_ENV` it was recorded with. A script that runs `CI=1 vibe-validate validate` to change how a test runner behaves therefore records passes that a plain local run cannot use. Set the variable on the step instead:

<!-- config:partial -->
```yaml
validation:
  phases:
    - name: Tests
      steps:
        - name: unit tests
          command: npm test
          env: { CI: "1" }
```

### 4. Check every hook that uses `--no-wait`

`validate --no-wait` now exits `3` when steps still have to run and another run holds the lock. It used to exit `0`, although nothing had been checked.

A hook that is a gate should wait, so drop the option:

```bash
npx vibe-validate validate
```

A background hook that should do nothing while another run is busy can let `3` through and keep every other failure:

```bash
rc=0
npx vibe-validate validate --no-wait || rc=$?
[ "$rc" -eq 3 ] && exit 0
exit "$rc"
```

### 5. Check scripts that read exit codes, YAML or git notes

| Your script | Before | Now |
|---|---|---|
| Reads the exit code of `validate --check` | `1` when nothing was recorded | `2` when nothing answers for this content, `1` only for a recorded failure |
| Runs `validate --no-wait` | `0` when another run held the lock | `3`, see above |
| Starts a command with `vibe-validate run` | `0` when a signal ended the command, for example when it ran out of memory | `128` plus the signal number |
| Reads the steps in `--yaml` output | Every step has `command`, `exitCode` and `passed` | Only steps that ran have them. Read `provenance` (`executed`, `cached`, `not-run`, `uncovered`) and `outcome` |
| Looks for failed steps with `passed: false` | Also matched steps that fail-fast had stopped | Take steps whose `outcome` is `failed`, `killed` or `timed-out` |
| Decides from `passed` in the result | Passed or failed | Also read `verdict`: `passed`, `failed` or `not-verified` |
| Reads `state --yaml --verbose` | Summary and YAML both on stdout | YAML on stdout, summary on stderr |
| Reads `result.summary` in `history list --yaml` | Present | Gone; read `verdict` |
| Reads the exit code of `doctor --yaml` | `0` even when a check failed | `1` when a check failed, as without `--yaml` |
| Passes an unknown option to `vibe-validate run`, or no command | Usage and `0`, nothing ran | An error and `1`. Options after the command still belong to the command |
| Reads `doctor --yaml` | A skipped check had `passed: true` | `passed: false` and `skipped: true` |
| Calls `history prune --older-than 90d` | Accepted | Refused; write `90` |
| Reads `refs/notes/vibe-validate/validate` | Holds the history | Not written any more; use `vibe-validate history` or `state --yaml` |

## Replacing `runScope`

A suite is a named selection of steps. A step without `suites` belongs to `default`, the suite that runs when you name none. A step with `suites` belongs to exactly those suites and to every suite that includes them. `optIn: true` marks a suite whose steps `default` leaves out on purpose. `hooks.preCommit.suite` is required as soon as you declare suites.

Pick the recipe that does what `runScope` did for you and put your own steps in it.

<!-- config:example -->
```yaml
# Recipe 1, replaces runScope: ci. CI-only steps get suites: [full]; all others stay untagged.
# Selects default = lint, unit tests; full = those plus private feed audit.
# ci.suite feeds generate-workflow and doctor only; a hand-written CI job runs: vv validate --suite full
validation:
  suites: { default: {}, full: { includes: [default], optIn: true } }
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint }
        - { name: unit tests, command: npm test }
        - { name: private feed audit, command: npm run audit:private, suites: [full] }
hooks: { preCommit: { suite: default } }
ci: { suite: full }
```

<!-- config:example -->
```yaml
# Recipe 2, replaces runScope: local. Steps that ran everywhere get suites: [shared]; local-only steps
# stay untagged; optional CI-only steps get suites: [full].
# Selects default = lint, unit tests, local e2e; full = lint, unit tests, private feed audit.
validation:
  suites: { shared: {}, default: { includes: [shared] }, full: { includes: [shared], optIn: true } }
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint, suites: [shared] }
        - { name: unit tests, command: npm test, suites: [shared] }
        - { name: local e2e, command: npm run e2e:local }
        - { name: private feed audit, command: npm run audit:private, suites: [full] }
hooks: { preCommit: { suite: default } }
ci: { suite: full }
```

The third recipe is not a replacement. It shows what suites add: a small set of checks for each commit, and everything else in `default`. Steps that passed for the commit are not run again, except those that a step still to run depends on, here `build`.

<!-- config:example -->
```yaml
# Recipe 3, two tiers: the commit set is tagged commit; the rest runs in default, locally and in CI.
# Selects commit = build, typecheck, lint, duplication, unit tests; default = all eight.
validation:
  suites: { commit: {}, default: { includes: [commit] } }
  phases:
    - name: Build
      steps:
        - { name: build, command: pnpm build, suites: [commit] }
    - name: Checks
      parallel: true
      steps:
        - { name: typecheck, command: pnpm typecheck, suites: [commit], needs: [build] }
        - { name: lint, command: pnpm lint, suites: [commit] }
        - { name: duplication, command: pnpm duplication-check, suites: [commit] }
        - { name: unit tests, command: pnpm test:unit, suites: [commit], needs: [build] }
        - { name: knip, command: pnpm knip }
        - { name: repo structure, command: pnpm validate-structure }
        - { name: integration, command: pnpm test:integration, needs: [build] }
hooks: { preCommit: { suite: commit } }
ci: { suite: default }
```

The [configuration reference](skills/setting-up-projects/configuration-reference.md) describes every key.

## Other changes you may notice

### Configuration

- `validation.failFast: false`, `continueOnError` and `timeout` now do what they say. A step that exceeds its `timeout`, or that of its phase, is stopped and fails. There is no default timeout.
- Two steps with the same name are an error, and so is a step name that starts with `vv:`.
- All mistakes in a configuration are reported at once.
- `validation.cacheEnv` lists the environment variables whose values a pass depends on. The default is `[CI, NODE_ENV]`, and a list of your own replaces it. Only the names are stored, never the values.

### Validating

- A pass is valid only for the exact Node.js version, Bun version, platform and architecture it was recorded with. After a Node.js update, everything runs once more.
- A step that did not run is never reported as passed. The last line of a run says `PASSED`, `FAILED` or `NOT VERIFIED`, and why passes were not recorded.
- No pass is recorded when files changed during the run, with `--no-lock`, when the wait for another run took too long, or for a step when one it depends on did not pass. Failures are recorded.
- Commands refuse options and arguments they do not know. Only `pre-commit` still accepts extra arguments, because hook managers append file names to it. In npm scripts, options need the `--` shown above.
- Ctrl-C, SIGTERM and a closed terminal stop the running steps. vibe-validate then exits with `130`, `143` or `129`.

### Committing

- `pre-commit` waits up to 300 seconds for another run, as `validate` does. It used to wait 30.
- The dependency lock check of `pre-commit` is skipped in a repository that has no `package.json`, or no lock file and no dependencies. It used to fail there. A command set in `ci.dependencyLockCheck.command` runs in every repository.
- `pre-commit` runs the suite in `hooks.preCommit.suite`. It prints "Safe to commit." only when that suite passed and git would commit exactly the content that was checked. Stage your changes first. A missing "Safe to commit." does not change the exit code.
- Secret scanning covers staged files that it used to miss, for instance files above a configuration in a subfolder. A commit is refused when no scanner can read a staged file. See [secret scanning](secret-scanning.md).

### Files and storage

- Locks and saved output moved to a folder of your own, `vibe-validate-<user id>` in the system's temp folder, which other users cannot read. You can delete the old folders `vibe-validate` and `.vibe-validate` there. See [output files](vv-temp-dir-env-var.md).
- Results are stored in the git ref `refs/vibe-validate/ledger`, in your clone only. The refs of older versions are deleted automatically once nothing has written to them for 14 days. See [where results are stored](git-validation-tracking.md).

### Commands

- `vibe-validate run` caches a pass only when the command left the working tree unchanged, and never caches a command that itself starts vibe-validate.
- `vibe-validate cleanup-temp` also deletes the output of `validate` and `pre-commit`, and works below `VV_TEMP_DIR` when that is set. An empty `VV_TEMP_DIR` counts as not set.
- `vibe-validate cleanup` uses the default branch of the remote, whatever its name. Branches merged into a default branch that is not `main` are now deleted, and that default branch itself never is.
- `history prune` refuses `--older-than` together with `--all` or `--run`. It used to ignore the number and delete everything.
- `doctor` fails when the recorded results cannot be read, and names CI lines that validate without the suite in `ci.suite`.

## Changes to the packages

You need this only if your own code imports `@vibe-validate/*`.

### @vibe-validate/cli

The package has no main entry any more. The old one pointed to a file that was never published, so importing it always failed.

### @vibe-validate/config

- `ValidationStep` has no `runScope`. New keys: `suites` and `needs` on a step, `suites` and `cacheEnv` under `validation`, `hooks.preCommit.suite` and `ci.suite`.
- The loader throws one error that lists every problem, instead of a `ZodError`.
- New: `resolveSuite`, `selectPhases`, `effectiveCacheEnv`, `findConfigIssues` and related exports.

### @vibe-validate/core

- `runValidation` no longer looks for earlier results. Pass a `plan` with the steps that already have an answer; `previousRun` is gone.
- `failFast` replaces `enableFailFast` in the runner's options and is required, as is `needs`.
- In results, `command`, `exitCode` and `passed` of a step are optional. New fields include `verdict`, `suite`, `outcome` and `provenance`.
- `stoppingOnSignals` replaces `setupSignalHandlers`.
- Removed: `captureCommandOutput`, `CaptureCommandOptions`, `findPreviousStepResult`, `shouldUseCachedResult`, `shouldSkipByRunScope`, and the `detached` option of `spawnCommand`.

### @vibe-validate/history

The functions around the old notes are gone. Their replacements work on the ledger:

| Removed | Use |
|---|---|
| `findCachedValidation` | `decide` |
| `recordValidationHistory` | `writeLedgerRecord` |
| `checkWorktreeStability` | `getGitTreeHash` of `@vibe-validate/git`, before and after |
| `readHistoryNote`, `hasHistoryForTree` | `readLedgerNoteForDisplay` (async) |
| `getAllHistoryNotes`, `listHistoryTreeHashes` | `listLedgerNotes` |
| `checkHistoryHealth` | `checkLedgerHealth` |
| `pruneHistoryByAge`, `pruneAllHistory`, `pruneLegacyNotes` | `pruneLedgerByAge`, `pruneLedgerTree`, `deleteLedger`, `cleanupOldRefs` |
| `truncateValidationOutput`, `getMostRecentRun`, `DEFAULT_HISTORY_CONFIG` | No replacement |

The types `ValidationRun`, `HistoryNote`, `RecordResult`, `StabilityCheck` and `HistoryConfig` are gone too. The cache of `vibe-validate run` keeps `pruneAllRunCache`.

### @vibe-validate/git

| Removed | Use |
|---|---|
| `PostPRMergeCleanup`, `cleanupMergedBranches`, `CleanupResult`, `CleanupOptions` | `cleanupBranches` |
| `getStagedFiles`, `getPartiallyStagedFiles` | `readCommit` |
| `isMergeInProgress`, `isRebaseInProgress` | `operationsInProgress` |
| `getHeadTreeHash`, `getHeadTreeSha`, `getHeadCommitSha`, `hasWorkingTreeChanges` | `executeGitCommand` |
| `removeNote`, `listNoteObjects`, `hasNote`, `getNotesRefSha`, `hasNotesRef`, `getNotesRefs` | `readNote`, `listNotesRefs`, `removeNotesRefs` |
| `mergeAppendRuns`, `mergeReplace`, `NoteMergeStrategy`, the merge parameter of `addNote` | No replacement |

- `getCurrentBranch` returns an empty string on a detached HEAD.
- `getGitTreeHash` also returns `submodules`, which is `'unknown'` when the state of a submodule cannot be determined. Do not cache anything for such a result.
- `detectDefaultBranch` has no `throwOnError` option.

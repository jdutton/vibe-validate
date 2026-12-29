# Migrating to vibe-validate 0.21

0.21 changes what a pass means. vibe-validate used to remember the result of a whole run. It now records which steps passed, for which content of the working tree and on which runtime. A step is skipped only when that same step already passed on the same content and runtime, and a recorded failure is never replayed as the answer.

That closes several cases in which older versions reported a pass for code that nothing had checked. The [changelog](../CHANGELOG.md) lists them.

## What to do

Work through these in order. Many projects need only the first.

### 1. Update, and check the configuration

Update vibe-validate, then run:

```bash
npx vibe-validate config --validate
```

This lists what 0.21 refuses:

- `runScope` on a step: continue with step 2.
- Two steps with the same name, also in different phases, and step names that start with `vv:`. Rename them.
- A shell operator such as `&&` in `ci.dependencyLockCheck.command`, which runs without a shell. Put the commands in a script.

Three settings were accepted before but did nothing, and now act. Look for them yourself:

- `timeout` on a step or phase, in milliseconds. A step that takes longer is stopped and fails.
- `failFast: false`. The steps after a failed one still run.
- `continueOnError: true` on a step. Its failure no longer fails the run.

If you have none of these, the configuration works as it is.

Update everyone who shares a clone, and any global installation, at about the same time: 0.20 and 0.21 use different lock files and do not wait for each other. Results of older versions are not read, so every step runs once more in each clone.

### 2. Replace `runScope` with suites

A configuration with `runScope` no longer loads. The error names the steps and shows the [recipes below](#replacing-runscope).

### 3. Pass `--suite` wherever `CI` used to select steps

vibe-validate no longer looks at the `CI` variable to choose steps. This concerns CI jobs, and also scripts on your machine that set the variable to get every step, such as `"validate": "CI=1 vibe-validate validate"`. Without a suite they now run only `default` and still pass. `validate` then says how many steps were left out: `16 steps outside suite default were not part of this run`.

Name the suite in both:

```bash
npm run validate -- --suite full   # npm needs the --
pnpm validate --suite full         # pnpm, yarn and bun do not
```

If `generate-workflow` made your workflow, set `ci.suite` and run `npx vibe-validate generate-workflow` again. `npx vibe-validate doctor` names CI lines that validate without the suite in `ci.suite`.

`CI` still matters in one way: a pass counts only where `CI` and `NODE_ENV` have the same values. A script that runs `CI=1 vibe-validate validate` to change how a test runner behaves therefore records passes that a plain local run cannot use. Set the variable on the step instead:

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
| Runs `validate --no-wait` | `0` when another run held the lock | `3`, see above |
| Starts a command with `vibe-validate run` | `0` when a signal ended the command, for example when it ran out of memory | `128` plus the signal number |
| Passes `vibe-validate run` an unknown option before the command, or a command with `--version` | `0`, and the command did not run | An unknown option is an error with exit code `1`. Options after the command belong to the command |
| Reads the exit code of `doctor --yaml` | `0` even when a check failed | `1` when a check failed, as without `--yaml` |
| Reads the checks in `doctor --yaml` | A skipped check had `passed: true` | `passed: false` and `skipped: true` |
| Decides from `passed` in the result | Passed or failed | Also read `verdict`: `passed`, `failed` or `not-verified` |
| Reads the steps in the output of `validate --yaml` or `state` | Every step had `command`, `exitCode` and `passed` | Only steps that ran in this run have them. Read `provenance` (`executed`, `cached`, `not-run`, `uncovered`) and `outcome` |
| Reads the steps in `history list --yaml` or `history show --yaml` | Every step had `command` and `exitCode` | Only the steps that ran are listed, without these two. Read `passed` and `outcome` |
| Looks for failed steps with `passed: false` | Also matched steps that fail-fast had stopped | Take steps whose `outcome` is `failed`, `killed` or `timed-out` |
| Calls `history prune --older-than 90d` | Accepted | Refused; write `90` |
| Calls `history prune --older-than 90` with `--all` or `--run` | The number was ignored and everything deleted | Refused |
| Calls `init --fix-gitignore` | Accepted; vibe-validate has no state file to ignore | Refused; remove the option |
| Relies on exit code `0` of `validate` although files changed during the run | `0` when every step passed | Still `0`, because a step may change files itself, as a formatter does. No pass is recorded, and the last line says so. To refuse it, read `recording.reason` in `validate --yaml`: it contains `tree-changed` |
| Reads saved output from `vibe-validate/` in the temp folder | The output of the last runs | An old folder with old output. Take the paths from `outputFiles` in the result, or set `VV_TEMP_DIR`; see [output files](vv-temp-dir-env-var.md) |
| Reads `refs/notes/vibe-validate/validate` | Holds the history | Not written any more; use `vibe-validate history` or `state` |

In `validate --yaml`, `recording.recorded` is new. It says whether the results of this run were stored: `all`, `some` (not the passes of steps that depend on a step that did not pass), `failures-only` or `none`.

### 6. Optional: declare `needs`, to run less

vibe-validate stores results, not build output, and a step must not run on a `dist/` that other content left there. So when a step has to run, the steps it depends on run again too, and so do the steps that depend on it. As long as a step does not say what it needs, it depends on every step before it.

<!-- config:partial -->
```yaml
validation:
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint }
        - { name: build, command: npm run build }
    - name: Tests
      steps:
        - { name: unit tests, command: npm run test:unit, needs: [build] }
        - { name: integration tests, command: npm run test:integration, needs: [build] }
```

If only the integration tests failed, the next run repeats `build` and `integration tests`. Without the two `needs`, it repeats all four steps. `needs: []` means that a step reads no output of another one. Do not leave out a step that is needed: vibe-validate cannot find out. See [`needs`](skills/setting-up-projects/configuration-reference.md#needs).

## Replacing `runScope`

A suite is a named selection of steps. A step without `suites` belongs to `default`, the suite that runs when you name none. A step with `suites` belongs to exactly those suites and to every suite that includes them. `optIn: true` marks a suite whose steps `default` leaves out on purpose. `hooks.preCommit.suite` is required as soon as you declare suites.

Pick the recipe that does what `runScope` did for you and put your own steps in it. If a plain `vibe-validate validate` should run everything, and only the commit hook a small set, take recipe 3.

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

The third recipe gives you a small set of checks for each commit and everything in `default`, which is what a plain `validate` runs. Steps that passed for the commit are not run again, except those that a step still to run depends on, here `build`.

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

### Validating

- A pass is valid only for the exact Node.js version, platform and architecture it was recorded with, and for the values of the environment variables in `validation.cacheEnv` (default `CI` and `NODE_ENV`). After a Node.js update, everything runs once more.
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

### Installing

- The npm package has no install hook any more and no longer brings vibe-agent-toolkit. In 0.20.2 the hook did not install the plugin of vibe-validate. A global install with npm added the plugin `vibe-agent-toolkit@vat-skills` to Claude Code instead. Remove that one with `claude plugin uninstall vibe-agent-toolkit@vat-skills` if you do not use it. The plugin of vibe-validate comes from [its marketplace](../README.md#claude-code-plugin).
- If your project runs `vat` and has it only through vibe-validate, add `vibe-agent-toolkit` to its own dependencies.

### Commands

- `vibe-validate run` caches a pass only when the command left the working tree unchanged, and never caches a command that itself starts vibe-validate.
- `vibe-validate cleanup-temp` also deletes the output of `validate` and `pre-commit`, and works below `VV_TEMP_DIR` when that is set. An empty `VV_TEMP_DIR` counts as not set.
- `vibe-validate cleanup` uses the default branch of the remote, whatever its name. Branches merged into a default branch that is not `main` are now deleted, and that default branch itself never is.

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

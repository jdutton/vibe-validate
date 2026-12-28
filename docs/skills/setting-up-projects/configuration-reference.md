# Configuration Reference

Every key of `vibe-validate.config.yaml`, what it does and its default.

The file must have that name and sits in the project root. An unknown key is an error, and all errors are reported at once. Check a change with `vibe-validate config --validate`.

**JSON Schema**: [config.schema.json](config.schema.json). Put it in `$schema` for editor autocomplete, with the version you have installed: `https://unpkg.com/@vibe-validate/config@<version>/config.schema.json`. `vibe-validate init` writes that line for you.

This page describes 0.21. Suites, `needs`, `cacheEnv`, `hooks.preCommit.suite` and `ci.suite` do not exist in 0.20, and 0.21 rejects `runScope`: see the [migration page](https://github.com/jdutton/vibe-validate/blob/main/docs/migration-0.21.md).

## Overview

| Key | Purpose |
|-----|---------|
| [`validation`](#validation) | Required. Phases and steps, suites, `failFast`, `cacheEnv` |
| [`git`](#git) | Main branch and remote |
| [`hooks`](#hooks) | What `vibe-validate pre-commit` checks |
| [`ci`](#ci) | GitHub Actions workflow generation, dependency lock check |
| [`locking`](#locking) | Whether runs wait for each other |
| [`extractors`](#extractors) | Error extraction plugins |
| `developerFeedback` | `true` adds hints about poor error extraction, for people who write extractors. Default `false` |

The smallest useful file:

<!-- config:example -->
```yaml
validation:
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: TypeScript
          command: npx tsc --noEmit
        - name: Unit tests
          command: npm test
```

## Validation

### Phases

`validation.phases` is a list of at least one phase. Phases run one after the other, in the order of the file.

| Key | Default | Meaning |
|-----|---------|---------|
| `name` | required | Shown in the output |
| `steps` | required | The steps of the phase |
| `parallel` | `false` | `true` starts all steps of the phase together; `false` runs them one by one |
| `timeout` | none | Milliseconds, for each step of the phase that sets no `timeout` itself |
| `failFast` | `validation.failFast` | See [Fail fast](#fail-fast) |

`parallel` affects how vv runs the steps, on your machine and in CI alike. It does not create separate CI jobs.

### Steps

| Key | Default | Meaning |
|-----|---------|---------|
| `name` | required | Unique in the file. Names that start with `vv:` are reserved |
| `command` | required | Shell command. Exit code 0 is a pass |
| `description` | none | Text for people |
| `cwd` | the folder of the config file | Folder to run in, relative to the root of the git repository. It must be inside the repository |
| `env` | none | Variables for this step, on top of the environment vv was started with. Quote the values: `"true"`, not `true` |
| `timeout` | the phase's `timeout` | Milliseconds |
| `continueOnError` | `false` | `true` makes a failure advisory |
| `suites` | `[default]` | See [Suites](#suites) |
| `needs` | not known | Names of earlier steps that must pass first; `[]` if there are none. See [`needs`](#needs) |

vv does not choose an error extractor by step name; it recognizes the output of the tool.

#### `timeout`

A step that is still running when its time is over is stopped, with all processes it started. It is reported as `TIMED OUT` and counts as a failure. Without a timeout, a step runs as long as it needs.

#### `continueOnError`

A failure of such a step is reported and listed under `advisoryFailures`, but it does not fail the run and does not stop other steps. It is also not run again for the same content, because its result does not change the verdict. Another step cannot `needs` it.

### Fail fast

`validation.failFast` (default `true`) decides what happens after a step fails:

- `true`: the other running steps of the phase are stopped, and later steps and phases do not run. You get the first failure fast.
- `false`: everything runs, except steps whose `needs` did not pass. You get all failures in one run.

A phase can set its own `failFast`, which wins for a failure in that phase. Steps that were stopped or not reached are reported as such, never as passed.

### Suites

A suite is a named selection of steps. Use suites to run a quick set before each commit and everything in CI, without writing any step twice. Without `validation.suites` there is one suite, `default`, with all steps.

<!-- config:example -->
```yaml
validation:
  suites:
    commit: {}                                    # the quick steps
    default: { includes: [commit] }               # those, plus the untagged steps
    full: { includes: [default], optIn: true }    # everything, only when asked for
  phases:
    - name: Build
      steps:
        - name: build
          command: npm run build
          suites: [commit]
    - name: Checks
      parallel: true
      steps:
        - name: lint
          command: npm run lint
          suites: [commit]
        - name: unit tests
          command: npm test
          suites: [commit]
          needs: [build]
        - name: integration tests                 # no tag: runs in default
          command: npm run test:integration
          needs: [build]
        - name: load test
          command: npm run test:load
          suites: [full]
          needs: [build]

hooks:
  preCommit:
    suite: commit

ci:
  suite: full
```

| Command | Suite | Steps |
|---------|-------|-------|
| `vibe-validate pre-commit` | `commit` | build, lint, unit tests |
| `vibe-validate validate` | `default` | those and integration tests |
| `vibe-validate validate --suite full` | `full` | all five |

A step that passed in one suite is skipped in another for the same content. After a commit, `vibe-validate validate` above skips lint and unit tests. It runs the integration tests, and the build that they need (see [`needs`](#needs)).

**Which steps are in a suite**

- A step without `suites` is in `default`.
- A step with `suites` is in those suites only. It is in `default` only if it names `default`, or if `default` includes one of its suites.
- `includes` adds all steps of the named suites.
- Steps that a selected step `needs` are always selected too.

**Rules when `validation.suites` is present**

- `default` must be declared.
- `hooks.preCommit.suite` must be set, also when you do not use the hook. This makes it a decision, not an accident, what a commit is checked against.
- Every other suite must be included by `default`, directly or indirectly, or have `optIn: true`. `optIn` says that you know a plain `vibe-validate validate` does not cover the suite.
- Each suite must select at least one step.
- Names consist of letters, digits, `-` and `_`, and start with a letter or digit.

**Who uses which suite**

- `--suite <name>` on `validate`, `pre-commit` and `state` wins.
- `pre-commit` otherwise uses `hooks.preCommit.suite`; all other commands use `default`.
- `ci.suite` is read by `generate-workflow` and `doctor` only. In a workflow you wrote yourself, run `vibe-validate validate --suite <name>`. vv never picks a suite because `CI` is set.

### `needs`

`needs` lists steps that must pass before this one starts. If one of them does not pass, this step is not run.

When a step has to run, the steps it depends on run first, and the steps that depend on it run after it, even if their pass is recorded. vv records results, not files such as `dist/`: those may be missing, or left there by other content, and a test that reads them would then say nothing about your files. For the same reason no pass is recorded for a step when one it depends on did not pass in that run. What a step depends on is decided by `needs`:

| `needs` | What the step depends on |
|---------|---------------------------------|
| not set | vv does not know, so every step of the suite before it: those of earlier phases, and in a phase that is not parallel also the earlier steps of the same phase |
| `[build]` | `build`, and what `build` depends on by the same rule |
| `[]` | nothing: the step reads no output of another step |

A step with `continueOnError` may fail: later steps then run and their passes are recorded all the same. So do not set it on a step whose output a later step reads: after a failure that step reads whatever is there.

A step whose command is itself `vibe-validate validate`, for example of a package in a monorepo, always runs its steps, because later steps may read what they write. In the same project it needs `--no-lock`, or it waits for the lock of the run it belongs to. It knows that it is a step from the environment variable `VV_PARENT_CONTEXT`. Turborepo removes variables it does not know, so if `turbo run` starts the inner `validate`, add this to `turbo.json`: `"globalPassThroughEnv": ["VV_PARENT_CONTEXT"]`. Without it, the inner run can answer from an earlier pass and write nothing.

So declare `needs` to make a run after a failure, or after a smaller suite, as short as possible: `[build]` on steps that read build output, `[]` on steps that read none. The output of a run names the steps where it would help. Do not leave out a step that is needed: vv cannot find out.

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

If only the integration tests failed, the next run repeats `build` and `integration tests`. Without the two `needs`, it repeats all four steps.

"Before it" counts only the steps of the suite that runs. If a step reads the output of a step that is not in its suite, name that step in `needs`; it is then added. Otherwise the step reads whatever is there, and its pass counts only in suites that leave the other step out too.

It can only name steps that come earlier in the file, and not steps of the same phase if that phase is parallel, because those start together. Put the needed step in an earlier phase. A step with `continueOnError` cannot be needed.

`needs` does not make anything start sooner; phases still run in order. It keeps a smaller suite complete, avoids failures that only follow from another failure, and tells vv what it can skip.

### `cacheEnv`

vv skips a step only when it already passed for the same content on the same runtime, and no step that has to run depends on it (see [`needs`](#needs)). `validation.cacheEnv` lists the environment variables that are part of "the same runtime". Default: `[CI, NODE_ENV]`.

<!-- config:example -->
```yaml
validation:
  cacheEnv: [CI, NODE_ENV, DATABASE_FLAVOR]
  phases:
    - name: Tests
      steps:
        - name: Unit tests
          command: npm test
```

Add a variable when it changes the result of a step but is set outside the config file. Your list replaces the default, so repeat `CI` and `NODE_ENV` if you still want them. Never list a secret: vv warns about names that look like one. A step's own `env` counts already.

## Git

| Key | Default | Meaning |
|-----|---------|---------|
| `mainBranch` | `main` | The branch yours is compared with |
| `remoteOrigin` | `origin` | The remote that has it |

`pre-commit` and `sync-check` compare your branch with `<remoteOrigin>/<mainBranch>`. In a fork, set `remoteOrigin: upstream` to compare with the original repository; the remote must exist (`git remote -v`).

```yaml
git:
  mainBranch: develop
  remoteOrigin: upstream
```

The schema also accepts `autoSync` and `warnIfBehind`. They have no effect: vv never merges or rebases for you, and the warning is set with `hooks.preCommit.baseBranchSync`.

## Hooks

Settings of `vibe-validate pre-commit`, under `hooks.preCommit`:

| Key | Default | Meaning |
|-----|---------|---------|
| `suite` | `default` | Suite to run. Required when `validation.suites` is present |
| `baseBranchSync` | `warn` | When the branch is behind the main branch: `warn`, `block` or `off` |
| `trackingBranchSync` | `warn` | When the branch is behind its own remote branch: `warn`, `block` or `off` |
| `secretScanning.enabled` | off when `secretScanning` is absent | Scan staged files for secrets |
| `secretScanning.scanCommand` | automatic | Your own scan command |
| `enabled` | `true` | Whether `doctor` expects the hook to be installed. `pre-commit` itself ignores it |
| `command` | `npx vibe-validate pre-commit` | What `doctor` tells people to put in the hook |

```yaml
hooks:
  preCommit:
    suite: commit
    baseBranchSync: warn
    trackingBranchSync: block
    secretScanning:
      enabled: true
```

### Sync checks

Being behind the main branch is normal while you work on a pull request, so the default is a notice. To enforce it, run `vibe-validate sync-check` in CI; it exits 1 when the branch is behind.

`warn` and `block` both fetch first. If the fetch fails, the check has no opinion and the commit goes on, also with `block`. `off` skips the fetch too. A branch that is both ahead of and behind its own remote branch, as after a rebase, always passes.

`--skip-sync` turns off the check against the main branch for one run.

### Secret scanning

Without `scanCommand`, vv chooses by the files in your project: `.gitleaks.toml` or `.gitleaksignore` means gitleaks, `.secretlintrc.json` means secretlint, both means both. If a scanner you configured does not cover all staged files, the commit is refused.

### What always blocks

Partially staged files are refused and there is no setting for it: vv checks the whole file, but git would commit only a part.

## CI

### Dependency lock check

`ci.dependencyLockCheck` verifies that the lock file matches the package files, by running a frozen install.

| Key | Default | Meaning |
|-----|---------|---------|
| `runOn` | `pre-commit` | `pre-commit`, `validate` (both commands) or `disabled` |
| `packageManager` | `ci.packageManager`, else `packageManager` in `package.json`, else detected from the lock file | `npm`, `pnpm`, `yarn` or `bun` |
| `command` | the frozen install of that package manager | Your own command, for example `uv lock --check`. It runs in any project, without a shell, so an operator such as `&&` is refused. Its exit code decides |

It runs only when at least one step has to run. It is a real install: `npm ci` replaces `node_modules`, and the network may be used. `VV_SKIP_DEPENDENCY_CHECK=1` skips it once.

**Without a `command` it is skipped when there is nothing to check**: no `package.json` at the top of the repository, such as in a Python, Go or Rust project, or a `package.json` without dependencies and without a lock file. With dependencies and no lock file it fails and blocks `pre-commit`. If the project has no lock file on purpose, turn the check off:

```yaml
ci:
  dependencyLockCheck:
    runOn: disabled
```

### Workflow generation

`vibe-validate generate-workflow` writes `.github/workflows/validate.yml`, with the package manager in `ci.packageManager`, or else the one it detects in your project. It has one job that runs the `validate` script of your `package.json`, once per operating system and Node version. These keys, all optional, shape it:

| Key | Default | Meaning |
|-----|---------|---------|
| `suite` | `default` | Suite that CI runs |
| `nodeVersions` | from `engines` in `package.json`, else `['22']` | Node versions |
| `os` | `['ubuntu-latest']` | Runners |
| `failFast` | `false` | Stop the other combinations when one fails |
| `coverage` | `false` | Add a job that uploads coverage to Codecov |
| `registryUrl` | none | npm registry for `actions/setup-node` |
| `env` | none | Variables for the validation jobs |
| `permissions` | none | Permissions of the workflow token. `contents: read` is added |
| `concurrency` | none | `group`, and `cancelInProgress` |
| `setupSteps` | none | GitHub Actions steps inserted after checkout, as you write them |
| `disableWorkflowCheck` | `false` | `true` stops `doctor` from comparing the workflow with the config |

```yaml
ci:
  suite: full
  nodeVersions: ['22', '24']
  os: ['ubuntu-latest', 'windows-latest']
  registryUrl: 'https://npm.pkg.github.com'
  env:
    NODE_AUTH_TOKEN: '${{ secrets.GITHUB_TOKEN }}'
  permissions:
    contents: read
    packages: read
  concurrency:
    group: '${{ github.workflow }}-${{ github.ref }}'
    cancelInProgress: true
  setupSteps:
    - uses: 'actions/setup-dotnet@v4'
      with:
        dotnet-version: '9.0.x'
```

`registryUrl` sets up one registry. If you need several, write the `.npmrc` in a `setupSteps` entry.

Run `generate-workflow` again after a change here. `generate-workflow --check` and `doctor` report a workflow that is out of date.

## Locking

Runs in the same scope wait for each other, so that they do not fight over build output, ports or databases.

| Key | Default | Meaning |
|-----|---------|---------|
| `enabled` | `true` | `false` lets runs overlap |
| `concurrencyScope` | `directory` | `directory`: worktrees run in parallel. `project`: all worktrees and clones of the project take turns |
| `projectId` | detected | Name of the project for `project` scope. Default: the repository name from the git remote, then the name in `package.json` |

Use `project` when steps use a fixed port or a shared database. The command line flags are described in the skill `vibe-validate:caching-and-locking`.

## Extractors

An extractor turns the output of a tool into a short list of errors. The built-in ones need no configuration.

To add your own, put a self-contained `.js` or `.mjs` file directly in `vibe-validate-local-plugins/` next to the config file. vv loads every such file when it runs `validate` or `pre-commit`, **with full access to your system**, so review a plugin like any other code you run.

The schema has the keys `builtins`, `localPlugins` (each with `trust` and `disable`) and `external`. They are accepted but have no effect in this version: nothing is disabled, sandboxed or loaded from npm because of them. The skill `vibe-validate:authoring-extractors` shows how to write a plugin.

## Environment variables

| Variable | Effect |
|----------|--------|
| `VV_SKIP_DEPENDENCY_CHECK=1` | Skip the dependency lock check |
| `VV_FORCE_EXECUTION=1` | Run steps even if a pass is recorded, also in nested runs. For one commit: `VV_FORCE_EXECUTION=1 git commit` |
| `VV_TEMP_DIR` | Folder for output files |

vv prints less when it detects an AI agent (`CLAUDE_CODE`, `CURSOR`, `AIDER` or `CONTINUE` is set) or CI (`CI` is `true` or `1`). The result is the same.

## Templates

`vibe-validate init --template <name>` starts from one of `minimal` (default), `typescript-library`, `typescript-nodejs` and `typescript-react`. [What they contain](https://github.com/jdutton/vibe-validate/tree/main/packages/cli/config-templates).

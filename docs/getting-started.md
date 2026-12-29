# Getting started with vibe-validate

vibe-validate runs the checks of your project, such as lint, type check and tests, with one command. It remembers which steps passed for which content and skips those, it runs steps in parallel, and it shortens errors to what a person or a coding assistant needs to fix them. It works with any language; only the tool itself needs Node.js.

If you are updating from an older version, read [Migrating to vibe-validate 0.21](migration-0.21.md).

## Install

You need Node.js 20 or later and git.

```bash
npm install -D vibe-validate      # or: pnpm add -D, yarn add -D
npx vibe-validate init            # creates vibe-validate.config.yaml
npx vibe-validate doctor          # checks the setup
```

`init` starts from the `minimal` template. For a TypeScript project, choose a fuller one: `init --template typescript-library`, `typescript-nodejs` or `typescript-react`. You can see them [in the repository](../packages/cli/config-templates/README.md).

`vv` is a short name for `vibe-validate`. When neither is found in your shell, use `npx vibe-validate`, or install the package globally as well; the global command then starts the version of the project.

## Configure your checks

<!-- config:example -->
```yaml
# vibe-validate.config.yaml
git:
  mainBranch: main

validation:
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: lint
          command: npm run lint
        - name: typecheck
          command: npm run typecheck
    - name: Tests
      steps:
        - name: unit tests
          command: npm test
```

Phases run one after the other. The steps of a phase run in order, or at the same time with `parallel: true`. After a failure the rest is stopped; `failFast: false` under `validation` lets everything run and shows all failures. The [configuration reference](skills/setting-up-projects/configuration-reference.md) has all settings.

## Validate

```bash
vv validate
```

The first time, every step runs. Run it again and it answers at once, because each step already passed on the same content:

```
   ⚡ lint - CACHED (run 2026-12-28T06-16-58Z-0302cf, 1s)
   ⚡ typecheck - CACHED (run 2026-12-28T06-16-58Z-0302cf, 1s)
   ⚡ unit tests - CACHED (run 2026-12-28T06-16-58Z-0302cf, 1s)

PASSED suite=default tree=16e535a42aa4 node=v24.21.0 (0 executed, 3 cached)
```

Change any file that git does not ignore, and the steps run again. Uncommitted and untracked files count, so you do not have to commit first. [Caching](caching-internals.md) explains what a pass depends on.

When a step fails, fix the error and validate again. `vv state` shows the errors once more without running anything.

It is convenient to add scripts to `package.json`:

```json
{
  "scripts": {
    "validate": "vibe-validate validate",
    "pre-commit": "vibe-validate pre-commit"
  }
}
```

With npm, options go after `--`: `npm run validate -- --force`.

## Pre-commit validation

`vv pre-commit` does what should happen before a commit:

1. It refuses files that are only partly staged, because the checks would see other content than the commit.
2. It warns when the branch is behind its remote branch or the main branch.
3. It [scans for secrets](secret-scanning.md), when turned on.
4. It checks that the lock file is up to date (see [Dependency lock check](dependency-lock-check.md)).
5. It validates.

Let git run it. With [husky](https://typicode.github.io/husky/):

```bash
npm install -D husky
npx husky init
npx vibe-validate init --setup-hooks
```

`.husky/pre-commit` then contains `npx vibe-validate pre-commit`. `husky init` also writes `npm test` into that file; remove it when your configuration has the tests. With the [pre-commit](https://pre-commit.com) framework:

```yaml
repos:
  - repo: local
    hooks:
      - id: vibe-validate
        name: vibe-validate
        entry: npx vibe-validate pre-commit
        language: system
        pass_filenames: false
        require_serial: true
```

Stage first, then check, then commit. "Safe to commit." in the output means that git would commit exactly what was checked.

```bash
git add src/feature.ts
vv pre-commit
git commit -m "feat: add new feature"
```

## Fewer checks for a commit, all of them in CI

When the full set is too slow for every commit, give the quick steps a suite of their own:

<!-- config:example -->
```yaml
validation:
  suites:
    commit: {}
    default: { includes: [commit] }
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint, suites: [commit] }
        - { name: typecheck, command: npm run typecheck, suites: [commit] }
        - { name: unit tests, command: npm test }
hooks:
  preCommit:
    suite: commit
```

`vv pre-commit` now runs lint and typecheck. `vv validate` runs all three, and skips the two that passed for the commit. The [configuration reference](skills/setting-up-projects/configuration-reference.md) explains suites in full.

## In CI

Run the same command:

```yaml
# .github/workflows/validate.yml
name: Validate
on: [push, pull_request]

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - run: npm ci
      - run: npx vibe-validate validate
```

Or let `vv generate-workflow` write it from your configuration. If CI should run another suite than `default`, add `--suite <name>`; vibe-validate does not choose by itself. When something fails, `vv watch-pr` shows the errors on your machine. See [Debugging CI failures](ci-debugging.md).

## Everyday commands

```bash
vv validate              # run what has no pass yet
vv validate --force      # run everything
vv state                 # what is recorded for the current content
vv run npm test          # any command, with short errors and a cache
vv history list          # earlier runs
vv watch-pr              # follow the checks of the pull request
vv cleanup --dry-run     # which merged branches `vv cleanup` would delete; it does not ask
```

Each run also keeps a copy of your files, including untracked ones, so you can often get back work that you lost. See [Work protection](work-protection.md).

## Next steps

- [Using vibe-validate with coding assistants](agent-integration-guide.md)
- [CLI reference](skills/vibe-validate/cli-reference.md)
- [Projects with several languages](heterogeneous-projects.md)
- [Troubleshooting](troubleshooting.md)
- Questions and bugs: [GitHub issues](https://github.com/jdutton/vibe-validate/issues)

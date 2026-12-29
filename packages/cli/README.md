# @vibe-validate/cli

> Command-line interface of vibe-validate

[![npm version](https://img.shields.io/npm/v/@vibe-validate/cli.svg)](https://www.npmjs.com/package/@vibe-validate/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Runs the validation steps of a project, skips those that already passed for the same files, and reports failures as short, structured errors.

## Installation

Install the umbrella package, which brings this one along:

```bash
npm install -D vibe-validate
```

It provides two names for the same command: `vibe-validate` and `vv`.

## Quick Start

```bash
npx vibe-validate init --template typescript-nodejs   # writes vibe-validate.config.yaml
npx vibe-validate validate
npx vibe-validate state                               # the result for the current files, as YAML
```

After an upgrade, run `npx vibe-validate doctor`.

## Commands

| Command | Purpose |
|---------|---------|
| `validate` | Run the validation steps |
| `pre-commit` | Checks for a git hook: branch, secrets, then validation |
| `state` | Show the recorded result for the current files |
| `run <command>` | Run one command and extract its errors |
| `history` | List, show and prune recorded runs |
| `snapshot` | Show the snapshot of the current files, and how to restore from it |
| `watch-pr` | Follow the checks of a pull request |
| `sync-check` | Is the branch behind the main branch? |
| `cleanup` | Delete merged local branches. Preview with `--dry-run` |
| `cleanup-temp` | Delete old output files |
| `init` | Create the config file, the hook or the workflow |
| `config` | Show the config; `--validate` checks it |
| `doctor` | Check the setup |
| `generate-workflow` | Write a GitHub Actions workflow |
| `create-extractor` | Scaffold an error extractor |

All options and exit codes: [CLI reference](https://github.com/jdutton/vibe-validate/blob/main/docs/skills/vibe-validate/cli-reference.md), or `vibe-validate <command> --help`.

### `validate`

```bash
npx vibe-validate validate                  # the default suite
npx vibe-validate validate --suite commit   # another suite
npx vibe-validate validate --check          # runs nothing, only answers
npx vibe-validate validate --force          # runs every step
```

| Exit code | Meaning |
|-----------|---------|
| `0` | Passed |
| `1` | Failed, or could not run, for example because of a config error |
| `2` | `--check` only: no recorded answer |
| `3` | `--no-wait` only: another run is busy, nothing was verified |

### `pre-commit`

Put this in your git hook, for example `.husky/pre-commit`:

```bash
npx vibe-validate pre-commit
```

It blocks the commit when validation fails, a secret is found, or a file is only partly staged. A branch that is behind gives a notice; `hooks.preCommit.baseBranchSync` and `trackingBranchSync` can turn that into a block.

## Configuration

`vibe-validate.config.yaml` in the project root:

<!-- config:example -->
```yaml
validation:
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: TypeScript
          command: npm run typecheck
        - name: ESLint
          command: npm run lint
    - name: Tests
      steps:
        - name: Unit Tests
          command: npm test
```

All keys, including suites: [configuration reference](https://github.com/jdutton/vibe-validate/blob/main/docs/skills/setting-up-projects/configuration-reference.md). Ready-made files: [templates](https://github.com/jdutton/vibe-validate/tree/main/packages/cli/config-templates).

## Skipping steps that passed

vv records which steps passed, for which files and on which runtime, and skips a step only when that is recorded. After an edit all steps run. After a failure the failed step runs again, with the steps it `needs`, and the others are skipped. A step that did not run is never reported as passed.

The results are stored in a git ref of your clone. They are not pushed. More: [validation tracking](https://github.com/jdutton/vibe-validate/blob/main/docs/git-validation-tracking.md).

## Result of a failure

`npx vibe-validate state` prints, shortened:

<!-- validation-result:example -->
```yaml
passed: false
timestamp: 2026-01-15T20:00:00.000Z
treeHash: dac2d86c0b49b1f0a8f3c2d1e4f5a6b7c8d9e0f1
summary: TypeScript failed
failedStep: TypeScript
phases:
  - name: Checks
    passed: false
    durationSecs: 2.5
    steps:
      - name: TypeScript
        command: npm run typecheck
        exitCode: 1
        durationSecs: 2.5
        passed: false
        extraction:
          summary: 1 type error(s), 0 warning(s)
          totalErrors: 1
          errors:
            - file: src/index.ts
              line: 10
              column: 5
              code: TS2345
              message: "Argument of type 'string' is not assignable to parameter of type 'number'"
```

## Recovering files

To identify the content, vv writes your tracked and untracked files into the git object store, except ignored ones. Until git cleans up, by default after about two weeks, you can get them back:

```bash
npx vibe-validate history list                               # find the tree hash
git cat-file -p <tree-hash>:src/feature.ts > src/feature.ts
```

More: [work protection](https://github.com/jdutton/vibe-validate/blob/main/docs/work-protection.md).

## Links

- [Documentation](https://github.com/jdutton/vibe-validate#readme)
- [Getting started](https://github.com/jdutton/vibe-validate/blob/main/docs/getting-started.md)
- [Troubleshooting](https://github.com/jdutton/vibe-validate/blob/main/docs/troubleshooting.md)

## License

MIT © [Jeff Dutton](https://github.com/jdutton)

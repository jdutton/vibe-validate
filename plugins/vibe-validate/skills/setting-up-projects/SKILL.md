---
name: setting-up-projects
description: Use when bootstrapping vibe-validate in a repo, adjusting its
  config, or diagnosing setup. Covers vv init, templates, suites, vv doctor, vv
  config, non-TypeScript projects, generate-workflow and the dependency lock
  check.
---

# setting-up-projects

## When to use

- Adding vibe-validate to a repository
- Changing phases, steps or suites in `vibe-validate.config.yaml`
- Running `vv doctor` after an install or upgrade
- Generating the GitHub Actions workflow
- Setting up a Python, Go, Rust, Java or mixed project

Running validation from day to day is covered in `vibe-validate:vv-validate-dev-loop`. Every config key is described in `configuration-reference.md` in this directory.

## First-time setup

You need Node.js 20 or later and a git repository, also when the project itself is not a Node project.

```bash
npm install -D vibe-validate      # or: pnpm add -D, yarn add -D, bun add -d
npx vibe-validate init            # writes vibe-validate.config.yaml
npx vibe-validate doctor          # checks the setup
npx vibe-validate validate
```

`init` asks nothing. It detects the main branch and the remote. Choose a template with `--template`:

| Template | Steps |
|----------|-------|
| `minimal` (default) | `npm test`. Start here for projects in other languages |
| `typescript-library` | type check, lint, tests, build |
| `typescript-nodejs` | type check, lint, unit and integration tests, build |
| `typescript-react` | type check, lint, unit and component tests, build |

The commands in a template are guesses. Compare them with the scripts in `package.json` and run validation once before you rely on it. All templates turn secret scanning on; it needs gitleaks or secretlint (see below).

`init --dry-run` shows what it would do. `init` does not overwrite an existing config without `--force`.

### Pre-commit hook

With husky:

```bash
npm install -D husky
npx husky init
echo "npx vibe-validate pre-commit" > .husky/pre-commit
```

Call vv through the package manager, as above, because a git hook may not have `node_modules/.bin` on its `PATH`. A project without a hook can set `hooks.preCommit.enabled: false`, so that `doctor` does not ask for one.

## Configuration

<!-- config:example -->
```yaml
validation:
  suites:
    commit: {}                          # quick steps, for each commit
    default: { includes: [commit] }     # those, plus every step without a tag
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: TypeScript
          command: npx tsc --noEmit
          suites: [commit]
        - name: ESLint
          command: npx eslint .
          suites: [commit]
    - name: Tests
      steps:
        - name: Unit tests
          command: npm test
          suites: [commit]
        - name: Integration tests
          command: npm run test:integration

hooks:
  preCommit:
    suite: commit
```

- **Phases** run one after the other. Steps of a phase run one by one, or together with `parallel: true`.
- **Suites** are optional; without them there is one, `default`, with all steps. Add them when the full set is too slow for each commit. Here a commit runs three steps and `vv validate` runs all four, without repeating what passed for the commit. When you declare suites, `hooks.preCommit.suite` is required. Not on 0.20.
- **`needs`** names earlier steps that must pass first, so that a small suite brings along the build it depends on. Not on 0.20.
- **`runScope`** from older configs is an error on 0.21. The message shows the replacement; see also https://github.com/jdutton/vibe-validate/blob/main/docs/migration-0.21.md

Give each step one tool and its own name. A step is the unit that is skipped, repeated and reported, so `lint && test` in one step hides which part failed and always repeats both.

After an edit, check the file:

```bash
vv config --validate   # errors, or "Configuration is valid"
vv config              # the settings in use
```

A change to the config file counts as a change of content, so all steps run once more.

## `vv doctor`

Run it after installing, after upgrading, and when something behaves oddly. It checks Node and git, the config file, the branch and remote, the pre-commit hook, secret scanning, the dependency lock check, whether the generated workflow is up to date, and the store of recorded results. It shows failed checks with a suggested fix; `--verbose` shows all. Exit code 1 means that a check failed.

## CI

```bash
vv generate-workflow             # writes .github/workflows/validate.yml
vv generate-workflow --dry-run   # prints it instead
vv generate-workflow --check     # exits 1 if the file is out of date
```

The workflow has one validation job per combination of operating system and Node version. The job runs the `validate` script of your `package.json`, so that must exist:

```json
{ "scripts": { "validate": "vibe-validate validate" } }
```

Set `ci.suite` to choose the suite. Generate the file again after a change to `ci`; `doctor` tells you when it is out of date.

**A workflow you write yourself** is just as good, and usually the way for projects in other languages: install the toolchain, then run `npx vibe-validate validate`, with `--suite <name>` if CI has its own suite. Use `fetch-depth: 0` at checkout if your steps compare with the main branch. If the file is `.github/workflows/validate.yml`, set `ci.disableWorkflowCheck: true` so that `doctor` does not compare it.

CI does not get your recorded results. It runs every step itself.

## Projects in other languages

The commands can be anything that runs in a shell.

<!-- config:example -->
```yaml
validation:
  phases:
    - name: Lint
      parallel: true
      steps:
        - { name: lint python, cwd: services/ml-engine, command: ruff check src/ }
        - { name: lint rust, cwd: services/payments, command: cargo clippy -- -D warnings }
    - name: Test
      parallel: true
      steps:
        - { name: test python, cwd: services/ml-engine, command: pytest }
        - { name: test rust, cwd: services/payments, command: cargo test }
```

- **Use `cwd` instead of `cd` in the command.** It is relative to the root of the git repository, uses forward slashes on every system and must stay inside the repository. Without `cwd`, a step runs in the folder of the config file.
- **Use `env` instead of `NAME=value command`**, which does not work on Windows. Quote the values.
- **Ignore build output** (`target/`, `__pycache__/`, `.pytest_cache/`) in `.gitignore`. Files that are not ignored count as content, and passes are not recorded when a run changes them.
- Tools without an extractor of their own get a generic one. To improve it, see `vibe-validate:authoring-extractors`.

More examples: https://github.com/jdutton/vibe-validate/blob/main/docs/heterogeneous-projects.md

## Dependency lock check

Somebody changes `package.json` and forgets to install. The tests pass with the old packages, and CI fails. To prevent that, vv runs a frozen install before the steps. If the lock file does not match, it stops.

```yaml
ci:
  dependencyLockCheck:
    runOn: pre-commit   # the default; or: validate, disabled
```

- `pre-commit`: only for `vv pre-commit`. `validate`: for `vv validate` too.
- It is skipped when no step has to run, and, without a `command`, when there is nothing to check: no `package.json` at the top of the repository, or one without dependencies and without a lock file.
- **It is a real install.** `npm ci` deletes and rebuilds `node_modules`, which also removes packages linked with `npm link`, and it may use the network.
- Skip it once: `VV_SKIP_DEPENDENCY_CHECK=1 git commit`.
- `command` replaces the install command, for example `npm ci --legacy-peer-deps`. It runs in any project, also without `package.json`: `uv lock --check` for Python, `npm ci --prefix app` for a Node project in a subfolder.

## Secret scanning

```yaml
hooks:
  preCommit:
    secretScanning:
      enabled: true
```

`vv pre-commit` then scans the staged files. Which scanner it uses depends on the files in your project:

| File | Scanner |
|------|---------|
| `.gitleaks.toml` or `.gitleaksignore` | gitleaks (install it separately, for example `brew install gitleaks`) |
| `.secretlintrc.json` | secretlint (`npm install -D secretlint @secretlint/secretlint-rule-preset-recommend`) |
| both | both |

If gitleaks is not installed, vv warns and goes on with the other scanner. If no scanner has looked at a staged file, the commit is refused. Put false positives in the ignore file of the scanner; do not turn scanning off for them.

## Problems

| You see | Do this |
|---------|---------|
| No configuration file found | Run `vv init`, or go to the folder that has `vibe-validate.config.yaml` |
| Configuration invalid | `vv config --validate` lists all errors at once, each with its place in the file |
| Dependency lock check failed, no package manager detected | `package.json` names dependencies, but there is no lock file. Commit one, or set `ci.dependencyLockCheck.runOn: disabled` |
| Dependency lock check failed, lock file out of date | Run the normal install of your package manager and commit the lock file |
| Workflow out of sync | `vv generate-workflow`, or `ci.disableWorkflowCheck: true` for one you maintain by hand |
| Unknown suite | The message lists the declared ones |

## See also

- `configuration-reference.md` in this directory for every key, and `schemas.md` for editor support
- `vibe-validate:vv-validate-dev-loop` for the daily loop
- `vibe-validate:caching-and-locking` for when steps are skipped, and for runs that must not overlap
- `vibe-validate:vv-watch-pr` for following CI
- `vibe-validate:integrating-agents` for Cursor, Aider, Continue and others

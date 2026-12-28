# Adding vibe-validate to a Project

A walkthrough for AI assistants and people. It ends with a validated project, a pre-commit hook and CI, each of them optional after step 3.

## 1. Install

You need Node.js 20 or later and a git repository.

```bash
npm install -D vibe-validate   # or: pnpm add -D, yarn add -D, bun add -d
```

The examples below use `npx`. With pnpm, `pnpm exec vibe-validate` does the same.

## 2. Create the configuration

```bash
npx vibe-validate init --template typescript-nodejs
```

Templates: `minimal` (default), `typescript-library`, `typescript-nodejs`, `typescript-react`. `init` asks no questions and does not look at your scripts, so **compare the commands in `vibe-validate.config.yaml` with `package.json`** and correct them. For a project in another language, start with `minimal` and put your own commands in:

<!-- config:example -->
```yaml
validation:
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: Lint
          command: ruff check .
        - name: Tests
          command: pytest

ci:
  dependencyLockCheck:
    runOn: disabled   # needed when the repository has no Node lock file
```

Check the result:

```bash
npx vibe-validate config --validate
npx vibe-validate doctor
```

`doctor` prints each problem with a suggested fix. At this point it will mention that there is no pre-commit hook. Do step 4, or set `hooks.preCommit.enabled: false`.

## 3. Validate

```bash
npx vibe-validate validate
```

All steps run, and the last line gives the verdict:

```
PASSED suite=default tree=dac2d86c0b49 node=v24.21.0 (3 executed, 0 cached)
```

Run it again: `(0 executed, 3 cached)`. vv skips a step only when it already passed for exactly these files.

If a step runs again without an edit, a tool probably wrote a file that git does not ignore. `git status --short` shows it; add it to `.gitignore`.

If a step fails, the errors are in the output. `npx vibe-validate state` shows them again.

## 4. Pre-commit hook (optional)

```bash
npm install -D husky
npx husky init
echo "npx vibe-validate pre-commit" > .husky/pre-commit
```

Before each commit, vv now checks that no file is staged in part, tells you if the branch is behind, scans for secrets if that is enabled, and validates. The commit is blocked when validation fails.

If that takes too long, give the hook a smaller suite: tag the quick steps and set `hooks.preCommit.suite`. See "Suites" in `configuration-reference.md` of the skill `vibe-validate:setting-up-projects`.

## 5. CI (optional)

Add a script to `package.json`, because the generated workflow calls it:

```json
{ "scripts": { "validate": "vibe-validate validate" } }
```

Then:

```bash
npx vibe-validate generate-workflow --dry-run   # look at it first
npx vibe-validate generate-workflow             # writes .github/workflows/validate.yml
```

Options such as `--node-versions "22,24"` and `--os "ubuntu-latest,windows-latest"` are better set under `ci` in the config, so that `doctor` can tell when the workflow is out of date.

## 6. Commit

Commit `vibe-validate.config.yaml`, `package.json`, the lock file, and `.husky/` and the workflow if you made them. There are no result files to ignore: results are stored inside git, in your clone only.

## Tell the user

- What runs: the steps, and which of them run before a commit.
- How to run it: `npx vibe-validate validate`, or `npm run validate` if you added the script.
- What you changed besides the config: scripts, hook, workflow.
- Which steps fail now, if any. Do not remove a failing step to make the setup pass; ask.

## Problems

| You see | Do this |
|---------|---------|
| `init` says that the file already exists | Edit it. `--force` overwrites it |
| `doctor` is content, but validation fails | `doctor` does not run your commands. Run the failing one by itself |
| No configuration file found | The file must be named `vibe-validate.config.yaml` and be in the project root |
| Commit blocked: no package manager detected | No Node lock file: set `ci.dependencyLockCheck.runOn: disabled` |
| Passes here, fails in CI | Compare Node version, environment variables and `suite=` in both verdict lines |

## More

- Configuration: the skill `vibe-validate:setting-up-projects` and its `configuration-reference.md`
- Commands: `cli-reference.md` in this directory
- [Getting started](https://github.com/jdutton/vibe-validate/blob/main/docs/getting-started.md)
- [Troubleshooting](https://github.com/jdutton/vibe-validate/blob/main/docs/troubleshooting.md)
- [Report a problem](https://github.com/jdutton/vibe-validate/issues)

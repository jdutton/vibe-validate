# Dependency lock check

When `package.json` changed and nobody ran the install, the tests run with old packages. They can pass on your machine and fail in CI, and the pass would be recorded. The dependency lock check prevents this: before the steps run, it installs with your package manager in the mode that refuses a lock file that does not match `package.json`.

## When it runs

<!-- config:partial -->
```yaml
ci:
  dependencyLockCheck:
    runOn: pre-commit
```

| `runOn` | `vv pre-commit` | `vv validate` |
|---|---|---|
| `pre-commit` | checks | does not check |
| `validate` | checks | checks |
| `disabled` | does not check | does not check |

Without the setting it works like `pre-commit`. `vv doctor` then reminds you to choose, unless you set a [`command`](#your-own-command) or there is nothing to check.

The check runs only when at least one step has to run. If every step already passed on the same content, `vv pre-commit` says that the check did not run. The reason is cost: an install on each such commit takes more time than it is worth. What can go unnoticed is that the passes come from `vv validate`, which does not check the lock file with `runOn: pre-commit`, and that its steps ran with old packages. CI finds that. To find it earlier, set `runOn: validate`: then the check comes before every pass.

It looks only at the top level of the repository. Unless you set a [`command`](#your-own-command), it is skipped, with one line that says so, in these cases:

- There is no `package.json` at the top level, for example in a Python, Go or Rust project.
- There is no lock file at the top level, and the `package.json` there names no dependencies and no workspaces.

The verdict line then says that the check was skipped.

**A Node project in a subfolder is not checked.** With `app/package.json` and nothing at the top level, an outdated `app/package-lock.json` goes unnoticed. Set a `command` that checks it, for example `npm ci --prefix app`.

It is a real install: it can use the network, and it can change `node_modules`.

## What it runs

| Package manager | Lock file | Command |
|---|---|---|
| npm | `package-lock.json` | `npm ci` |
| pnpm | `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` |
| yarn | `yarn.lock` | `yarn install --immutable` |
| bun | `bun.lock` or `bun.lockb` | `bun install --frozen-lockfile` |

The package manager is the first of these that is set:

1. `ci.dependencyLockCheck.packageManager`
2. `ci.packageManager`
3. `packageManager` in the `package.json` at the top of the repository
4. the lock file at the top of the repository; if there are several: bun, yarn, pnpm, npm

`npm ci` deletes `node_modules` and installs everything again, so it is the slowest.

## Your own command

A configured `command` replaces the one in the table. It always runs when the check does, also without `package.json`, lock file or package manager, and its exit code decides: 0 is a pass. This checks a Python project that uses uv:

<!-- config:partial -->
```yaml
ci:
  dependencyLockCheck:
    runOn: pre-commit
    command: uv lock --check
```

And this changes the options of npm:

<!-- config:partial -->
```yaml
ci:
  dependencyLockCheck:
    runOn: pre-commit
    command: npm ci --legacy-peer-deps
```

The command runs at the top of the repository and without a shell, so quotes do not work in it, and a configuration with `&&`, `||`, `|`, `;`, `>`, `<` or `&` in it is refused. Put such a command in a script, and name the script here. With Yarn 1, set `yarn install --frozen-lockfile`; `--immutable` is an option of later versions.

## When it fails

```
❌ Dependency lock check failed
Lock file verification failed: ...
```

No step ran. The usual cause is a lock file that is out of date. Run the normal install, which the message names, and stage the result. With your own `command`, the message names that command; update the lock file with the tool it belongs to, for example `uv lock`.

```bash
npm install                      # or: pnpm install, yarn install, bun install
git add package.json package-lock.json
vv pre-commit
```

Other causes:

- **`No package manager detected` or `No lock file found`**: `package.json` names dependencies, but there is no lock file at the top of the repository. Commit one, or set `runOn: disabled` if the project has none on purpose.
- **The package manager is not installed**, or the network or registry cannot be reached. The message contains the error of the package manager.

To skip the check once:

```bash
VV_SKIP_DEPENDENCY_CHECK=1 vv pre-commit
```

The verdict line then says that the check was skipped.

## Linked packages

The install can replace packages that you linked with `npm link` by the published ones. While you work with links, skip the check with `VV_SKIP_DEPENDENCY_CHECK=1`.

## In CI

A CI job has just installed from the lock file, so the check has nothing to add. With `runOn: pre-commit` it does not run there.

## See also

- [Pre-commit validation](getting-started.md#pre-commit-validation)
- [Configuration reference](skills/setting-up-projects/configuration-reference.md)

# Locking

Two validation runs at the same time compete for the CPU, and can fail over the same files, ports or databases. vibe-validate therefore lets one run at a time execute steps. A second run waits, and then usually finds that the first one already recorded what it needs.

A run that needs to execute nothing never waits: when every step already has a pass, `validate` answers at once, and so do `validate --check` and `state`.

## What is locked together

<!-- config:partial -->
```yaml
locking:
  concurrencyScope: directory  # default
```

| `concurrencyScope` | Runs wait for each other when | Choose it when |
|---|---|---|
| `directory` (default) | they use the same configuration folder | nothing outside the folder is shared. Worktrees validate in parallel |
| `project` | they belong to the same project, in any clone or worktree of yours on this machine | the tests share a port, a database or another global resource |

With `project`, the project is identified by the name of the repository in the URL of the `origin` remote, else by the `name` in `package.json`. Set `projectId` when neither exists, or when two projects have the same name:

<!-- config:partial -->
```yaml
locking:
  concurrencyScope: project
  projectId: my-app
```

A lock works between runs of the same user on the same machine.

## How long a run waits

`validate` and `pre-commit` wait up to 300 seconds. Then they run the steps without the lock and say so. Such a run records its failures but not its passes, because the two runs may have disturbed each other.

If your steps take longer than that, wait longer:

```bash
vibe-validate validate --wait-timeout 900
```

`--wait-timeout 0` tries once and does not wait.

## Not waiting: `--no-wait`

`validate --no-wait` stops with exit code `3` and the verdict `NOT VERIFIED` when steps have to run and another run holds the lock. It exits `0` or `1` as usual in every other case.

Exit code `3` means that nothing was checked. Never treat it as a pass in a gate: a hook that must stop bad code runs `validate` without the option.

A background hook that has nothing to add while another run is busy can end quietly:

```bash
#!/bin/sh
rc=0
npx vibe-validate validate --no-wait || rc=$?
[ "$rc" -eq 3 ] && exit 0
exit "$rc"
```

## Running without a lock

| | Waits | Records passes |
|---|---|---|
| `validate --no-lock` | no | no |
| `locking.enabled: false` in the configuration | no | yes |

Use `--no-lock` for a single run that you want beside another one. Set `enabled: false` only when runs can never overlap, or cannot disturb each other. In CI neither is needed: a job that is alone gets the lock at once.

## When a run ends early

Ctrl-C and SIGTERM stop the steps and free the lock. After a crash the lock stays behind, but it is no longer refreshed, and the next run takes it over after about a minute. You do not have to delete anything.

The locks are in the folder `locks` of your [private temp folder](vv-temp-dir-env-var.md#where-the-files-are). When vibe-validate cannot use that folder, it runs without the lock and tells you how to fix it.

## Related documentation

- [Caching](caching-internals.md) - when a pass is recorded and used
- [Configuration reference](skills/setting-up-projects/configuration-reference.md)
- [Pre-commit validation](getting-started.md#pre-commit-validation)

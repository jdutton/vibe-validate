# Troubleshooting

Start with `npx vibe-validate doctor`. It checks the installation, the configuration, git and the hooks, and says how to fix what it finds.

## Steps run again although nothing changed

See [A step always runs again](caching-internals.md#a-step-always-runs-again). You do not need a clean working tree: uncommitted and untracked files are part of the content that a pass belongs to.

## Validation passed, but something is broken

The cause is usually something vibe-validate [cannot see](caching-internals.md#what-it-cannot-see), such as an ignored file. Run every step again:

```bash
vibe-validate validate --force
```

## It passes here and fails in CI

- Compare the suites. The last line of both runs says `suite=...`. Run the one CI uses: `vibe-validate validate --suite <name>`.
- Compare the Node.js versions, shown in the same line.
- Look at environment variables, time zone, upper and lower case in file names, and files that are ignored and therefore missing in CI.

See [Debugging CI failures](ci-debugging.md).

## The verdict is `NOT VERIFIED`

Nothing failed, but some steps have no recorded pass. After `--check` or `state`, run `vibe-validate validate`. After `--no-wait` (exit code `3`), another run holds the [lock](locking-configuration.md#not-waiting---no-wait).

## Errors are not extracted

A command fails, but `totalErrors` is `0`. Look at `metadata.detection.extractor` in the output. `generic` means that no extractor knows this tool; you can [write one](extending-extraction.md). The complete output is in the files listed under `outputFiles`.

## A command works alone, but fails in vibe-validate

- It asks for input. Commands run without a terminal; use an option such as `--yes`.
- In a git hook, git sets variables such as `GIT_DIR`. vibe-validate removes them for the steps, so a script that relies on them does not find them.
- It uses another folder. Steps run in the folder of the configuration, or in their `cwd`.

## "No configuration file found"

The file must be named `vibe-validate.config.yaml` and be in the current folder or one above it. `vibe-validate init` creates it.

## The configuration is refused after an update

See [Migrating to vibe-validate 0.21](migration-0.21.md).

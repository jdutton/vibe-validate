# The `run` command

`vibe-validate run` runs any command and replaces its output with a short YAML summary: the exit code, the errors with file and line, and the paths of the complete output. That saves a coding assistant from reading hundreds of lines. A pass is cached, so running the same command on unchanged files answers at once.

It needs no configuration, only a git repository for the cache:

```bash
npx vibe-validate run npm test
vv run pytest tests/ --cov=src
vv run cargo test --all-features
vv run go test ./...
vv run npx tsc --noEmit
```

Do not use it for commands that ask for input or never end, such as watch modes.

## Options

Options of `run` come before the command. Everything after the first word of the command belongs to the command.

```bash
vv run --force npm test             # run even when a pass is cached
vv run --check npm test             # ask the cache only: exit 0 with the result, or 1
vv run --cwd packages/cli npm test  # another folder inside the repository
vv run --tail 20 npm test           # also show the last lines of the output, on stderr
vv run --head 20 npm test
vv run --verbose npm test           # also show the complete output, on stderr
```

## Output

```yaml
---
command: npx vitest run test.ts
exitCode: 1
durationSecs: 2.5
timestamp: 2026-02-05T14:31:10.000Z
treeHash: 8255ab0bd5bbd672d151c70b2c00dc920ed3cd20
extraction:
  summary: 1 test failed
  totalErrors: 1
  errors:
    - file: test.ts
      line: 42
      message: "expected 5 to equal 3"
  guidance: Fix the failing assertion
  metadata:
    detection:
      extractor: vitest
      confidence: 95
outputFiles:
  combined: /tmp/vibe-validate-1000/runs/2026-02-05/8255ab-14-31-10-combined.jsonl
---
```

- `extraction` is present when the command failed or printed errors. `metadata.detection.extractor` names the extractor; `generic` means that none knows the tool. See [Error extractors](../error-extractors-guide.md) for the supported tools and [Extending extraction](../extending-extraction.md) to add one.
- `isCachedResult: true` marks an answer from the cache.
- `outputFiles` has the complete output. See [Output files](../vv-temp-dir-env-var.md).

stdout holds only the YAML. What a package manager prints before the command (`> pkg@1.0.0 test`) and the output you ask for with `--head`, `--tail` or `--verbose` go to stderr.

## Exit codes

The exit code is that of the command. When a signal ended the command, for example because the machine ran out of memory, it is 128 plus the number of the signal. A mistake in the arguments of `run` itself, such as an unknown option before the command or no command, gives an error on stderr and `1`; nothing runs.

## Caching

A pass is reused when the same command runs in the same folder on the same content. The content is everything git does not ignore, in the whole repository; see [Caching](../caching-internals.md) for what that includes.

A failure is never cached: the command runs again. A pass is not cached either

- when files changed while the command ran, because then it is not clear which content passed,
- when the command starts vibe-validate itself, for example `vv run npm run validate`. `validate` keeps its own results,
- when the state of a submodule cannot be determined.

Unlike `validate`, `run` does not look at the Node.js version or environment variables. Use `--force` after such a change.

The cache is local to your clone. `vibe-validate history list --run` lists it, and `vibe-validate history prune --run` empties it.

## Related documentation

- [CLI reference](../skills/vibe-validate/cli-reference.md)
- [Getting started](../getting-started.md) to check a whole project with `validate`

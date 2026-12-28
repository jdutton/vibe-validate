# Using vibe-validate with coding assistants

A coding assistant works best when it can check its own work, reads short errors, and cannot commit what does not pass. vibe-validate gives it one command for each. This page has the instructions, hooks and code for that; it applies to every assistant that can run shell commands, such as Claude Code, Cursor, Aider and Continue.

Set up the project first: [Getting started](getting-started.md).

## Tell the assistant

Put this in the file your assistant reads, such as `CLAUDE.md`, `AGENTS.md`, `.cursor/rules` or `CONVENTIONS.md`:

```markdown
## Validation

- After a change run `npx vibe-validate validate`. Steps that already passed on this content are skipped.
- When it fails, run `npx vibe-validate state` to read the errors again. Fix them, then validate again.
- Run single commands as `npx vibe-validate run <command>`, for example `npx vibe-validate run npm test`.
- Stage the changes, run `npx vibe-validate pre-commit`, and commit only when it exits 0.
- Never use `git commit --no-verify`, and never change `vibe-validate.config.yaml` to make a check pass.
```

For Claude Code there is also a plugin with skills for these tasks; see the [README](../README.md).

## Stop bad commits

Instructions can be forgotten; a git hook cannot. See [Pre-commit validation](getting-started.md#pre-commit-validation).

## Check when the assistant finishes

Claude Code can run a command each time the assistant is about to stop, and let it continue with the errors when the command exits `2`. Save this as `.claude/hooks/validate.sh`:

```bash
#!/bin/bash
# Continue at most once, so that a failure nobody can fix does not loop
if grep -Eq '"stop_hook_active": *true'; then exit 0; fi

rc=0
npx vibe-validate validate --no-wait >&2 || rc=$?
case "$rc" in
  0|3) exit 0 ;;  # 3: another run is busy, nothing was checked
  *)   exit 2 ;;
esac
```

and register it in `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "bash .claude/hooks/validate.sh", "timeout": 600 }] }
    ]
  }
}
```

Exit code `3` is no pass. It is acceptable here because the commit hook still checks everything. In a hook that is the only gate, leave `--no-wait` out. See [Locking](locking-configuration.md#not-waiting---no-wait).

## Read the result from code

`vibe-validate state` prints what is recorded for the current content as YAML, without running anything. `validate --yaml` runs what is needed and prints the same kind of document on stdout.

<!-- validation-result:example -->
```yaml
passed: false
verdict: failed
checkExitCode: 1
exists: true
suite: default
timestamp: 2026-02-05T14:31:10.000Z
treeHash: 8255ab0bd5bbd672d151c70b2c00dc920ed3cd20
summary: tests failed
failedStep: tests
phases:
  - name: Checks
    passed: false
    durationSecs: 0
    steps:
      - name: lint
        provenance: cached
        durationSecs: 0
        cachedFrom:
          runId: 2026-02-05T14-30-01Z-295abc
          age: 1m
      - name: tests
        provenance: uncovered
        durationSecs: 0
        reason: recorded failure in run 2026-02-05T14-31-10Z-1befa9, nothing executed
        outcome: failed
        extraction:
          summary: 1 test failed
          totalErrors: 1
          errors:
            - file: src/index.test.ts
              line: 42
              message: "expected 5 to equal 3"
suites:
  default: "failed, 1 step: recorded failure in run 2026-02-05T14-31-10Z-1befa9"
```

- **Decide by `verdict`**: `passed`, `failed` or `not-verified`. The last one means that some steps have no answer yet; it is not a failure.
- **Find what to fix by `outcome`**: `failed`, `killed` or `timed-out`. A step with the outcome `stopped` was interrupted because another one failed. `failed-advisory` is a failure that the configuration allows.
- **Do not rely on `passed`, `command` or `exitCode` of a step.** Only steps that ran in this call have them.
- `state` exits `0` whenever it can report. Use `validate --check` for an exit code.

```typescript
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const { stdout } = spawnSync('npx', ['vibe-validate', 'state'], { encoding: 'utf8' });
const state = parse(stdout);

if (state.verdict === 'failed') {
  const toFix = new Set(['failed', 'killed', 'timed-out']);
  for (const step of state.phases.flatMap((phase) => phase.steps)) {
    if (!toFix.has(step.outcome)) continue;
    for (const error of step.extraction?.errors ?? []) {
      console.log(`${step.name}: ${error.file}:${error.line} ${error.message}`);
    }
  }
}
```

## Exit codes

| Command | `0` | `1` | `2` | `3` |
|---|---|---|---|---|
| `validate` | passed | failed, or the configuration cannot be used | - | only with `--no-wait`: another run is busy, nothing was checked |
| `validate --check` | every step has a pass | a failure is recorded | no answer for at least one step | - |
| `pre-commit` | passed | refused | - | - |

`run` returns the exit code of its command. Codes from `129` mean that a signal ended the run.

## Several assistants at once

Give each its own git worktree. They validate at the same time without waiting for each other, and share what passed: a step that passed on the same content in one worktree is not run again in another. When the tests share a port or a database, set the [lock](locking-configuration.md#what-is-locked-together) to the whole project.

## Related documentation

- [The `run` command](commands/run.md)
- [Error extractors](error-extractors-guide.md)
- [CLI reference](skills/vibe-validate/cli-reference.md)

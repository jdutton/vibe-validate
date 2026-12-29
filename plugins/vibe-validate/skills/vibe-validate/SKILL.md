---
name: vibe-validate
description: Use when starting vibe-validate work or picking a sub-skill. Router
  for the validate/fix loop, project setup, cache and locking, work recovery,
  extractor authoring, PR/CI monitoring, and non-Claude agent integration.
---

# vibe-validate

**vibe-validate** is a git-aware validation orchestration tool for LLM-assisted development. It runs your existing build, lint, test and typecheck commands and reports failures as short, structured YAML that an agent can read cheaply. It records which steps passed for which files, and skips a step only when the same step already passed for the same files on the same runtime. A failed step always runs again.

A project can group its steps into **suites**, for example a quick one for commits and the full set for CI (0.21 and later). A run ends as `PASSED`, `FAILED` or `NOT VERIFIED`; the last is never a pass.

This is a router skill. Load the sibling sub-skill that matches the work at hand — each sub-skill owns one slice of vibe-validate's surface and is designed to be pulled in on demand.

## When to use vibe-validate

Good fits:

- TypeScript/JavaScript monorepos where an AI agent iterates tight on build/lint/test cycles
- Projects that want one cached entry point in front of many validators (eslint, vitest, tsc, etc.)
- Heterogeneous repos (TS plus Python/Rust/Go) where a shared orchestrator beats per-language glue
- Teams adopting confidence checkpoints (pre-commit, pre-push, ad-hoc, or agent-driven) without mandating one shape
- Workflows that need snapshots of worktree state for safe recovery after agent edits

Poor fits:

- Single-script one-offs where a raw `npm test` is sufficient
- Projects with no CI-style validation surface to orchestrate
- Teams unwilling to express their validation as structured steps in a YAML config

## Picking a sub-skill

| If you're working on... | Load |
|---|---|
| The day-to-day validate/fix/revalidate loop — `vv validate`, `vv pre-commit`, `vv state`, `vv run` | `vibe-validate:vv-validate-dev-loop` |
| Setting up vibe-validate in a repo — `vv init`, `vv doctor`, config schema, suites, heterogeneous languages, dep-lock checks | `vibe-validate:setting-up-projects` |
| A step that ran again or was skipped unexpectedly, or runs that wait for each other | `vibe-validate:caching-and-locking` |
| Recovering lost work from validation snapshots | `vibe-validate:recovering-work` |
| Validation fails but produces no extracted errors — custom extractor authoring | `vibe-validate:authoring-extractors` |
| Monitoring PR/CI status, debugging CI failures | `vibe-validate:vv-watch-pr` |
| Configuring vibe-validate for non-Claude tools (Cursor, Aider, Continue) | `vibe-validate:integrating-agents` |

## CLI surface at a glance

```bash
vv --help                 # top-level help
vv validate               # run the steps that have not passed for these files
vv pre-commit             # for a git hook: branch and secret checks, then validation
vv state                  # the recorded result for these files (runs nothing)
vv run <cmd>              # wrap any command for LLM error extraction
vv init                   # initialize vibe-validate.config.yaml
vv doctor                 # setup diagnostics
vv watch-pr               # monitor PR/CI
vv history                # validation history
vv snapshot               # show current worktree snapshot
vv create-extractor       # scaffold a custom extractor
```

Each sub-skill covers its slice of the CLI in depth — don't memorize this table, load the sub-skill when you need detail.

## Getting started

For a first-time adoption walkthrough, see `adoption-guide.md` in this directory. For full CLI syntax with every flag and exit code, see `cli-reference.md` in this directory.

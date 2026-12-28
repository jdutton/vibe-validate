# CLI Reference

> **Complete command-line reference for vibe-validate**
>
> **This document is auto-synced with `vibe-validate --help --verbose` output**
>
> The content below is the exact output from running `vibe-validate --help --verbose`. This ensures perfect accuracy between CLI and documentation.

---
# vibe-validate CLI Reference

> Agent-friendly validation framework with git tree hash caching

## Usage

```bash
vibe-validate <command> [options]
```

## Commands

### `validate`

Run validation with git tree hash caching. Spawned steps run with GIT_* env vars stripped to prevent parent-repo corruption when invoked as a git hook (see docs/skills/vibe-validate/git-hook-safety.md).

**What it does:**

1. Calculates git tree hash of working directory
2. Asks the ledger which steps of the suite already passed on it
3. If all did: exits immediately (sub-second)
4. Otherwise: runs the steps that are not covered, the steps those depend on, and the steps that depend on them
5. Records what ran for the next run

**Exit codes:**

- `0` - Validation passed (or cached pass)
- `1` - Validation failed, a configuration or usage error, or nobody reads the output any more: then the running steps were stopped, and nothing was recorded
- `2` - With --check only: no recorded result for this tree
- `3` - With --no-wait only: nothing ran, because another run holds the lock and this tree is not covered
- `129` - Terminal closed: the running steps were stopped, and nothing was recorded
- `130` - Ctrl-C: the same
- `131` - Ctrl-\: the same
- `143` - SIGTERM: the same

**Creates/modifies:**

- The ledger, under refs/vibe-validate/ledger

**Options:**

- `-f, --force` - Force validation even if already passed
- `-v, --verbose` - Show detailed progress and output
- `-y, --yaml` - Output validation result as YAML to stdout
- `-c, --check` - Check if validation has already passed (do not run)
- `-d, --debug` - Create output files for all steps (for debugging)
- `--retry-failed` - Run only the steps without a recorded pass and those they depend on, and say when there is nothing to retry
- `--no-lock` - Run without the lock, even while another run holds it; no pass is recorded
- `--no-wait` - Exit 3 at once, running nothing, if steps need to run while another run holds the lock (for background hooks)
- `--wait-timeout <seconds>` - Maximum time to wait for another run (0: try once); after it, run without the lock and record no pass (default: 300)
- `--suite <name>` - Suite to use, from validation.suites in the config

**Examples:**

```bash
vibe-validate validate              # Use cache if available
vibe-validate validate --force      # Always run validation
vibe-validate validate --check      # Just check if already passed
```

---

### `init`

Initialize vibe-validate configuration

**What it does:**

Creates vibe-validate.config.yaml in project root
Optionally sets up pre-commit hooks
Optionally creates GitHub Actions workflow

**Exit codes:**

- `0` - Configuration created successfully
- `1` - Failed (config exists without --force, or invalid template)

**Creates/modifies:**

- vibe-validate.config.yaml (unless only --setup-hooks or --setup-workflow is given)
- .husky/pre-commit (with --setup-hooks)
- .github/workflows/validate.yml (with --setup-workflow)

**Options:**

- `-t, --template <name>` - Template to use (minimal|typescript-library|typescript-nodejs|typescript-react)
- `-f, --force` - Overwrite existing configuration
- `--dry-run` - Preview changes without writing files
- `--setup-hooks` - Install pre-commit hook
- `--setup-workflow` - Create GitHub Actions workflow
- `--fix-gitignore` - No effect: vibe-validate writes no state file

**Examples:**

```bash
vibe-validate init  # Uses minimal template
vibe-validate init --template typescript-nodejs
vibe-validate init --template typescript-nodejs --setup-workflow --setup-hooks
vibe-validate init --force --template typescript-react  # Overwrite existing
```

---

### `pre-commit`

Run branch sync check + validation (recommended before commit). Spawned steps run with GIT_* env vars stripped to prevent parent-repo corruption when invoked as a git hook (see docs/skills/vibe-validate/git-hook-safety.md).

**What it does:**

1. Checks for partially staged files in the repository being committed (fails if there are any, or if git cannot tell)
2. Fetches only the refs the enabled sync guards need (skipped when both are off)
3. Checks if the branch is behind its remote tracking branch (warns by default)
4. Checks if the branch is behind the base branch, e.g. origin/main (warns by default)
5. Runs secret scanning (if enabled in config)
6. Validates the suite in hooks.preCommit.suite (default when no suites are declared); unless this tree is covered, the dependency lock check (a frozen-lockfile install) runs first. VV_DEBUG=1 prints how long each step took

**Exit codes:**

- `0` - The suite passed (and no sync guard set to `block` was violated). The last lines say whether the commit is safe
- `1` - The suite failed, secrets detected, files partially staged (or git could not tell), a `block` sync guard was violated, `--suite` was given after `--`, or nobody reads the output any more while steps run: then they were stopped, and nothing was recorded
- `129` - Terminal closed: the running steps were stopped, and nothing was recorded
- `130` - Ctrl-C: the same
- `131` - Ctrl-\: the same
- `143` - SIGTERM: the same

**When to use:** Run before every commit to ensure code is validated and in sync

**Options:**

- `--skip-sync` - Skip the base-branch sync check and its network fetch (same as hooks.preCommit.baseBranchSync: off)
- `-v, --verbose` - Show detailed progress and output
- `--suite <name>` - Suite to use, from validation.suites in the config

**Error recovery:**

If **branch behind**:
```bash
git merge origin/main
Or set hooks.preCommit.baseBranchSync: off to skip the check
vibe-validate pre-commit  # Retry
```

If **partially staged files**:
```bash
git add <file>  # stage the whole file
Or unstage it — validation sees the full file, git commits only the hunk
vibe-validate pre-commit  # Retry
```

If **validation failed**:
```bash
Fix errors shown in output
vibe-validate pre-commit  # Retry
```

**Examples:**

```bash
vibe-validate pre-commit  # Standard pre-commit workflow
vibe-validate pre-commit --skip-sync  # Skip the base-branch sync check and its fetch
```

---

### `state`

Show the recorded validation state of the current tree (or run cache if no config)

**What it does:**

Shows validation pass/fail status
Shows git tree hash (cache key)
Shows when the newest recorded run finished
Shows the recorded errors of a failed step
Shows for every declared suite whether it is covered

**Exit codes:**

- `0` - It reported, whatever the verdict, also when nothing is recorded. When the config or the ledger could not be used, `error` in the document says so
- `1` - It could not report: a usage or git error, or --suite with a config that cannot be used

**When to use:** Debug why validation is cached/not cached, or see errors without re-running

**Options:**

- `-v, --verbose` - Add a readable summary after the YAML
- `-y, --yaml` - Print only YAML on stdout; a summary asked for with --verbose goes to stderr
- `--runs` - Show only run cache (not validation history)
- `--all` - Show both validation history and run cache
- `--suite <name>` - Suite to use, from validation.suites in the config

**Examples:**

```bash
vibe-validate state           # Show current state
vibe-validate state --verbose # Add a readable summary
```

---

### `snapshot`

Show current worktree snapshot and recovery instructions

**Options:**

- `-v, --verbose` - Show detailed snapshot information

---

### `sync-check`

Check if branch is behind remote main branch

**What it does:**

Checks if current branch is behind remote main
Compares local and remote commit histories
Reports sync status

**Exit codes:**

- `0` - Up to date or no remote tracking
- `1` - Branch is behind (needs merge)
- `2` - Git command failed

**Options:**

- `--main-branch <branch>` - Main branch name (overrides config)
- `--remote-origin <remote>` - Remote origin name (overrides config)
- `--yaml` - Output YAML only (no human-friendly display)

**Error recovery:**

If **branch behind (exit 1)**:
```bash
git fetch origin
git merge origin/main  # or git rebase origin/main
Resolve conflicts if any
vibe-validate pre-commit  # Retry
```

**Examples:**

```bash
vibe-validate sync-check
vibe-validate sync-check --yaml  # YAML output only
```

---

### `cleanup`

Comprehensive branch cleanup with GitHub integration

**What it does:**

1. Finds the default branch (from origin/HEAD)
2. Switches to it if the current branch is merged or needs review
3. Deletes, without asking, every local branch merged into it that has no unpushed commits
4. Lists old unmerged branches that this clone has no remote copy of, for review; it does not delete those
5. Reports what it did. With --dry-run it only reports: it switches and deletes nothing

**Exit codes:**

- `0` - Cleanup successful
- `1` - Failed (gh CLI missing, default branch unknown, git errors)

**When to use:** After PR merge to clean up local branches

**Options:**

- `--dry-run` - Preview which branches would be deleted without modifying anything

**Examples:**

```bash
vibe-validate cleanup --dry-run  # Preview
vibe-validate cleanup            # Delete
```

---

### `cleanup-temp`

Clean up old temporary output files

**Options:**

- `--older-than <days>` - Delete output older than N days (default: 7)
- `--all` - Delete all temp files regardless of age
- `--dry-run` - Show what would be deleted without actually deleting
- `--yaml` - Output YAML only (no human-friendly display)

---

### `config`

Show or validate vibe-validate configuration

**What it does:**

Shows resolved configuration
Validates configuration structure
Displays all configuration settings

**Exit codes:**

- `0` - Configuration valid
- `1` - Configuration invalid or not found

**Options:**

- `--validate` - Validate configuration only (exit 0 if valid, 1 if invalid)
- `-v, --verbose` - Show detailed configuration with explanations

**Examples:**

```bash
vibe-validate config            # Show config
vibe-validate config --validate # Validate only
```

---

### `generate-workflow`

Generate GitHub Actions workflow from vibe-validate config

**What it does:**

Generates .github/workflows/validate.yml from config
Generates single validate job matching local behavior
Supports matrix strategy for multiple Node/OS versions
Can check if workflow is in sync with config

**Exit codes:**

- `0` - Workflow generated (or in sync with --check)
- `1` - Generation failed (or out of sync with --check)

**Creates/modifies:**

- .github/workflows/validate.yml

**Options:**

- `--check` - Check if workflow is in sync with config (exit 0 if in sync, 1 if not)
- `--dry-run` - Show generated workflow without writing to file
- `--coverage` - Enable coverage reporting (Codecov)
- `--node-versions <versions>` - Node.js versions to test (comma-separated, default: ci.nodeVersions, else the version in package.json engines, else 22)
- `--os <systems>` - Operating systems to test (comma-separated, default: "ubuntu-latest")
- `--fail-fast` - Fail fast in matrix strategy (default: false)

**Examples:**

```bash
vibe-validate generate-workflow
vibe-validate generate-workflow --node-versions 20,22 --os ubuntu-latest,macos-latest
vibe-validate generate-workflow --check  # Verify workflow is up to date
```

---

### `doctor`

Diagnose vibe-validate setup and environment (run after upgrading)

**What it does:**

Checks Node.js version (20+)
Verifies git repository exists
Checks package manager availability
Validates configuration file
Checks pre-commit hook setup
Verifies GitHub Actions workflow

**Exit codes:**

- `0` - All critical checks passed
- `1` - One or more critical checks failed

**When to use:** Diagnose setup issues or verify environment before using vibe-validate

**Options:**

- `--yaml` - Output YAML only (no human-friendly display)
- `-v, --verbose` - Show every check, not only failing ones and ones with a recommendation

**Examples:**

```bash
vibe-validate doctor         # Run diagnostics
vibe-validate doctor --yaml # YAML output only
```

---

### `watch-pr`

Monitor PR checks with auto-polling, error extraction, and flaky test detection (use after creating PR, run after each push)

**What it does:**

1. Detects PR from current branch (or uses provided PR number)
2. Polls CI provider (GitHub Actions) for check status
3. Shows real-time progress of all matrix jobs
4. On failure: fetches logs and extracts vibe-validate state file
5. Provides actionable recovery commands
6. Exits when all checks complete or timeout reached

**Exit codes:**

- `0` - All checks passed
- `1` - One or more checks failed
- `2` - Timeout reached before completion

**When to use:** Monitor CI checks in real-time after pushing to PR, especially useful for AI agents

**Options:**

- `--yaml` - Force YAML output (auto-enabled on failure)
- `--repo <owner/repo>` - Repository (default: auto-detect from git remote)
- `--history` - Show historical runs for the PR with pass/fail summary
- `--run-id <id>` - Watch specific run ID instead of latest (useful for testing failed runs)
- `--timeout <seconds>` - Maximum polling time in seconds (default: 600 = 10 min)
- `--poll-interval <seconds>` - Polling frequency in seconds (default: 10)
- `--fail-fast` - Exit immediately on first check failure after extraction (no polling)

**Error recovery:**

If **check fails**:
```bash
# View validation result from YAML output
vibe-validate watch-pr 42 --yaml | yq '.failures[0].validationResult'

# Re-run failed check
gh run rerun <run-id> --failed
```

If **no PR found**:
```bash
# Create PR first
gh pr create

# Or specify PR number explicitly
vibe-validate watch-pr 42
```

**Examples:**

```bash
git push origin my-branch
vibe-validate watch-pr              # Auto-detect PR
vibe-validate watch-pr 42           # Watch specific PR
vibe-validate watch-pr --yaml      # YAML output only
vibe-validate watch-pr --fail-fast  # Exit on first failure
vibe-validate watch-pr --timeout 600  # 10 minute timeout
```

---

### `history`

View and manage validation history stored in git

---

### `run`

Run a command and extract LLM-friendly errors (with smart caching). Spawned steps run with GIT_* env vars stripped to prevent parent-repo corruption when invoked as a git hook (see docs/skills/vibe-validate/git-hook-safety.md).

**What it does:**

1. Executes command in shell subprocess
2. Captures stdout and stderr output
3. Auto-detects format (vitest, jest, tsc, eslint, etc.)
4. Extracts errors using appropriate extractor
5. Outputs structured YAML with error details
6. Passes through exit code from command

**Exit codes:**

- `0` - Command succeeded
- `1` - Command failed (same code as original command)
- `129` - Terminal closed: the command was stopped, and no result was printed or cached
- `130` - Ctrl-C: the same
- `131` - Ctrl-\: the same
- `143` - SIGTERM: the same

**When to use:** Run individual tests or validation steps with LLM-friendly error extraction

**Options:**

- `--check` - Check if cached result exists without executing
- `--force` - Force execution and update cache (bypass cache read)
- `--cwd <directory>` - Run in this folder, given relative to the git root (default: the current folder)
- `--head <lines>` - Display first N lines of output after YAML (on stderr)
- `--tail <lines>` - Display last N lines of output after YAML (on stderr)
- `--verbose` - Display all output after YAML (on stderr)

**Examples:**

```bash
vibe-validate run "npx vitest test.ts"           # Single test file
vibe-validate run "npx vitest -t 'test name'"    # Specific test
vibe-validate run "pnpm --filter @pkg test"    # Package tests
vibe-validate run "npx tsc --noEmit"           # Type check
vibe-validate run "pnpm lint"                  # Lint
```

---

### `create-extractor`

Create a new extractor plugin from template

**Options:**

- `--description <desc>` - Plugin description
- `--author <author>` - Author name and email
- `--detection-pattern <pattern>` - Detection keyword or pattern
- `--priority <number>` - Detection priority (higher = check first)
- `-f, --force` - Overwrite existing plugin directory
- `--dry-run` - Show which files would be created without writing anything

---

## Global Options

- `-V, --version` - Show vibe-validate version
- `-v, --verbose` - Show detailed output (use with --help for this output)
- `-h, --help` - Show help for command

## Files

| File | Purpose |
|------|---------|
| `vibe-validate.config.yaml` | Configuration (required) |
| `refs/vibe-validate/ledger` | What each validation run recorded (local, auto-created) |
| `.github/workflows/validate.yml` | CI workflow (optional, generated) |
| `.husky/pre-commit` | Pre-commit hook (optional, setup via init) |

## Common Workflows

### First-time setup

```bash
vibe-validate init --template typescript-nodejs --setup-workflow
git add vibe-validate.config.yaml .github/workflows/validate.yml
git commit -m "feat: add vibe-validate"
```

### Before every commit (recommended)

```bash
vibe-validate pre-commit
# If fails: fix errors and retry
```

### After PR merge

```bash
vibe-validate cleanup --dry-run  # Preview
vibe-validate cleanup            # Delete merged local branches, without asking
```

### Check validation state

```bash
vibe-validate state --verbose
# Debug why validation failed
```

### Force re-validation

```bash
vibe-validate validate --force
# Bypass cache, always run
```

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Failure (validation failed, sync check failed, invalid config) |
| `2` | Error (git command failed, file system error) |

## Caching

- **Cache key**: Git tree hash of your tracked + untracked files
- **Cache hit**: Validation skipped (sub-second)
- **Cache miss**: Full validation runs (~60-90s)
- **Invalidation**: Any change to a file the key covers
- **Not covered**: ignored paths (.gitignore, .git/info/exclude, or your global
  excludes file) and state outside the repo. Changing those does NOT invalidate
  the cache — re-run with `vibe-validate validate --force` to bypass it.

---

For more details: https://github.com/jdutton/vibe-validate
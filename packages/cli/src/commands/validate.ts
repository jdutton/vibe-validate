/**
 * Validate Command
 *
 * Runs validation phases with git tree hash caching and history recording.
 */

import type { Command } from 'commander';

import { addSuiteOption, rejectPositionalArgs, resolveSuiteOrExit } from '../utils/suite-option.js';
import { runValidateWorkflow } from '../utils/validate-workflow.js';
import { withValidationLock } from '../utils/validation-lock-wrapper.js';

export function validateCommand(program: Command): void {
  const cmd = program
    .command('validate')
    .description('Run validation with git tree hash caching. Spawned steps run with GIT_* env vars stripped to prevent parent-repo corruption when invoked as a git hook (see docs/skills/vibe-validate/git-hook-safety.md).')
    .option('-f, --force', 'Force validation even if already passed')
    .option('-v, --verbose', 'Show detailed progress and output')
    .option('-y, --yaml', 'Output validation result as YAML to stdout')
    .option('-c, --check', 'Check if validation has already passed (do not run)')
    .option('-d, --debug', 'Create output files for all steps (for debugging)')
    .option('--retry-failed', 'Retry only failed steps from previous validation')
    .option('--no-lock', 'Allow concurrent validation runs (disables single-instance mode)')
    .option('--no-wait', 'Exit immediately if validation is already running (for background hooks)')
    .option('--wait-timeout <seconds>', 'Maximum time to wait for running validation (default: 300)', '300')
    // Accepted here so the action can refuse them with a message about --suite
    .allowExcessArguments(true);

  addSuiteOption(cmd)
    .action(async (options) => {
      try {
        rejectPositionalArgs(cmd.args);

        // Normalize conflicting options
        // When using --check (just checking state, not running validation):
        // - lock is meaningless (no validation process to lock)
        // - force is meaningless (no validation to force)
        if (options.check) {
          options.lock = false;
          options.force = false;
        }

        // Default behavior: lock is enabled (single-instance mode)
        // Users can opt out with --no-lock for concurrent runs
        if (options.lock === undefined) {
          options.lock = true;
        }

        // Use validation lock wrapper to handle config, context, and locking
        const result = await withValidationLock(
          {
            lockEnabled: options.lock,
            waitEnabled: options.wait !== false,
            waitTimeout: Number.parseInt(options.waitTimeout, 10) || 300,
            yaml: options.yaml,
            checkRequest: (config) => {
              resolveSuiteOrExit(config, options.suite, options.check ? 'check' : 'validate');
            },
          },
          async ({ config, configDir, context, treeHashResult }) => {
            // CRITICAL (Issue #129): Change to project root directory
            // This ensures validation steps run in the project root (where config lives),
            // not in process.cwd() where the user happens to be
            const originalCwd = process.cwd();
            try {
              // Only chdir if configDir is different from current directory
              if (configDir !== originalCwd) {
                process.chdir(configDir);
              }

              // Run shared validation workflow
              return await runValidateWorkflow(config, {
                force: options.force,
                verbose: options.verbose,
                yaml: options.yaml,
                check: options.check,
                debug: options.debug,
                retryFailed: options.retryFailed,
                context,
                treeHashResult,
              });
            } finally {
              // Always restore original directory, even on error
              if (configDir !== originalCwd) {
                process.chdir(originalCwd);
              }
            }
          }
        );

        // A replayed failure is still a failure. Whether the verdict was just
        // computed or read back from a note changes how it is *reported*, never
        // what it means — `vv validate && git push` has to see a non-zero exit
        // either way, and `pre-commit` already exits 1 on this same result.
        //
        // Cached PASSES return normally so Commander exits 0 on its own; that
        // also keeps the happy path free of a process.exit for tests to trap.
        if (!result.isCachedResult || !result.passed) {
          process.exit(result.passed ? 0 : 1);
        }
      } catch (error) {
        // Re-throw process.exit errors (for testing)
        if (error instanceof Error && error.message.startsWith('process.exit')) {
          throw error;
        }
        // Error already logged by runValidateWorkflow
        process.exit(1);
      }
    });
}

/**
 * Show verbose help with detailed documentation
 */
export function showValidateVerboseHelp(): void {
  console.log(`# validate Command Reference

> Run validation with git tree hash caching

## Overview

The \`validate\` command is the core of vibe-validate. It executes your validation pipeline (linting, testing, type-checking, etc.) and uses git tree hashes for intelligent caching.

## How It Works

1. **Calculates git tree hash** of working directory (tracked and untracked files; ignored paths excluded)
2. **Checks if hash matches cached state** (from previous run)
3. **If match:** Exits immediately with cached result (sub-second)
4. **If no match:** Runs validation pipeline (~60-90s depending on your project)
5. **Caches result** in git notes for next run
6. **Records history** for analysis via \`vibe-validate history\`

## Options

- \`-f, --force\` - Force validation even if already passed (bypasses cache, re-runs everything)
- \`--retry-failed\` - Retry only failed steps from previous validation (preserves passed step cache)
- \`-v, --verbose\` - Show detailed progress and output
- \`-y, --yaml\` - Output validation result as YAML to stdout (LLM-friendly)
- \`-c, --check\` - Check if validation has already passed without running
- \`--suite <name>\` - Suite to use, from \`validation.suites\` in the config. Without it, \`default\`: \`vibe-validate validate\` is \`vibe-validate validate --suite default\`. An undeclared suite exits 1 and lists the declared ones

## Exit Codes

- \`0\` - Validation passed (or cached pass)
- \`1\` - Validation failed, or a configuration or usage error
- \`2\` - With \`--check\` only: no recorded result for this tree

## Examples

\`\`\`bash
# Standard usage (uses cache if available)
vibe-validate validate

# Force re-validation (bypass cache, re-runs everything)
vibe-validate validate --force

# Retry only failed steps (fast recovery from transient failures)
vibe-validate validate --retry-failed

# Check status without running
vibe-validate validate --check

# YAML output for AI agents
vibe-validate validate --yaml

# Verbose output with YAML result
vibe-validate validate --verbose --yaml
\`\`\`

## --force vs --retry-failed

Both flags bypass the cached result, but they differ in scope:

| Flag | Re-runs | Preserves cache | Use when |
|------|---------|-----------------|----------|
| \`--force\` | All steps | No | Config changed, need clean run |
| \`--retry-failed\` | Failed steps only | Yes (passed steps) | Transient failure, flaky test |

\`--retry-failed\` also detects flakiness: if a step that failed on the previous run now passes without code changes, it warns you about potential non-deterministic behavior.

## Caching Behavior

### Cache Key
- Based on **git tree hash** (not commit SHA)
- Covers **tracked and untracked files** in the working tree
- **Excludes ignored paths**, by design: secrets and per-developer build
  artifacts are never checksummed, and the cache stays shareable between
  developers whose ignored files differ. "Ignored" means by any source —
  \`.gitignore\`, \`.git/info/exclude\`, or your global excludes file
- Deterministic: same content = same hash

### Cache Hit
- Validation result found for current tree hash
- Exits in sub-second time
- Shows: "✓ Validation already passed for tree <hash>"

### Cache Miss
- No result found for current tree hash
- Runs full validation pipeline
- Typical duration: 60-90s

### Cache Invalidation
- Any change to a tracked or untracked file (content or path)
- Adding/removing those files
- Modifying .gitignore

Changing an ignored path does **not** invalidate the cache, since those paths
are not part of the key. So a step that inspects ignored working-tree
state can produce a result that cleaning up that state will not invalidate.
Re-run it explicitly with \`--force\` (everything), or — when the stale result
was a failure — \`--retry-failed\` (failed steps only).

## YAML Output Mode

When using \`--yaml\`, output is split:

**stderr** (human-readable progress):
\`\`\`
phase_start: Pre-Qualification
🔍 Running Pre-Qualification...
✅ TypeScript - PASSED
phase_complete: Pre-Qualification (passed)
\`\`\`

**stdout** (machine-parseable YAML):
\`\`\`yaml
---
passed: true
timestamp: 2025-10-23T14:30:00Z
treeHash: 2b62c71a3f...
duration: 62.4
\`\`\`

This design:
- ✅ Humans see progress in real-time (stderr)
- ✅ LLMs parse structured result (stdout)
- ✅ 90% smaller than verbose logs

## Integration with Other Commands

- \`vibe-validate state\` - View cached result
- \`vibe-validate state --verbose\` - See full error details
- \`vibe-validate history list\` - View validation timeline
- \`vibe-validate pre-commit\` - Runs sync-check + validate

## Common Workflows

### Development workflow
\`\`\`bash
# Make changes
# ...

# Run validation (uses cache if no changes)
vibe-validate validate

# If fails, fix errors and retry
vibe-validate validate
\`\`\`

### Debugging workflow
\`\`\`bash
# Why did validation fail?
vibe-validate state --verbose

# View history
vibe-validate history list

# Force fresh validation
vibe-validate validate --force
\`\`\`

### AI agent workflow
\`\`\`bash
# Run validation
vibe-validate validate --yaml 2>&1 | sed -n '/^---$/,$p' | tail -n +2

# Or use state command
vibe-validate validate
vibe-validate state --yaml
\`\`\`

## Performance

| Scenario | Duration | Notes |
|----------|----------|-------|
| Cache hit | Sub-second | Cached result found |
| Cache miss | ~60-90s | Full validation run |
| Force flag | ~60-90s | Cache bypassed |

## Files Created/Modified

- \`refs/notes/vibe-validate/validate\` - Validation history (git notes, auto-created)

## Error Recovery

If validation fails:
1. Check error details: \`vibe-validate state --verbose\`
2. Fix errors shown in output
3. Re-run: \`vibe-validate validate\`
4. Verify: \`vibe-validate state\`
`);
}

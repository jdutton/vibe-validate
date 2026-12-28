/**
 * Validate Command
 *
 * Runs validation phases with git tree hash caching and history recording.
 */

import { InvalidArgumentError, type Command } from 'commander';

import { checkValidationStatus } from '../utils/check-validation.js';
import { reportUnusableConfig } from '../utils/config-error-reporter.js';
import { loadConfigWithDir } from '../utils/config-loader.js';
import { detectContext } from '../utils/context-detector.js';
import { inProjectDir } from '../utils/project-dir.js';
import { addSuiteOption, rejectPositionalArgs, resolveSuiteOrExit } from '../utils/suite-option.js';
import { runValidateWorkflow } from '../utils/validate-workflow.js';
import { LOCK_WAIT_SECS } from '../utils/validation-lock-wrapper.js';

function parseWholeSeconds(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('Give a whole number of seconds, 0 or more.');
  return Number(value);
}

export function validateCommand(program: Command): void {
  const cmd = program
    .command('validate')
    .description('Run validation with git tree hash caching. Spawned steps run with GIT_* env vars stripped to prevent parent-repo corruption when invoked as a git hook (see docs/skills/vibe-validate/git-hook-safety.md).')
    .option('-f, --force', 'Force validation even if already passed')
    .option('-v, --verbose', 'Show detailed progress and output')
    .option('-y, --yaml', 'Output validation result as YAML to stdout')
    .option('-c, --check', 'Check if validation has already passed (do not run)')
    .option('-d, --debug', 'Create output files for all steps (for debugging)')
    .option('--retry-failed', 'Run only the steps without a recorded pass, and say when there is nothing to retry')
    .option('--no-lock', 'Run without the lock, even while another run holds it; no pass is recorded')
    .option('--no-wait', 'Exit 3 at once, running nothing, if steps need to run while another run holds the lock (for background hooks)')
    .option('--wait-timeout <seconds>', `Maximum time to wait for another run (0: try once); after it, run without the lock and record no pass (default: ${LOCK_WAIT_SECS})`, parseWholeSeconds, LOCK_WAIT_SECS)
    // Accepted here so the action can refuse them with a message about --suite
    .allowExcessArguments(true);

  addSuiteOption(cmd)
    .action((options) => inProjectDir(async () => {
      try {
        rejectPositionalArgs(cmd.args);

        const loaded = await loadConfigWithDir();
        if (!loaded) {
          await reportUnusableConfig();
          process.exit(1);
        }
        const { config, configDir } = loaded;
        const suite = resolveSuiteOrExit(config, options.suite, options.check ? 'check' : 'validate');

        if (options.check) {
          process.exit(await checkValidationStatus(config, { configDir, suite, yaml: options.yaml }));
        }

        const { exitCode } = await runValidateWorkflow(config, {
          command: 'validate',
          suite,
          configDir,
          force: options.force,
          verbose: options.verbose,
          yaml: options.yaml,
          debug: options.debug,
          retryFailed: options.retryFailed,
          context: detectContext(),
          lock: {
            noLock: options.lock === false,
            noWait: options.wait === false,
            waitSecs: options.waitTimeout,
          },
        });
        process.exit(exitCode);
      } catch (error) {
        // Re-throw process.exit errors (for testing)
        if (error instanceof Error && error.message.startsWith('process.exit')) {
          throw error;
        }
        // Error already logged by runValidateWorkflow
        process.exit(1);
      }
    }));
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
2. **Asks the ledger** which of the suite's steps already passed on this tree, with this runtime
3. **If all did:** exits immediately, runs nothing (sub-second)
4. **Otherwise:** runs the steps that are not covered, plus the steps those need, and shows the rest as CACHED
5. **Records each step that ran** in the ledger for the next run

A recorded failure is never the answer: the step runs again.

## Options

- \`-f, --force\` - Force validation even if already passed (ignores recorded passes, re-runs every step of the suite)
- \`--retry-failed\` - Run only the steps without a recorded pass (as \`validate\` does), and say so when there is nothing to retry
- \`-v, --verbose\` - Show detailed progress and output
- \`-y, --yaml\` - Output validation result as YAML to stdout (LLM-friendly)
- \`-c, --check\` - Check if validation has already passed without running
- \`--suite <name>\` - Suite to use, from \`validation.suites\` in the config. Without it, \`default\`: \`vibe-validate validate\` is \`vibe-validate validate --suite default\`. An undeclared suite exits 1 and lists the declared ones

## Exit Codes

- \`0\` - Validation passed (or cached pass)
- \`1\` - Validation failed, a configuration or usage error, or nobody reads the output any more (\`| head\`): then the running steps were stopped, and nothing was recorded
- \`2\` - With \`--check\` only: no recorded result for this tree
- \`3\` - With \`--no-wait\` only: nothing ran, because another run holds the lock and this tree is not covered
- \`129\`, \`130\`, \`131\`, \`143\` - Terminal closed, Ctrl-C, Ctrl-\\\\ or SIGTERM: the running steps were stopped, and nothing was recorded

## Examples

\`\`\`bash
# Standard usage (uses cache if available)
vibe-validate validate

# Force re-validation (bypass cache, re-runs everything)
vibe-validate validate --force

# Run again after a failure (steps that passed stay cached)
vibe-validate validate --retry-failed

# Check status without running
vibe-validate validate --check

# YAML output for AI agents
vibe-validate validate --yaml

# Verbose output with YAML result
vibe-validate validate --verbose --yaml
\`\`\`

## --force vs --retry-failed

| Flag | Re-runs | Uses recorded passes | Use when |
|------|---------|----------------------|----------|
| \`--force\` | Every step of the suite | No | A pass may be stale (ignored files, state outside the repo) |
| \`--retry-failed\` | Steps without a recorded pass | Yes | Transient failure, flaky test |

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
- Every step of the suite has a recorded pass on this tree and runtime
- Exits in sub-second time, without the dependency lock check
- Ends with: \`PASSED suite=default tree=<hash> node=<version> (0 executed, 12 cached)\`

### Cache Miss
- Says why steps are not covered (never ran, a recorded failure, another runtime)
- Runs those steps, and the steps they need
- Waits for another run in the same project first, and uses what it recorded
- Passes are not recorded when the tree changed during the run, a submodule's state is unknown, or the run had no lock or lost it (unless \`locking.enabled\` is \`false\`)

### Cache Invalidation
- Any change to a tracked or untracked file (content or path)
- Adding/removing those files
- Modifying .gitignore

Changing an ignored path does **not** invalidate the cache, since those paths
are not part of the key. So a step that inspects ignored working-tree
state can produce a result that cleaning up that state will not invalidate.
Re-run it explicitly with \`--force\`.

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
verdict: passed
exitCode: 0
suite: default
timestamp: 2025-10-23T14:30:00Z
treeHash: 2b62c71a3f...
phases: ...
\`\`\`

This design:
- ✅ Humans see progress in real-time (stderr)
- ✅ LLMs parse structured result (stdout)
- ✅ 90% smaller than verbose logs

## Integration with Other Commands

- \`vibe-validate state\` - View cached result
- \`vibe-validate state --verbose\` - See full error details
- \`vibe-validate history list\` - View validation timeline
- \`vibe-validate pre-commit\` - Runs the commit gates, then validates the suite in \`hooks.preCommit.suite\`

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
| Cache miss | ~60-90s | Steps that are not covered run |
| Force flag | ~60-90s | Cache bypassed |

## Files Created/Modified

- \`refs/vibe-validate/ledger\` - What each run recorded (local, auto-created)

## Error Recovery

If validation fails:
1. Check error details: \`vibe-validate state --verbose\`
2. Fix errors shown in output
3. Re-run: \`vibe-validate validate\`
4. Verify: \`vibe-validate state\`
`);
}

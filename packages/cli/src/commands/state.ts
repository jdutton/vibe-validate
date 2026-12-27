/**
 * State Command
 *
 * Display what the ledger already answers of a suite, on the current tree.
 */

import { DEFAULT_SUITE } from '@vibe-validate/config';
import type { ValidationResult } from '@vibe-validate/core';
import { getGitTreeHash, type TreeHashResult } from '@vibe-validate/git';
import {
  getAllRunCacheForTree,
  type RunCacheNote,
} from '@vibe-validate/history';
import chalk from 'chalk';
import type { Command } from 'commander';
import { stringify as stringifyYaml } from 'yaml';

import { getCommandName } from '../utils/command-name.js';
import { reportUnusableConfig } from '../utils/config-error-reporter.js';
import { findConfigPath, loadConfigWithDir } from '../utils/config-loader.js';
import { askLedger } from '../utils/ledger-answer.js';
import { inProjectDir } from '../utils/project-dir.js';
import { buildResultDocument } from '../utils/result-document.js';
import { addSuiteOption, rejectPositionalArgs, resolveSuiteOrExit } from '../utils/suite-option.js';
import { formatTreeHashOutput, cleanRunCacheEntries } from '../utils/tree-hash-output.js';
import { outcomeOf } from '../utils/verdict.js';

export function stateCommand(program: Command): void {
  const cmd = program
    .command('state')
    .description('Show the recorded validation state of the current tree (or run cache if no config)')
    .option('-v, --verbose', 'Add a readable summary after the YAML')
    .option('-y, --yaml', 'Print YAML, which this command always does')
    .option('--runs', 'Show only run cache (not validation history)')
    .option('--all', 'Show both validation history and run cache')
    // Accepted here so the action can refuse them with a message about --suite
    .allowExcessArguments(true);

  addSuiteOption(cmd)
    .action((options) => inProjectDir(async () => {
      try {
        rejectPositionalArgs(cmd.args);
        await executeStateCommand(options, await loadRequestedSuite(options.suite));
      } catch (error) {
        handleStateError(error, options.verbose);
      }
    }));
}

/** The loaded config and the suite to report on; null when no config can be used. */
type RequestedSuite = (NonNullable<Awaited<ReturnType<typeof loadConfigWithDir>>> & { suite: string }) | null;

/**
 * `vv state` works without a config file, where only `default` exists and there
 * is no suite to report on. A config it cannot use stops it only when a suite is
 * asked for by name.
 */
async function loadRequestedSuite(requested: string | undefined): Promise<RequestedSuite> {
  const hasConfig = findConfigPath() !== null;
  const loaded = hasConfig ? await loadConfigWithDir() : null;
  if (hasConfig && !loaded) {
    if (requested === undefined) return null;
    await reportUnusableConfig();
    process.exit(1);
  }
  const suite = resolveSuiteOrExit(loaded?.config ?? null, requested, 'state');
  return loaded && { ...loaded, suite };
}

/**
 * Execute the state command logic
 */
async function executeStateCommand(
  options: { verbose?: boolean; runs?: boolean; all?: boolean },
  requested: RequestedSuite
): Promise<void> {
  const treeHashResult = await getGitTreeHash();
  const treeHash = treeHashResult.hash;

  // Fast path: not in a git repository — skip all history lookups
  if (treeHash === 'unknown') {
    displayNoDataMessage(treeHash, options.verbose);
    process.exit(0);
  }

  const hasConfig = findConfigPath() !== null;
  const showRunsOnly = options.runs === true;
  const showAll = options.all === true;

  // Load data
  const validationHistory = showRunsOnly ? null : loadLedgerState(requested, treeHashResult);
  const runCacheEntries = (showRunsOnly || showAll || (!hasConfig && !validationHistory))
    ? await getAllRunCacheForTree(treeHash)
    : [];

  // Determine output (passing treeHash for consistent structure)
  const output = determineOutput(treeHash, validationHistory, runCacheEntries, showRunsOnly, showAll);

  // Handle no data case
  if (!output) {
    displayNoDataMessage(treeHash, options.verbose);
    process.exit(0);
  }

  // Output YAML and optional verbose summary
  console.log(stringifyYaml(output));

  if (options.verbose) {
    displayVerboseOutput(validationHistory, runCacheEntries, showRunsOnly, showAll);
  }

  process.exit(0);
}

/**
 * What the ledger answers of the suite, or null when it holds nothing for this tree
 */
function loadLedgerState(requested: RequestedSuite, hash: TreeHashResult): ValidationResult | null {
  if (!requested) return null;
  const { request, decision, exists } = askLedger(requested.config, requested.configDir, requested.suite, hash);
  if (!exists) return null;
  const outcome = outcomeOf(request.decision.required, decision);
  return buildResultDocument({ command: 'state', request, decision, outcome, exists });
}

/**
 * Determine what output to show based on data and flags
 * Uses shared formatting logic from tree-hash-output.ts
 */
function determineOutput(
  treeHash: string,
  validationHistory: ValidationResult | null,
  runCacheEntries: RunCacheNote[],
  showRunsOnly: boolean,
  showAll: boolean
): ValidationResult | { runCache: RunCacheNote[] } | Record<string, unknown> | null {
  if (showRunsOnly) {
    return { runCache: cleanRunCacheEntries(runCacheEntries) };
  }

  if (showAll) {
    // Use shared formatting logic - matches history show --all structure exactly
    return formatTreeHashOutput(
      treeHash,
      validationHistory,
      runCacheEntries,
      {
        includeValidation: validationHistory !== null,
        includeRunCache: true,
      }
    );
  }

  if (validationHistory) {
    return validationHistory;
  }

  if (runCacheEntries.length > 0) {
    return { runCache: cleanRunCacheEntries(runCacheEntries) };
  }

  return null;
}

/**
 * Display message when no data is available
 */
function displayNoDataMessage(treeHash: string, verbose?: boolean): void {
  console.log(stringifyYaml({ exists: false, treeHash }));

  if (verbose) {
    const cmd = getCommandName();
    console.log(chalk.gray('ℹ️  No validation or run cache found for current worktree'));
    console.log(chalk.gray(`   Run: ${cmd} validate`));
    console.log(chalk.gray(`   Or:  ${cmd} run <command>`));
  }
}

/**
 * Display verbose output summaries
 */
function displayVerboseOutput(
  validationHistory: ValidationResult | null,
  runCacheEntries: RunCacheNote[],
  showRunsOnly: boolean,
  showAll: boolean
): void {
  if (validationHistory && !showRunsOnly) {
    displayVerboseSummary(validationHistory);
  }

  if (runCacheEntries.length > 0 && (showRunsOnly || showAll)) {
    displayRunCacheSummary(runCacheEntries);
  }
}

/**
 * Handle errors from state command
 */
function handleStateError(error: unknown, verbose?: boolean): void {
  if (error instanceof Error && error.message.includes('not a git repository')) {
    console.log(stringifyYaml({ exists: false, error: 'Not in git repository' }));

    if (verbose) {
      console.log(chalk.gray('ℹ️  Not in a git repository'));
      console.log(chalk.gray('   Validation history requires git'));
    }
    process.exit(0);
  }

  console.error(chalk.red('❌ Failed to read validation state:'), error);
  process.exit(1);
}

/**
 * Display validation summary in verbose format
 */
function displayVerboseSummary(state: ValidationResult): void {
  console.log(chalk.gray('─'.repeat(50)));
  console.log(chalk.blue('📊 Validation State Summary'));
  console.log(chalk.gray('─'.repeat(50)));

  // Status
  if (state.passed) {
    console.log(chalk.green('✅ Status: PASSED'));
  } else if (state.verdict === 'not-verified') {
    console.log(chalk.yellow(`❔ Status: NOT VERIFIED (${state.notVerified?.detail ?? 'no recorded result'})`));
  } else {
    console.log(chalk.red('❌ Status: FAILED'));
  }

  // Timestamp
  const timestamp = new Date(state.timestamp);
  console.log(chalk.gray(`⏰ Last Run: ${timestamp.toLocaleString()}`));

  // Tree hash
  // Note: treeHash is always populated by validation runner
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  console.log(chalk.gray(`🌳 Git Tree Hash: ${state.treeHash!.substring(0, 12)}...`));

  // Failed step details (if any)
  if (!state.passed && state.failedStep) {
    console.log(chalk.red(`\n❌ Failed Step: ${state.failedStep}`));
    console.log(chalk.gray('  See step-level extraction in phases for structured error details'));
  }

  console.log(chalk.gray('─'.repeat(50)));

  // Next steps
  if (state.passed) {
    console.log(chalk.green('\n✅ Validation passed! Safe to commit.'));
  } else if (state.verdict === 'not-verified') {
    console.log(chalk.yellow(`\nTo verify: ${getCommandName()} validate --suite ${state.suite ?? DEFAULT_SUITE}`));
  } else {
    const cmd = getCommandName();
    console.log(chalk.yellow('\nNext Steps:'));
    console.log(chalk.gray('  1. Fix the failed step'));
    console.log(chalk.gray(`  2. Re-run: ${cmd} validate`));
    console.log(chalk.gray(`  3. Or force re-validation: ${cmd} validate --force`));

    // Suggest reporting extractor issues
    console.log(chalk.gray('\n💡 Error output unclear or missing details?'));
    console.log(
      chalk.gray(
        '   Help improve extraction: https://github.com/jdutton/vibe-validate/issues/new?template=extractor-improvement.yml',
      ),
    );
  }

  const cmd = getCommandName();
  console.log(chalk.gray(`\n💡 Tip: View full history with: ${cmd} history list`));
}

/**
 * Display run cache summary in verbose format
 */
function displayRunCacheSummary(runCache: RunCacheNote[]): void {
  console.log(chalk.gray('─'.repeat(50)));
  console.log(chalk.blue('🏃 Run Cache Summary'));
  console.log(chalk.gray('─'.repeat(50)));

  console.log(chalk.gray(`📦 Total cached runs: ${runCache.length}`));

  if (runCache.length > 0) {
    const passed = runCache.filter(r => r.exitCode === 0).length;
    const failed = runCache.length - passed;

    console.log(chalk.green(`✅ Passed: ${passed}`));
    if (failed > 0) {
      console.log(chalk.red(`❌ Failed: ${failed}`));
    }

    // Show most recent run
    const mostRecent = runCache[0]; // Already sorted newest first
    console.log(chalk.gray(`\n⏰ Most recent: ${new Date(mostRecent.timestamp).toLocaleString()}`));
    console.log(chalk.gray(`   Command: ${mostRecent.command}`));
    console.log(chalk.gray(`   Status: ${mostRecent.exitCode === 0 ? '✓ PASSED' : '✗ FAILED'}`));
  }

  console.log(chalk.gray('─'.repeat(50)));
  const cmd = getCommandName();
  console.log(chalk.gray(`\n💡 Tip: View run history with: ${cmd} history show --all`));
}

/**
 * Show verbose help with detailed documentation
 */
export function showStateVerboseHelp(): void {
  console.log(`# state Command Reference

> View current validation state

## Overview

The \`state\` command shows what earlier runs recorded for a suite on the current tree, without running anything. It reads the ledger (\`refs/vibe-validate/ledger\`) and always prints YAML.

## How It Works

1. **Hashes the working tree**
2. **Asks the ledger** which of the suite's steps already passed on that tree, and which failed
3. **Prints one YAML document**: the verdict, the tree, and each step with its recorded errors

## Options

- \`-v, --verbose\` - Add a readable summary after the YAML
- \`-y, --yaml\` - Print YAML, which this command always does
- \`--suite <name>\` - Suite to report on, from \`validation.suites\` in the config
- \`--runs\` - Show only what \`vibe-validate run\` cached
- \`--all\` - Show both

## Exit Codes

- \`0\` - It reported, whatever the verdict, also when nothing is recorded (\`exists: false\`)
- \`1\` - It could not report: a configuration, usage or git error

To branch on the verdict, use \`vibe-validate validate --check\`: 0 passed, 1 a recorded failure, 2 no answer.

## Examples

\`\`\`bash
# Check current state
vibe-validate state

# Add a readable summary
vibe-validate state --verbose

# Another suite
vibe-validate state --suite commit
\`\`\`

## Output

\`\`\`yaml
passed: false
verdict: failed          # passed, failed or not-verified
checkExitCode: 1         # what validate --check would exit with
exists: true             # whether anything is recorded for this tree
suite: default
treeHash: 2b62c71a3f...
failedStep: unit
phases:                  # every step, with the recorded errors of a failed one
\`\`\`

With nothing recorded for the tree it prints only \`exists: false\` and \`treeHash\`.

## When to Use

**Use \`state\` when you want to:**
- Check validation status without re-running
- Debug why validation failed
- See what tree hash is cached
- Verify validation result before committing
- Get machine-readable validation status

**Don't use \`state\` when:**
- You want to force fresh validation (use \`validate --force\`)
- You want to run validation if cache is stale (use \`validate\`)

## Integration with Other Commands

- \`vibe-validate validate\` - Run validation and record the result
- \`vibe-validate validate --check\` - The same answer, given by the exit code
- \`vibe-validate history list\` - View validation history timeline
- \`vibe-validate history show <hash>\` - View state for specific tree hash

## Common Workflows

### Debug validation failure
\`\`\`bash
# 1. Run validation
vibe-validate validate

# 2. If it fails, see the errors
vibe-validate state

# 3. Fix errors

# 4. Re-run
vibe-validate validate
\`\`\`

### AI agent workflow
\`\`\`bash
# Run validation
vibe-validate validate --yaml > /dev/null 2>&1

# Get structured result
vibe-validate state --yaml
\`\`\`

### Pre-commit check
\`\`\`bash
# Check if validation already passed
if vibe-validate validate --check; then
  echo "Validation already passed, skipping"
else
  vibe-validate validate
fi
\`\`\`
`);
}

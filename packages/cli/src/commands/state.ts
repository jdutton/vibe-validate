/**
 * State Command
 *
 * Display what the ledger already answers of a suite, on the current tree, and
 * how far it covers every declared suite.
 */

import { basename } from 'node:path';

import { resolveSuite, type VibeValidateConfig } from '@vibe-validate/config';
import type { ValidationResult } from '@vibe-validate/core';
import { compareWithCommit, getGitTreeHash, type TreeHashResult } from '@vibe-validate/git';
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
import { askLedgerForEverySuite, isHashed, type LedgerAnswer } from '../utils/ledger-answer.js';
import { inProjectDir } from '../utils/project-dir.js';
import { buildResultDocument } from '../utils/result-document.js';
import { addSuiteOption, rejectPositionalArgs, resolveSuiteOrExit, validateCommandFor } from '../utils/suite-option.js';
import { formatTreeHashOutput, cleanRunCacheEntries } from '../utils/tree-hash-output.js';
import { describeCommit, describeCoverage, outcomeOf } from '../utils/verdict.js';

interface StateOptions {
  verbose?: boolean;
  yaml?: boolean;
  runs?: boolean;
  all?: boolean;
  suite?: string;
}

type Write = (line: string) => void;

export function stateCommand(program: Command): void {
  const cmd = program
    .command('state')
    .description('Show the recorded validation state of the current tree (or run cache if no config)')
    .option('-v, --verbose', 'Add a readable summary after the YAML')
    .option('-y, --yaml', 'Print only YAML on stdout; a summary asked for with --verbose goes to stderr')
    .option('--runs', 'Show only run cache (not validation history)')
    .option('--all', 'Show both validation history and run cache')
    // Accepted here so the action can refuse them with a message about --suite
    .allowExcessArguments(true);

  addSuiteOption(cmd)
    .action((options: StateOptions) => inProjectDir(async () => {
      const write = options.yaml ? console.error : console.log;
      try {
        rejectPositionalArgs(cmd.args);
        await executeStateCommand(options, write);
      } catch (error) {
        handleStateError(error, options.verbose, write);
      }
      process.exit(0);
    }));
}

/** The loaded config, null when none can be used, and the suite to report on. */
interface RequestedSuite {
  loaded: { config: VibeValidateConfig; configDir: string } | null;
  suite: string;
  /** Why the config cannot be used, if there is one that cannot */
  configError?: string;
}

/**
 * `vv state` works without a config file, where only `default` exists and there
 * is no suite to report on. A config it cannot use stops it only when a suite is
 * asked for by name.
 */
async function loadRequestedSuite(requested: string | undefined): Promise<RequestedSuite> {
  const configPath = findConfigPath();
  const loaded = configPath === null ? null : await loadConfigWithDir();
  let configError: string | undefined;
  if (configPath !== null && !loaded) {
    await reportUnusableConfig();
    if (requested !== undefined) process.exit(1);
    configError = `Configuration cannot be used: ${basename(configPath)}`;
  }
  return { loaded, suite: resolveSuiteOrExit(loaded?.config ?? null, requested, 'state'), configError };
}

/** What the ledger holds for this tree. */
interface LedgerState {
  /** The answer for the requested suite; null when nothing is recorded for the tree */
  document: ValidationResult | null;
  /** One line per suite; absent when the config declares none */
  suites?: Record<string, string>;
  commitSuite: string;
  commitSuiteCovered: boolean;
  /** Why the ledger could not be read, if it could not */
  readError?: string;
}

async function readLedgerState({ loaded, suite }: RequestedSuite, hash: TreeHashResult): Promise<LedgerState | null> {
  if (!loaded) return null;
  const { config, configDir } = loaded;
  const answers = await askLedgerForEverySuite(config, configDir, hash);
  const { request, decision, exists, readError } = answers.get(suite) as LedgerAnswer;
  const outcome = outcomeOf(request.decision.required, decision);
  const commitSuite = resolveSuite(config, undefined, 'pre-commit');
  return {
    document: exists ? buildResultDocument({ command: 'state', request, decision, outcome, exists }) : null,
    ...(config.validation.suites
      ? { suites: Object.fromEntries([...answers].map(([name, answer]) => [name, describeCoverage(answer.request.decision.required, answer.decision)])) }
      : {}),
    commitSuite,
    commitSuiteCovered: answers.get(commitSuite)?.decision.kind === 'hit',
    readError,
  };
}

/**
 * Execute the state command logic
 */
async function executeStateCommand(options: StateOptions, write: Write): Promise<void> {
  // The config is part of the tree, so it is loaded after hashing
  const hash = await getGitTreeHash();
  const requested = await loadRequestedSuite(options.suite);
  // Not in a git repository: nothing to look up
  const inRepository = isHashed(hash);

  const state = inRepository && !options.runs ? await readLedgerState(requested, hash) : null;
  const wantsRuns = options.runs === true || options.all === true || findConfigPath() === null;
  const runs = inRepository && wantsRuns ? await getAllRunCacheForTree(hash.hash) : [];

  const output = inRepository ? determineOutput(hash.hash, state, runs, options) : null;
  const document: Record<string, unknown> = output ?? { exists: false, treeHash: hash.hash };
  const error = options.runs ? undefined : (requested.configError ?? state?.readError);
  if (error !== undefined) document.error = error;
  if (state?.suites) document.suites = state.suites;
  // Unfolded, so that each suite stays on its own line
  console.log(stringifyYaml(document, state?.suites ? { lineWidth: 0 } : {}));

  if (!options.verbose) return;
  if (error !== undefined) write(chalk.yellow(`⚠️  ${error}`));
  else if (!output) displayNoData(requested.suite, write);
  if (state) displayLedgerState(state, requested.suite, write);
  if (runs.length > 0 && (options.runs || options.all)) displayRunCacheSummary(runs, write);
}

function displayLedgerState(state: LedgerState, suite: string, write: Write): void {
  if (state.document) displayVerboseSummary(state.document, state, suite, write);
  else if (state.suites) displaySuites(state.suites, write);
}

/** The document to show, or null when there is no data for the tree. */
function determineOutput(
  treeHash: string,
  state: LedgerState | null,
  runs: RunCacheNote[],
  { runs: showRunsOnly, all }: StateOptions
): Record<string, unknown> | null {
  if (all && !showRunsOnly) {
    // The structure of `history show --all`
    return formatTreeHashOutput(treeHash, state?.document ?? null, runs, { includeValidation: true, includeRunCache: true });
  }
  if (state?.document) return { ...state.document };
  return showRunsOnly || runs.length > 0 ? { runCache: cleanRunCacheEntries(runs) } : null;
}

function displayNoData(suite: string, write: Write): void {
  write(chalk.gray('ℹ️  No validation or run cache found for current worktree'));
  write(chalk.gray(`   Run: ${validateCommandFor(suite)}`));
  write(chalk.gray(`   Or:  ${getCommandName()} run <command>`));
}

function displaySuites(suites: Record<string, string>, write: Write): void {
  write(chalk.gray('Suites:'));
  for (const [name, coverage] of Object.entries(suites)) write(chalk.gray(`  ${name}: ${coverage}`));
}

/**
 * Handle errors from state command
 */
function handleStateError(error: unknown, verbose: boolean | undefined, write: Write): void {
  if (error instanceof Error && error.message.includes('not a git repository (or any')) {
    console.log(stringifyYaml({ exists: false, error: 'Not in git repository' }));

    if (verbose) {
      write(chalk.gray('ℹ️  Not in a git repository'));
      write(chalk.gray('   Validation history requires git'));
    }
    return;
  }

  console.error(chalk.red('❌ Failed to read validation state:'), error);
  process.exit(1);
}

/** What a pass of the suite shown means for a commit, which needs the suite `pre-commit` runs. */
function displayPass({ treeHash = 'unknown' }: ValidationResult, { suites, commitSuite, commitSuiteCovered }: LedgerState, suite: string, write: Write): void {
  const { safe, text } = describeCommit({
    commitSuite,
    commitSuitePassed: commitSuiteCovered,
    ...compareWithCommit(treeHash),
  });
  const passed = suites ? `Suite ${suite} passed.` : 'Validation passed!';
  write([chalk.green(`\n✅ ${passed}`), (safe ? chalk.green : chalk.yellow)(text)].join(' '));
}

/**
 * Display validation summary in verbose format
 */
function displayVerboseSummary(document: ValidationResult, state: LedgerState, suite: string, write: Write): void {
  write(chalk.gray('─'.repeat(50)));
  write(chalk.blue('📊 Validation State Summary'));
  write(chalk.gray('─'.repeat(50)));

  if (document.passed) {
    write(chalk.green('✅ Status: PASSED'));
  } else if (document.verdict === 'not-verified') {
    write(chalk.yellow(`❔ Status: NOT VERIFIED (${document.notVerified?.detail ?? 'no recorded result'})`));
  } else {
    write(chalk.red('❌ Status: FAILED'));
  }

  write(chalk.gray(`⏰ Last Run: ${new Date(document.timestamp).toLocaleString()}`));
  write(chalk.gray(`🌳 Git Tree Hash: ${(document.treeHash ?? 'unknown').slice(0, 12)}...`));
  if (state.suites) displaySuites(state.suites, write);

  if (!document.passed && document.failedStep) {
    write(chalk.red(`\n❌ Failed Step: ${document.failedStep}`));
    write(chalk.gray('  See step-level extraction in phases for structured error details'));
  }

  write(chalk.gray('─'.repeat(50)));

  if (document.passed) {
    displayPass(document, state, suite, write);
  } else if (document.verdict === 'not-verified') {
    write(chalk.yellow(`\nTo verify: ${validateCommandFor(suite)}`));
  } else {
    write(chalk.yellow('\nNext Steps:'));
    write(chalk.gray('  1. Fix the failed step'));
    write(chalk.gray(`  2. Re-run: ${validateCommandFor(suite)}`));
    write(chalk.gray(`  3. Or force re-validation: ${validateCommandFor(suite, { force: true })}`));

    // Suggest reporting extractor issues
    write(chalk.gray('\n💡 Error output unclear or missing details?'));
    write(
      chalk.gray(
        '   Help improve extraction: https://github.com/jdutton/vibe-validate/issues/new?template=extractor-improvement.yml',
      ),
    );
  }

  write(chalk.gray(`\n💡 Tip: View full history with: ${getCommandName()} history list`));
}

/**
 * Display run cache summary in verbose format
 */
function displayRunCacheSummary(runCache: RunCacheNote[], write: Write): void {
  const passed = runCache.filter(({ exitCode }) => exitCode === 0).length;
  const failed = runCache.length - passed;
  const [mostRecent] = runCache; // Already sorted newest first

  write(chalk.gray('─'.repeat(50)));
  write(chalk.blue('🏃 Run Cache Summary'));
  write(chalk.gray('─'.repeat(50)));
  write(chalk.gray(`📦 Total cached runs: ${runCache.length}`));
  write(chalk.green(`✅ Passed: ${passed}`));
  if (failed > 0) write(chalk.red(`❌ Failed: ${failed}`));
  write(chalk.gray(`\n⏰ Most recent: ${new Date(mostRecent.timestamp).toLocaleString()}`));
  write(chalk.gray(`   Command: ${mostRecent.command}`));
  write(chalk.gray(`   Status: ${mostRecent.exitCode === 0 ? '✓ PASSED' : '✗ FAILED'}`));
  write(chalk.gray('─'.repeat(50)));
  write(chalk.gray(`\n💡 Tip: View run history with: ${getCommandName()} history show --all`));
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
3. **Prints one YAML document**: the verdict, the tree, each step with its recorded errors, and one line per declared suite saying whether it is covered

## Options

- \`-v, --verbose\` - Add a readable summary after the YAML
- \`-y, --yaml\` - Print only YAML on stdout; with \`--verbose\` the summary then goes to stderr
- \`--suite <name>\` - Suite to report on, from \`validation.suites\` in the config
- \`--runs\` - Show only what \`vibe-validate run\` cached
- \`--all\` - Show both

## Exit Codes

- \`0\` - It reported, whatever the verdict, also when nothing is recorded (\`exists: false\`). When the config or the ledger could not be used, \`error\` in the document says so
- \`1\` - It could not report: a usage or git error, or \`--suite\` with a config that cannot be used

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
suites:                  # when the config declares suites: every one of them
  commit: covered (run 2026-11-13T10-22-05Z-4f2a9c, 2h ago)
  default: "failed, 1 step: recorded failure in run 2026-11-13T10-22-05Z-4f2a9c, 2 steps: never ran"
\`\`\`

A suite is \`covered\`, \`failed\` or \`uncovered\` where \`validate --check --suite <name>\` exits 0, 1 or 2. A commit needs only the suite in \`hooks.preCommit.suite\`.

With nothing recorded for the tree it prints only \`exists: false\`, \`treeHash\` and \`suites\`. When the config or the ledger could not be used, \`error\` says why: nothing is known then, which is not the same as nothing recorded.

With \`--verbose\`, a pass is called safe to commit only when that suite is covered, git would commit exactly this tree, and no submodule has changes.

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

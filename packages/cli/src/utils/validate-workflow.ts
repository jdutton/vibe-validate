/**
 * Shared Validation Workflow
 *
 * What `validate` and `pre-commit` do with a suite (spec 2.5): hash the tree,
 * ask the ledger, and on a full hit stop there. Otherwise take the lock, and
 * after waiting for it ask again. Then check the dependency lock, run the steps
 * the ledger does not cover, record what ran, release the lock, and report.
 */

import { DEFAULT_SUITE, type VibeValidateConfig } from '@vibe-validate/config';
import type { ValidationPhase, ValidationResult } from '@vibe-validate/core';
import { findFailedStepResult, isOwnStepFailure, runValidation, shouldSkipByRunScope, stoppingOnSignals } from '@vibe-validate/core';
import { getRepositoryRoot, stripGitEnv } from '@vibe-validate/git';
import { checkLedgerHealth, cleanupOldRefs } from '@vibe-validate/history';
import { runDependencyCheck } from '@vibe-validate/utils';
import chalk from 'chalk';
import { stringify as yamlStringify } from 'yaml';

import type { AgentContext } from './context-detector.js';
import { displayCoverage, displayUncovered } from './display-cached-result.js';
import { detectFlakiness } from './flakiness-detector.js';
import { formatWorktreeDisplay } from './format-worktree.js';
import { askLedger, hashWorkingTree, isHashed, type LedgerAnswer, type WorkingTree } from './ledger-answer.js';
import { createPerfTimer } from './logger.js';
import { createRunId, recordRun } from './record-run.js';
import type { BuiltRequest } from './request.js';
import { buildResultDocument } from './result-document.js';
import { buildRetryPlan } from './retry-plan.js';
import { createRunnerConfig } from './runner-adapter.js';
import { stateCommandFor } from './suite-option.js';
import { acquireForRun, type RunLock, type RunLockOptions } from './validation-lock-wrapper.js';
import { exitCodeFor, verdictLineOf, verdictReasons, type NotRecorded, type Outcome } from './verdict.js';
import { outputYamlResult } from './yaml-output.js';

export interface ValidateWorkflowOptions {
  /** Which command is running; it decides the dependency lock check and the exit codes */
  command: 'validate' | 'pre-commit';
  /** A suite the config declares */
  suite: string;
  /** The directory the config was found in */
  configDir: string;
  force?: boolean;
  verbose?: boolean;
  yaml?: boolean;
  debug?: boolean;
  retryFailed?: boolean;
  context: AgentContext;
  lock: RunLockOptions;
}

export interface ValidateWorkflowResult {
  /** What the command exits with */
  exitCode: 0 | 1 | 3;
  result: ValidationResult;
}

/**
 * Determine if dependency check should run based on configuration and context
 *
 * @param config - Dependency lock check configuration
 * @param isPreCommit - Whether running in pre-commit context
 * @returns True if dependency check should run
 * @internal
 */
function shouldRunDependencyCheck(
  config: NonNullable<VibeValidateConfig['ci']>['dependencyLockCheck'] | undefined,
  isPreCommit: boolean
): boolean {
  if (!config) {
    // Undefined config = implicit 'pre-commit' behavior
    return isPreCommit;
  }

  if (!config.runOn) {
    // Undefined runOn = implicit 'pre-commit' behavior
    return isPreCommit;
  }

  switch (config.runOn) {
    case 'validate':
      return true; // Always run
    case 'pre-commit':
      return isPreCommit; // Only when pre-commit invoked
    case 'disabled':
      return false; // Never run
  }
}

/**
 * Display dependency check failure error
 *
 * @param error - Error message from dependency check
 * @param command - Command that was run
 * @internal
 */
function displayDependencyCheckFailure(error: string | undefined, command: string | undefined): void {
  console.error(chalk.red('❌ Dependency lock check failed'));
  if (error) {
    console.error(chalk.yellow(error));
  }
  console.error(chalk.yellow('\n💡 To fix:'));
  console.error(chalk.gray(`   1. Run: ${command ?? 'npm install'}`));
  console.error(chalk.gray('   2. Commit the updated lock file'));
  console.error(chalk.gray('   3. Try again'));
  console.error(chalk.yellow('\n⚠️  To skip temporarily: VV_SKIP_DEPENDENCY_CHECK=1'));
}

/**
 * Run dependency lock file check before validation
 *
 * @param config - Vibe validate configuration
 * @param verbose - Whether verbose output is enabled
 * @returns Whether it failed, or `VV_SKIP_DEPENDENCY_CHECK` skipped it
 * @internal
 */
async function runDependencyLockCheck(
  config: VibeValidateConfig,
  verbose: boolean
): Promise<'done' | 'failed' | 'skipped'> {
  let gitRoot: string;
  try {
    gitRoot = getRepositoryRoot();
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    if (verbose) {
      console.warn(chalk.yellow(`⚠️  Could not get repository root - dependency check skipped: ${errorMsg}`));
    }
    return 'done';
  }

  const depCheckConfig = config.ci?.dependencyLockCheck;
  const depCheckResult = await runDependencyCheck(
    gitRoot,
    {
      packageManager: depCheckConfig?.packageManager ?? config.ci?.packageManager,
      command: depCheckConfig?.command,
    },
    verbose,
    stripGitEnv(process.env)
  );

  if (!depCheckResult.passed && !depCheckResult.skipped) {
    displayDependencyCheckFailure(depCheckResult.error, depCheckResult.command);
    return 'failed';
  }
  if (depCheckResult.skipped && depCheckResult.skipReason === 'env-var') {
    console.error(chalk.yellow('⚠️  Dependency lock check skipped (VV_SKIP_DEPENDENCY_CHECK set)'));
    return 'skipped';
  }
  return 'done';
}

/**
 * Display failure information and extraction quality feedback
 *
 * @param result - Validation result (failed)
 * @param config - Vibe validate configuration
 * @internal
 */
function displayFailureInfo(result: ValidationResult, config: VibeValidateConfig): void {
  console.error(chalk.blue('\n📋 View error details:'), chalk.white(stateCommandFor(result.suite ?? DEFAULT_SUITE)));

  // Find the failed step's command (v0.15.0+: rerunCommand removed, use step.command)
  const failedStep = findFailedStepResult(result, () => true);

  if (failedStep?.command) {
    console.error(chalk.blue('🔄 To retry:'), chalk.white(failedStep.command));
  }

  // Context-aware extraction quality feedback (only when developerFeedback is enabled)
  if (config.developerFeedback) {
    const poorExtractionSteps = result.phases
      ?.flatMap(phase => phase.steps)
      .filter(step => isOwnStepFailure(step) && step.extraction?.metadata && step.extraction.metadata.confidence < 50);

    if (poorExtractionSteps && poorExtractionSteps.length > 0) {
      // VV_CONTEXT is set by the smart wrapper (vibe-validate/vv)
      // 'dev' = developer mode (working on vibe-validate itself)
      const isDevMode = process.env.VV_CONTEXT === 'dev';

      console.error('');
      console.error(chalk.yellow('⚠️  Poor extraction quality detected'));

      if (isDevMode) {
        console.error(chalk.yellow('   💡 Developer mode: Improve extractors in packages/extractors/'));
        console.error(chalk.gray('   See packages/extractors/test/samples/ for how to add test cases'));
      } else {
        console.error(chalk.yellow('   💡 Help improve vibe-validate by reporting this extraction issue'));
        console.error(chalk.gray('   https://github.com/jdutton/vibe-validate/issues/new?template=extractor-improvement.yml'));
      }
    }
  }
}

/** How a command ended: everything the result document and the verdict line need. */
interface Ending {
  outcome: Outcome;
  runId?: string;
  notRecorded?: NotRecorded[];
  dependencyCheckSkipped?: boolean;
}

/** Tidy up after steps ran. A hit costs nothing extra, so it never gets here. */
function maintainHistory(): void {
  cleanupOldRefs();
  const { shouldWarn, warningMessage } = checkLedgerHealth();
  if (shouldWarn && warningMessage !== undefined) {
    console.error(chalk.blue(`\nℹ️  ${warningMessage}`));
  }
}

/** What the ledger answers for the tree as it is now. */
interface Answer extends LedgerAnswer {
  tree: WorkingTree;
}

async function askNow(
  config: VibeValidateConfig,
  { configDir, suite, force }: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<Answer> {
  const tree = await hashWorkingTree();
  timer.markWithThreshold('getGitTreeHash', 2000);
  const answer = askLedger(config, configDir, suite, tree, { ignoreRecorded: force });
  timer.mark('ledger read');
  return { ...answer, tree };
}

/** Run what the ledger does not cover, and record it. */
async function runUncovered(
  config: VibeValidateConfig,
  options: ValidateWorkflowOptions,
  { tree: hashBefore, request, decision }: Answer,
  { whyNoPasses }: RunLock,
  timer: ReturnType<typeof createPerfTimer>
): Promise<Ending> {
  const { command, force = false, retryFailed = false, yaml = false, verbose = false } = options;

  // Progress goes to stderr, so with --yaml stdout holds only the document
  console.error(formatWorktreeDisplay(hashBefore));
  if (!force && isHashed(hashBefore)) {
    displayUncovered(request, decision, { write: console.error });
  }

  let dependencyCheck: Awaited<ReturnType<typeof runDependencyLockCheck>> = 'done';
  if (shouldRunDependencyCheck(config.ci?.dependencyLockCheck, command === 'pre-commit')) {
    // Verbose, it prints its command on stdout
    dependencyCheck = await runDependencyLockCheck(config, verbose && !yaml);
    // A package-manager install: often the costliest thing before the steps run
    timer.mark('dependency lock check');
    if (dependencyCheck === 'failed') {
      return { outcome: { kind: 'dependency-check-failed' } };
    }
  }

  // Nested `vv run` commands read it, so --force reaches them too
  if (force) {
    process.env.VV_FORCE_EXECUTION = '1';
  }

  const runnerConfig = createRunnerConfig(config, { force, verbose, yaml, debug: options.debug ?? false, context: options.context });
  const runId = createRunId();
  const startedAt = new Date().toISOString();
  const result = await runValidation({
    ...runnerConfig,
    phases: request.phases.map(({ phase, steps }) => ({ ...phase, steps }) as ValidationPhase),
    plan: buildRetryPlan(request, decision, runnerConfig.needs),
    // Hashed once for the ledger lookup; don't hash the worktree again
    treeHash: hashBefore.hash,
  });
  timer.mark('validation done');

  const flags = [...(force ? ['--force'] : []), ...(retryFailed ? ['--retry-failed'] : [])];
  const notRecorded = await recordRun({ runId, startedAt, command, flags, request, hashBefore, result, whyNoPasses });
  timer.mark('recorded');
  return { outcome: { kind: 'executed', run: result }, runId, notRecorded, dependencyCheckSkipped: dependencyCheck === 'skipped' };
}

/** The document in human mode, where agents read it. */
async function writeDocumentToStderr(result: ValidationResult): Promise<void> {
  // Small delay to ensure the human-readable message is flushed first
  await new Promise(resolve => setTimeout(resolve, 10));
  process.stderr.write(`\n---\n${yamlStringify(result)}---\n`);
}

/** How many of the suite's steps did not run because of their `runScope`. */
function countLeftOut({ phases }: BuiltRequest, result: ValidationResult): number {
  const leftOut = new Set(
    phases.flatMap(({ steps }) => steps).filter(({ runScope }) => shouldSkipByRunScope(runScope, Boolean(process.env.CI))).map(({ name }) => name),
  );
  return (result.phases ?? []).flatMap(({ steps }) => steps).filter(({ name, provenance }) => provenance === 'not-run' && leftOut.has(name)).length;
}

/** Answer from the ledger, or wait for the lock and run what the ledger does not cover. */
async function answerOrRun(
  config: VibeValidateConfig,
  options: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<{ answer: Answer; ending: Ending }> {
  const hit: Ending = { outcome: { kind: 'hit' } };
  let answer = await askNow(config, options, timer);
  if (answer.decision.kind === 'hit') return { answer, ending: hit };

  const lock = await acquireForRun(options.configDir, answer.tree.hash, config.locking, options.lock);
  timer.markWithThreshold('validation lock', 5000);
  if (lock.kind === 'lock-held') return { answer, ending: { outcome: lock } };
  try {
    // The run it waited for may have answered this one
    if (lock.waited) answer = await askNow(config, options, timer);
    return { answer, ending: answer.decision.kind === 'hit' ? hit : await runUncovered(config, options, answer, lock, timer) };
  } finally {
    await lock.release();
  }
}

/** Answer the suite, and report. */
async function answerSuite(
  config: VibeValidateConfig,
  options: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<ValidateWorkflowResult> {
  const { command, yaml = false } = options;
  // A step of a forced run may be a vv command itself
  const force = (options.force ?? false) || process.env.VV_FORCE_EXECUTION === '1';
  const { answer, ending } = await answerOrRun(config, { ...options, force }, timer);

  const write = yaml ? console.error : console.log;
  if (answer.decision.kind === 'hit') displayCoverage(answer.request, answer.decision, { write });
  const { outcome, runId, notRecorded, dependencyCheckSkipped } = ending;

  const result = buildResultDocument({ command, request: answer.request, decision: answer.decision, outcome, runId, notRecorded });
  const passed = result.verdict === 'passed';
  const reasons = verdictReasons({
    outcome,
    notRecorded,
    advisoryFailures: result.advisoryFailures,
    dependencyCheckSkipped,
    leftOutByRunScope: countLeftOut(answer.request, result),
    nothingToRetry: options.retryFailed === true && outcome.kind === 'hit',
  });
  write((passed ? chalk.green : chalk.red)(`\n${verdictLineOf(result, reasons)}`));

  if (outcome.kind === 'lock-held' && !yaml) await writeDocumentToStderr(result);
  if (outcome.kind === 'executed') {
    if (!yaml && !passed) {
      displayFailureInfo(result, config);
      await writeDocumentToStderr(result);
    }
    const flaky = yaml ? undefined : detectFlakiness(answer.request, answer.decision, result, notRecorded);
    if (flaky !== undefined) console.warn(chalk.yellow(`\n${flaky}`));
    maintainHistory();
  }
  if (yaml) await outputYamlResult(result);

  return { exitCode: exitCodeFor(command, outcome), result };
}

/**
 * Validate a suite: answer it from the ledger, or run what the ledger does not
 * cover. Shared by `validate` and `pre-commit`.
 *
 * @param config - Loaded vibe-validate configuration
 * @param options - The command, its suite and its flags
 * @returns The exit code and the result document
 * @throws Error if validation encounters fatal error
 */
export async function runValidateWorkflow(
  config: VibeValidateConfig,
  options: ValidateWorkflowOptions
): Promise<ValidateWorkflowResult> {
  const timer = createPerfTimer('runValidateWorkflow');
  try {
    const answered = await stoppingOnSignals(() => answerSuite(config, options, timer));
    timer.done();
    return answered;
  } catch (error) {
    console.error(chalk.red('❌ Validation failed with error:'), error);

    // If YAML mode, output error as YAML to stdout for CI extraction
    if (options.yaml) {
      const errorResult = {
        passed: false,
        timestamp: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      };

      await outputYamlResult(errorResult);
    }

    // Re-throw to allow caller to handle exit
    throw error;
  }
}

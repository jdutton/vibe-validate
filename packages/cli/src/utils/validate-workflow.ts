/**
 * Shared Validation Workflow
 *
 * What `validate` and `pre-commit` do with a suite: hash the tree, load the
 * config, ask the ledger, and on a full hit stop there. Otherwise take the lock,
 * and after waiting for it do all of that again. Then check the dependency lock, run the steps
 * the ledger does not cover, record what ran, release the lock, and report.
 */

import { DEFAULT_SUITE, type VibeValidateConfig } from '@vibe-validate/config';
import type { ValidationPhase, ValidationResult } from '@vibe-validate/core';
import { findFailedStepResult, isOwnStepFailure, readParentContext, runValidation, stoppingOnSignals } from '@vibe-validate/core';
import { getRepositoryRoot, stripGitEnv } from '@vibe-validate/git';
import { checkLedgerHealth, cleanupOldRefs } from '@vibe-validate/history';
import { nothingToCheck, runDependencyCheck, type DependencyCheckResult, type SkipReason } from '@vibe-validate/utils';
import chalk from 'chalk';
import { stringify as yamlStringify } from 'yaml';

import type { AgentContext } from './context-detector.js';
import { displayCoverage, displayRunAgain, displayUncovered } from './display-cached-result.js';
import { detectFlakiness } from './flakiness-detector.js';
import { formatWorktreeDisplay } from './format-worktree.js';
import { askLedger, hashWorkingTree, isHashed, type LedgerAnswer, type WorkingTree } from './ledger-answer.js';
import { createPerfTimer } from './logger.js';
import { getInstallCommandUnfrozen } from './package-manager-commands.js';
import { createRunId, recordRun } from './record-run.js';
import type { RequestedProject } from './requested-project.js';
import { buildResultDocument } from './result-document.js';
import { buildRetryPlan } from './retry-plan.js';
import { createRunnerConfig } from './runner-adapter.js';
import { stateCommandFor } from './suite-option.js';
import { acquireForRun, type RunLock, type RunLockOptions } from './validation-lock-wrapper.js';
import { describeInterference, describeOutside, exitCodeFor, verdictLineOf, verdictReasons, type NotRecorded, type Outcome } from './verdict.js';
import { outputYamlResult } from './yaml-output.js';

export interface ValidateWorkflowOptions {
  /** Which command is running; it decides the dependency lock check and the exit codes */
  command: 'validate' | 'pre-commit';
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
  /** The config and the suite that were answered: those on disk when the tree was hashed */
  project: RequestedProject;
}

function isCommit(command: ValidateWorkflowOptions['command']): boolean {
  return command === 'pre-commit';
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
 * @param customCommand - The configured command, if that is what failed
 * @internal
 */
function displayDependencyCheckFailure({ error, packageManager = 'npm' }: DependencyCheckResult, customCommand?: string): void {
  console.error(chalk.red('❌ Dependency lock check failed'));
  if (error) {
    console.error(chalk.yellow(error));
  }
  console.error(chalk.yellow('\n💡 To fix:'));
  const update = customCommand
    ? `Update the lock file. This check failed: ${customCommand}`
    : `Run: ${getInstallCommandUnfrozen(packageManager)}`;
  console.error(chalk.gray(`   1. ${update}`));
  console.error(chalk.gray('   2. Commit the updated lock file'));
  console.error(chalk.gray('   3. Try again'));
  console.error(chalk.yellow('\n⚠️  To skip temporarily: VV_SKIP_DEPENDENCY_CHECK=1'));
  console.error(chalk.yellow('   To turn the check off: ci.dependencyLockCheck.runOn: disabled in vibe-validate.config.yaml'));
}

export const SKIP_REASONS: Record<SkipReason, string> = {
  'env-var': 'VV_SKIP_DEPENDENCY_CHECK set',
  'no-package-json': 'no package.json at the top level of the repository',
  'no-lock-file': 'no lock file, and package.json names no dependencies',
};

/**
 * Run dependency lock file check before validation
 *
 * @param config - Vibe validate configuration
 * @param verbose - Whether verbose output is enabled
 * @returns `done` only when the package manager was asked and agreed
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
    return 'skipped';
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
    displayDependencyCheckFailure(depCheckResult, depCheckConfig?.command);
    return 'failed';
  }
  if (depCheckResult.skipped) {
    console.error(chalk.yellow(`⚠️  Dependency lock check skipped (${SKIP_REASONS[depCheckResult.skipReason ?? 'env-var']})`));
    return 'skipped';
  }
  return 'done';
}

/**
 * Say that a commit went without the lock check. An install on each commit that
 * needs no step would cost more than it finds, but the passes may come from
 * `validate`, which by default does not check the lock file either.
 */
function displayLockCheckNotRun({ project: { config }, tree }: Answer, write: (text: string) => void): void {
  const lockCheck = config.ci?.dependencyLockCheck;
  if (!shouldRunDependencyCheck(lockCheck, true) || process.env.VV_SKIP_DEPENDENCY_CHECK) return;
  if (tree.topLevel === undefined || nothingToCheck(tree.topLevel, lockCheck?.command)) return;
  write(chalk.gray('   ℹ️  Dependency lock check did not run, because no step had to run'));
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

  // Find the failed step's command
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

/** What the ledger answers for the tree as it is now, by the config in it. */
interface Answer extends LedgerAnswer {
  tree: WorkingTree;
  project: RequestedProject;
}

/** Loads the config and the suite; exits when they cannot be used. */
type LoadProject = () => Promise<RequestedProject>;

async function askNow(
  loadProject: LoadProject,
  { force }: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<Answer> {
  const tree = await hashWorkingTree();
  timer.markWithThreshold('getGitTreeHash', 2000);
  // After hashing: an edit in between is then a new tree when the run ends, instead of going unnoticed
  const project = await loadProject();
  const answer = await askLedger(project.config, project.configDir, project.suite, tree, { ignoreRecorded: force });
  timer.mark('ledger read');
  return { ...answer, tree, project };
}

/** Run what the ledger does not cover, and record it. */
async function runUncovered(
  options: ValidateWorkflowOptions,
  { tree: hashBefore, project: { config }, request, decision }: Answer,
  { whyNoPasses }: RunLock,
  timer: ReturnType<typeof createPerfTimer>
): Promise<Ending> {
  const { command, force = false, retryFailed = false, yaml = false, verbose = false } = options;

  // Progress goes to stderr, so with --yaml stdout holds only the document
  console.error(formatWorktreeDisplay(hashBefore));
  const plan = buildRetryPlan(request, decision);
  if (!force && isHashed(hashBefore)) {
    displayUncovered(request, decision, { write: console.error });
    displayRunAgain(request, decision, plan.execute, console.error);
  }

  let dependencyCheck: Awaited<ReturnType<typeof runDependencyLockCheck>> = 'done';
  if (shouldRunDependencyCheck(config.ci?.dependencyLockCheck, isCommit(command))) {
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
    plan,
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

/** Answer from the ledger, or wait for the lock and run what the ledger does not cover. */
async function answerOrRun(
  loadProject: LoadProject,
  options: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<{ answer: Answer; ending: Ending }> {
  const hit: Ending = { outcome: { kind: 'hit' } };
  let answer = await askNow(loadProject, options, timer);
  if (answer.decision.kind === 'hit') return { answer, ending: hit };

  const lock = await acquireForRun(answer.project.configDir, answer.tree.hash, answer.project.config.locking, options.lock);
  timer.markWithThreshold('validation lock', 5000);
  if (lock.kind === 'lock-held') return { answer, ending: { outcome: lock } };
  try {
    // The run it waited for may have answered this one, and the files, config included, may have changed
    if (lock.waited) answer = await askNow(loadProject, options, timer);
    return { answer, ending: answer.decision.kind === 'hit' ? hit : await runUncovered(options, answer, lock, timer) };
  } finally {
    await lock.release();
  }
}

/** The verdict line, and what a failure may owe to another run. */
function displayVerdict(result: ValidationResult, report: Parameters<typeof verdictReasons>[0], write: (text: string) => void): void {
  write((result.verdict === 'passed' ? chalk.green : chalk.red)(`\n${verdictLineOf(result, verdictReasons(report))}`));
  const interference = describeInterference(report.outcome, report.notRecorded);
  if (interference !== undefined) write(chalk.yellow(`⚠️  ${interference}`));
}

/** A pass of a suite says nothing about the steps it leaves out; `pre-commit` says so itself, below its own summary. */
function displayOutside({ project, request }: Answer, command: ValidateWorkflowOptions['command'], write: (text: string) => void): void {
  if (isCommit(command)) return;
  const outside = describeOutside(project.config, project.suite, request.fingerprints.size, 'run');
  if (outside !== undefined) write(chalk.yellow(`   ${outside}`));
}

/** Where the answer comes from, when no step had to run. */
function displayHit(answer: Answer, command: ValidateWorkflowOptions['command'], write: (text: string) => void): void {
  if (answer.decision.kind !== 'hit') return;
  displayCoverage(answer.request, answer.decision, { write });
  if (isCommit(command)) displayLockCheckNotRun(answer, write);
}

/** Answer the suite, and report. */
async function answerSuite(
  loadProject: LoadProject,
  options: ValidateWorkflowOptions,
  timer: ReturnType<typeof createPerfTimer>
): Promise<ValidateWorkflowResult> {
  const { command, yaml = false } = options;
  // As a step of another run it must leave its output, such as dist/, for the steps after it, as `vv run` does there
  const isStep = readParentContext() !== null;
  const force = (options.force ?? false) || isStep || process.env.VV_FORCE_EXECUTION === '1';
  const { answer, ending } = await answerOrRun(loadProject, { ...options, force }, timer);

  const write = yaml ? console.error : console.log;
  displayHit(answer, command, write);
  const { outcome, runId, notRecorded, dependencyCheckSkipped } = ending;

  const result = buildResultDocument({ command, request: answer.request, decision: answer.decision, outcome, runId, notRecorded });
  const passed = result.verdict === 'passed';
  const nothingToRetry = options.retryFailed === true && outcome.kind === 'hit';
  displayVerdict(result, { outcome, notRecorded, advisoryFailures: result.advisoryFailures, dependencyCheckSkipped, nothingToRetry }, write);
  if (passed) displayOutside(answer, command, write);

  if (outcome.kind === 'lock-held' && !yaml) await writeDocumentToStderr(result);
  if (outcome.kind === 'executed') {
    if (!yaml && !passed) {
      displayFailureInfo(result, answer.project.config);
      await writeDocumentToStderr(result);
    }
    const flaky = yaml ? undefined : detectFlakiness(answer.request, answer.decision, result, notRecorded);
    if (flaky !== undefined) console.warn(chalk.yellow(`\n${flaky}`));
    maintainHistory();
  }
  if (yaml) await outputYamlResult(result);

  return { exitCode: exitCodeFor(command, outcome), result, project: answer.project };
}

/**
 * Validate a suite: answer it from the ledger, or run what the ledger does not
 * cover. Shared by `validate` and `pre-commit`.
 *
 * @param loadProject - Loads the config and the suite; called again when the tree is hashed again
 * @param options - The command and its flags
 * @returns The exit code, the result document, and the config and suite it answers
 * @throws Error if validation encounters fatal error
 */
export async function runValidateWorkflow(
  loadProject: LoadProject,
  options: ValidateWorkflowOptions
): Promise<ValidateWorkflowResult> {
  const timer = createPerfTimer('runValidateWorkflow');
  try {
    const answered = await stoppingOnSignals(() => answerSuite(loadProject, options, timer));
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

/**
 * What the runner decides about a step besides running it (spec 2.7, 3.1):
 * answering it from the plan's cache, not running it (failed need, earlier
 * failure), and stopping it when its timeout runs out.
 *
 * Shared by the sequential and the parallel runner.
 */

import type { ChildProcess } from 'node:child_process';

import type { ValidationStep } from '@vibe-validate/config';

import { stopProcessGroup } from './process-utils.js';
import type { StepResult } from './result-schema.js';
import type { StepExit } from './step-exit.js';

/** Timers the runner arms step timeouts with; injected by tests */
export interface RunnerTimers {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** Which steps to execute and which the ledger already answers, by step name */
export interface RunPlan {
  execute: ReadonlySet<string>;
  cached: ReadonlyMap<string, { runId: string; age: string }>;
}

/** Run-wide state every phase reads */
export interface RunContext {
  needs: ReadonlyMap<string, readonly string[]>;
  plan?: RunPlan;
  timers: RunnerTimers;
  /**
   * Steps of this run that neither passed nor were answered from cache, each with
   * the step to blame: itself, or for a step whose need failed, the step that failed
   */
  notPassed: Map<string, string>;
}

/** A timed-out step gets this long between SIGTERM and SIGKILL (spec 2.7) */
export const TIMEOUT_GRACE_MS = 10_000;

export function createRunContext(partial: Partial<RunContext> = {}): RunContext {
  return {
    needs: partial.needs ?? new Map(),
    ...(partial.plan ? { plan: partial.plan } : {}),
    timers: partial.timers ?? { setTimeout, clearTimeout },
    notPassed: partial.notPassed ?? new Map(),
  };
}

/** The steps of a phase the plan selects: every step when there is no plan */
export function selectSteps(steps: readonly ValidationStep[], plan: RunPlan | undefined): ValidationStep[] {
  return plan ? steps.filter(step => plan.execute.has(step.name) || plan.cached.has(step.name)) : [...steps];
}

/**
 * Determine if a step should be skipped based on its runScope and the current environment.
 *
 * - `runScope: 'ci'` — only runs in CI, skipped locally
 * - `runScope: 'local'` — only runs locally, skipped in CI
 * - No `runScope` (undefined) — runs everywhere (backwards compatible)
 *
 * @param runScope - The step's runScope setting
 * @param isCI - Whether the current environment is CI
 * @returns true if the step should be skipped
 *
 * @public
 */
export function shouldSkipByRunScope(runScope: 'ci' | 'local' | undefined, isCI: boolean): boolean {
  if (!runScope) return false;
  if (runScope === 'ci' && !isCI) return true;
  if (runScope === 'local' && isCI) return true;
  return false;
}

/** Whether this environment leaves the step out: it is NOT RUN, and holds up neither its phase nor its dependents */
function isOutOfScope(step: ValidationStep): boolean {
  return shouldSkipByRunScope(step.runScope, Boolean(process.env.CI));
}

/** Remember the steps that did not pass, so their dependents do not run */
export function noteStepResults(run: RunContext, steps: readonly ValidationStep[], results: readonly StepResult[]): void {
  const leftOut = new Set(steps.filter((step) => isOutOfScope(step)).map(({ name }) => name));
  for (const { name, passed, provenance } of results) {
    if (passed !== true && provenance !== 'cached' && !leftOut.has(name) && !run.notPassed.has(name)) {
      run.notPassed.set(name, name);
    }
  }
}

/**
 * Does this step's result let its phase pass? A `continueOnError` step never
 * fails its phase; any other step must pass, be answered from cache or be left
 * out by its `runScope`.
 */
export function stepLetsPhasePass(step: ValidationStep, result: StepResult | undefined): boolean {
  return step.continueOnError === true || result?.passed === true || result?.provenance === 'cached' || isOutOfScope(step);
}

/** CACHED when the plan answers the step (and does not execute it), else null */
function cachedResult(step: ValidationStep, run: RunContext, paddedName: string, log: (msg: string) => void): StepResult | null {
  const cachedFrom = run.plan?.execute.has(step.name) ? undefined : run.plan?.cached.get(step.name);
  if (!cachedFrom) {
    return null;
  }
  log(`   ⚡ ${paddedName} - CACHED (run ${cachedFrom.runId}, ${cachedFrom.age})`);
  return { name: step.name, durationSecs: 0, provenance: 'cached', cachedFrom };
}

/** A NOT RUN result, printed with its reason */
function notRunResult(
  step: ValidationStep,
  reason: string,
  paddedName: string,
  log: (msg: string) => void,
): StepResult {
  log(`   ⏭️  ${paddedName} - NOT RUN (${reason})`);
  return { name: step.name, durationSecs: 0, provenance: 'not-run', reason };
}

/**
 * Answer a step without executing it when the plan caches it, its `runScope`
 * leaves it out or a step it needs did not pass. Null means: execute it.
 */
export function answerWithoutExecuting(
  step: ValidationStep,
  run: RunContext,
  paddedName: string,
  log: (msg: string) => void,
): StepResult | null {
  const cached = cachedResult(step, run, paddedName, log);
  if (cached) {
    return cached;
  }
  if (step.runScope !== undefined && isOutOfScope(step)) {
    return notRunResult(step, `skipped (${step.runScope}-only)`, paddedName, log);
  }
  const blamed = (run.needs.get(step.name) ?? []).map(need => run.notPassed.get(need)).find(name => name !== undefined);
  if (blamed !== undefined) {
    run.notPassed.set(step.name, blamed);
    return notRunResult(step, `needs ${blamed} failed`, paddedName, log);
  }
  return null;
}

/**
 * Result for a step the run never reached (after a fail-fast failure in its
 * serial phase or an earlier one): CACHED when the plan answers it, else NOT RUN
 * with `reason`.
 */
export function unreachedStepResult(step: ValidationStep, run: RunContext, reason: string, paddedName: string, log: (msg: string) => void): StepResult {
  return cachedResult(step, run, paddedName, log)
    ?? notRunResult(step, reason, paddedName, log);
}

/** Watches one running step's timeout */
export interface StepGuard {
  /** The timeout in ms once it ran out and stopped the step, else undefined */
  timedOutAfterMs: () => number | undefined;
  dispose: () => void;
}

/**
 * Stop a running step when its timeout runs out. Arm it right after the spawn
 * and dispose of it when the process closes.
 */
export function guardRunningStep(options: {
  proc: ChildProcess;
  step: ValidationStep;
  timeoutMs: number | undefined;
  run: RunContext;
}): StepGuard {
  const { proc, step, timeoutMs, run } = options;
  let timedOut = false;
  const timer = timeoutMs === undefined
    ? undefined
    : run.timers.setTimeout(() => {
        timedOut = true;
        stopProcessGroup(proc, step.name, { graceMs: TIMEOUT_GRACE_MS }).catch(() => { /* already exited */ });
      }, timeoutMs);
  return {
    timedOutAfterMs: () => (timedOut ? timeoutMs : undefined),
    dispose: () => {
      if (timer !== undefined) run.timers.clearTimeout(timer);
    },
  };
}

/** The 0.21 fields of an executed step's result: provenance, outcome and, for a stop, why */
export function executedOutcomeFields(
  exit: StepExit,
  outcome: NonNullable<StepResult['outcome']>,
  stoppedByStep?: string,
): Pick<StepResult, 'provenance' | 'outcome' | 'stoppedByFailFast' | 'reason'> {
  if (exit.kind === 'stopped') {
    return { provenance: 'executed', outcome, stoppedByFailFast: true, reason: `killed by vv after ${stoppedByStep ?? 'another step'} failed` };
  }
  return { provenance: 'executed', outcome };
}

/** How a step that failed on its own reads in its status column, by how it ended */
const FAILURE_LABELS = {
  'own-failure': { icon: '❌', label: 'FAILED', advisory: 'failed' },
  'signal-killed': { icon: '❌', label: 'KILLED', advisory: 'killed' },
  'timed-out': { icon: '⏱️ ', label: 'TIMED OUT', advisory: 'timed out' },
} as const;

/** The status column for an executed step */
export function formatStepStatus(paddedName: string, exit: StepExit, outcome: NonNullable<StepResult['outcome']>, stoppedByStep?: string): string {
  switch (exit.kind) {
    case 'stopped':
      return `⏹️  ${paddedName} - STOPPED (killed by vv after ${stoppedByStep ?? 'another step'} failed)`;
    case 'passed':
      return `✅ ${paddedName} - PASSED`;
    case 'own-failure':
    case 'signal-killed':
    case 'timed-out': {
      const { icon, label, advisory } = FAILURE_LABELS[exit.kind];
      return outcome === 'failed-advisory' ? `⚠️  ${paddedName} - ADVISORY (${advisory}, continueOnError)` : `${icon} ${paddedName} - ${label}`;
    }
  }
}

/**
 * Suite selection and the `needs` closure (spec 2.17, 2.18)
 *
 * Pure functions over a loaded config. The config has passed the startup
 * checks in suites.ts, so names are unique and `needs` are acyclic; lookups
 * still go through Maps so a user-supplied name never resolves through
 * Object.prototype.
 */

import type { ValidationPhase, ValidationStep, VibeValidateConfig } from './schema.js';
import { DEFAULT_SUITE, declaredSuites, includesClosure, type SuiteIncludes } from './suites.js';

/** The steps of one phase that a suite selects, in config order. */
export interface SelectedPhase {
  phase: ValidationPhase;
  steps: ValidationStep[];
}

/** The command a suite is being resolved for. */
export type SuiteCommand = 'validate' | 'pre-commit' | 'state' | 'check';

/** A requested suite that the config does not declare (exit 1, listing the declared suites). */
export class UnknownSuiteError extends Error {
  declared: string[];

  constructor(requested: string, declared: string[]) {
    super(`unknown suite "${requested}"; declared suites: ${declared.join(', ')}`);
    this.name = 'UnknownSuiteError';
    this.declared = declared;
  }
}

/** The declared suites' `includes`, or undefined when the config declares none. */
function suiteIncludes(config: VibeValidateConfig): SuiteIncludes | undefined {
  const declared = config.validation.suites;
  if (!declared) return undefined;
  return new Map(Object.entries(declared).map(([name, suite]) => [name, { includes: suite.includes ?? [] }]));
}

/** Whether `suite` is one the config declares; without declared suites only `default` exists. */
function isDeclaredSuite(config: VibeValidateConfig, suite: string): boolean {
  return (suiteIncludes(config)?.has(suite)) ?? suite === DEFAULT_SUITE;
}

function allSteps(config: VibeValidateConfig): ValidationStep[] {
  return config.validation.phases.flatMap((phase) => phase.steps);
}

/** Each step's `needs` by step name, empty when it has none. */
export function needsMap(config: VibeValidateConfig): Map<string, readonly string[]> {
  return new Map(allSteps(config).map((step): [string, readonly string[]] => [step.name, step.needs ?? []]));
}

/** The given steps plus, transitively, every step they need. */
export function needsClosure(needs: ReadonlyMap<string, readonly string[]>, stepNames: Iterable<string>): Set<string> {
  const closure = new Set<string>();
  const pending = [...stepNames];
  while (pending.length > 0) {
    const name = pending.pop() as string;
    if (closure.has(name)) continue;
    closure.add(name);
    pending.push(...(needs.get(name) ?? []));
  }
  return closure;
}

/**
 * The phases and steps a suite runs: steps tagged with the suite or one it
 * includes (untagged means `default`), closed over `needs`, in config order,
 * empty phases omitted. A step pulled in by `needs` stays in its own phase.
 *
 * @throws UnknownSuiteError when the suite is not declared
 */
export function selectPhases(config: VibeValidateConfig, suite: string): SelectedPhase[] {
  if (!isDeclaredSuite(config, suite)) {
    throw new UnknownSuiteError(suite, declaredSuites(config));
  }
  const closure = includesClosure(suiteIncludes(config), suite);
  if (closure.size === 0) closure.add(suite);
  const tagged = allSteps(config)
    .filter((step) => (step.suites ?? [DEFAULT_SUITE]).some((tag) => closure.has(tag)))
    .map((step) => step.name);
  const selected = needsClosure(needsMap(config), tagged);
  return config.validation.phases
    .map((phase) => ({ phase, steps: phase.steps.filter((step) => selected.has(step.name)) }))
    .filter((entry) => entry.steps.length > 0);
}

/**
 * For each selected step, the steps that must have run for this content before
 * it may run: what it `needs`, or when it does not say, every selected step
 * before it. Steps of its own parallel phase are not before it.
 *
 * `needs: []` therefore says something else than no `needs`: that the step
 * reads nothing another step writes.
 *
 * @param options.mustPass - Only those whose pass counts: without `continueOnError` steps, which
 *   may always fail, and which no `needs` can name
 */
export function stepDependencies(phases: readonly SelectedPhase[], { mustPass = false } = {}): Map<string, readonly string[]> {
  const dependencies = new Map<string, readonly string[]>();
  const before: string[] = [];
  for (const { phase, steps } of phases) {
    const earlierPhases = [...before];
    for (const { name, needs, continueOnError } of steps) {
      dependencies.set(name, needs ?? (phase.parallel === true ? earlierPhases : [...before]));
      if (!mustPass || continueOnError !== true) before.push(name);
    }
  }
  return dependencies;
}

/**
 * The suite a command runs: the requested one, else `hooks.preCommit.suite`
 * for `pre-commit` and `default` for the rest. `--suite default` is always
 * accepted so generic tooling can pass it (2.18).
 *
 * @throws UnknownSuiteError when the requested suite is not declared
 */
export function resolveSuite(
  config: VibeValidateConfig,
  requested: string | undefined,
  command: SuiteCommand,
): string {
  if (requested === undefined) {
    return command === 'pre-commit' ? (config.hooks?.preCommit?.suite ?? DEFAULT_SUITE) : DEFAULT_SUITE;
  }
  if (requested !== DEFAULT_SUITE && !isDeclaredSuite(config, requested)) {
    throw new UnknownSuiteError(requested, declaredSuites(config));
  }
  return requested;
}

/**
 * Suites, needs and cacheEnv: constants, accessors and the startup errors (spec 2.15, 2.16, 2.2)
 *
 * `findConfigIssues` walks the raw config object (after YAML parse, before Zod)
 * so a structural failure elsewhere never hides a suite or `needs` error: every
 * error is reported at once. It is defensive about shapes; Zod reports shape
 * errors.
 *
 * Validation only: selection (which steps a suite runs) lives elsewhere.
 */

import { MIGRATION_DOCS_URL, RUNSCOPE_RECIPES } from './recipes.js';
import type { VibeValidateConfig } from './schema.js';

/** The suite `vv validate` runs, and the suite of every untagged step. */
export const DEFAULT_SUITE = 'default';

/** `validation.cacheEnv` when the config sets none; a user list replaces it. */
export const DEFAULT_CACHE_ENV = ['CI', 'NODE_ENV'] as const;

/** Suite names (spec 2.15). */
export const SUITE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Step names with this prefix are reserved for vibe-validate. */
export const RESERVED_STEP_PREFIX = 'vv:';

/**
 * The `suites: []` message, shared by the Zod `min(1)` check and
 * `findConfigIssues` so the merged report carries it once.
 */
export const EMPTY_STEP_SUITES_MESSAGE =
  'suites: [] places the step in no suite; omit `suites` to place the step in `default`';

/** Names that look like secrets must not key verdicts (spec 2.2). */
const SECRET_NAME_PATTERN =
  /(^|_)(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|PAT|AUTH|CREDENTIAL|PRIVATE|DSN|CONNECTION|COOKIE|SESSION)(_|$)/i;

/** One configuration error, at a path in the config object. */
export interface ConfigIssue {
  path: Array<string | number>;
  message: string;
}

type Path = Array<string | number>;

interface RawStep {
  name?: string;
  suites?: unknown;
  needs?: unknown;
  continueOnError?: unknown;
  runScope?: unknown;
  /** Position in config order across all phases. */
  order: number;
  phaseIndex: number;
  path: Path;
}

interface DeclaredSuite {
  includes: string[];
  optIn: unknown;
}

interface RawPhase {
  name: string;
  parallel: boolean;
}

interface RawConfigView {
  phases: RawPhase[];
  steps: RawStep[];
  /**
   * Declared suites, or undefined when `validation.suites` is absent or not an object.
   * A Map, so a user-supplied name never resolves through Object.prototype.
   */
  suites: Map<string, DeclaredSuite> | undefined;
  hookSuite: unknown;
  ciSuite: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === 'string');
}

/** Read the parts of a raw config the checks need, tolerating any shape. */
function viewRawConfig(raw: unknown): RawConfigView {
  const root = asRecord(raw) ?? {};
  const validation = asRecord(root['validation']) ?? {};
  const phases: RawPhase[] = [];
  const steps: RawStep[] = [];
  for (const [phaseIndex, phaseValue] of asArray(validation['phases']).entries()) {
    const phase = asRecord(phaseValue) ?? {};
    phases.push({
      name: typeof phase['name'] === 'string' ? phase['name'] : `#${phaseIndex + 1}`,
      parallel: phase['parallel'] === true,
    });
    for (const [stepIndex, stepValue] of asArray(phase['steps']).entries()) {
      const step = asRecord(stepValue) ?? {};
      steps.push({
        name: typeof step['name'] === 'string' ? step['name'] : undefined,
        suites: step['suites'],
        needs: step['needs'],
        continueOnError: step['continueOnError'],
        runScope: step['runScope'],
        order: steps.length,
        phaseIndex,
        path: ['validation', 'phases', phaseIndex, 'steps', stepIndex],
      });
    }
  }
  const suitesRecord = asRecord(validation['suites']);
  const suites = suitesRecord
    ? new Map(Object.entries(suitesRecord).map(([name, value]): [string, DeclaredSuite] => {
      const suite = asRecord(value) ?? {};
      return [name, { includes: strings(suite['includes']), optIn: suite['optIn'] }];
    }))
    : undefined;
  return {
    phases,
    steps,
    suites,
    hookSuite: asRecord(asRecord(root['hooks'])?.['preCommit'])?.['suite'],
    ciSuite: asRecord(root['ci'])?.['suite'],
  };
}

/**
 * Every spec 2.16 startup error in a raw config object
 *
 * Includes the `runScope` error, which callers skip until task 17b makes
 * `runScope` a startup error (`isRunScopeIssue`).
 */
export function findConfigIssues(raw: unknown): ConfigIssue[] {
  const view = viewRawConfig(raw);
  return [
    ...findStepNameIssues(view),
    ...findStepSuiteIssues(view),
    ...findSuiteDeclarationIssues(view),
    ...findNeedsIssues(view),
    ...findRunScopeIssues(view),
  ];
}

/** True for the `runScope` issue, which the loader accepts until task 17b. */
export function isRunScopeIssue(issue: ConfigIssue): boolean {
  return issue.path.at(-1) === 'runScope';
}

/** Duplicate names and the reserved `vv:` prefix. */
function findStepNameIssues(view: RawConfigView): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const seen = new Set<string>();
  for (const step of view.steps) {
    if (step.name === undefined) continue;
    if (step.name.startsWith(RESERVED_STEP_PREFIX)) {
      issues.push({
        path: [...step.path, 'name'],
        message: `step name "${step.name}" is reserved; names starting "${RESERVED_STEP_PREFIX}" belong to vibe-validate`,
      });
    }
    if (seen.has(step.name)) {
      issues.push({
        path: [...step.path, 'name'],
        message: `Duplicate step name "${step.name}"; step names must be unique across all phases`,
      });
    }
    seen.add(step.name);
  }
  return issues;
}

function stepLabel(step: RawStep): string {
  return step.name ?? `#${step.order + 1}`;
}

function declaredList(view: RawConfigView): string {
  return [...(view.suites?.keys() ?? [])].join(', ');
}

/** `suites: []`, step suites without `validation.suites`, unknown step suites. */
function findStepSuiteIssues(view: RawConfigView): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const step of view.steps) {
    if (!Array.isArray(step.suites)) continue;
    const path = [...step.path, 'suites'];
    if (step.suites.length === 0) {
      issues.push({ path, message: EMPTY_STEP_SUITES_MESSAGE });
      continue;
    }
    if (!view.suites) {
      issues.push({
        path,
        message: `step "${stepLabel(step)}" sets suites but validation.suites is not declared; declare the suites or remove the tag`,
      });
      continue;
    }
    for (const [index, name] of strings(step.suites).entries()) {
      if (!view.suites.has(name)) {
        issues.push({
          path: [...path, index],
          message: `unknown suite "${name}" in step "${stepLabel(step)}" suites; declared suites: ${declaredList(view)}`,
        });
      }
    }
  }
  return issues;
}

/** The `includes` of each declared suite; the shape selection and validation both walk. */
export type SuiteIncludes = ReadonlyMap<string, { includes: readonly string[] }>;

/**
 * Suites reachable from `start` through `includes` (start included)
 *
 * Only names present in `suites` count, so a user-supplied name never resolves
 * through Object.prototype.
 */
export function includesClosure(suites: SuiteIncludes | undefined, start: string): Set<string> {
  const closure = new Set<string>();
  const pending = [start];
  while (pending.length > 0) {
    const name = pending.pop() as string;
    const suite = suites?.get(name);
    if (closure.has(name) || !suite) continue;
    closure.add(name);
    pending.push(...suite.includes);
  }
  return closure;
}

/** The suites a step is tagged with; untagged steps are in `default`. */
function stepSuites(step: RawStep): string[] {
  return Array.isArray(step.suites) ? strings(step.suites) : [DEFAULT_SUITE];
}

/** Hook and CI suite references, checked against the declared suites (or `default` without them). */
function findSuiteReferenceIssues(view: RawConfigView): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const references: Array<[unknown, Path, string]> = [
    [view.hookSuite, ['hooks', 'preCommit', 'suite'], 'hooks.preCommit.suite'],
    [view.ciSuite, ['ci', 'suite'], 'ci.suite'],
  ];
  for (const [name, path, label] of references) {
    if (typeof name !== 'string') continue;
    if (!view.suites) {
      if (name !== DEFAULT_SUITE) {
        issues.push({
          path,
          message: `${label} "${name}" needs validation.suites; without declared suites only "${DEFAULT_SUITE}" exists`,
        });
      }
    } else if (!view.suites.has(name)) {
      issues.push({ path, message: `unknown suite "${name}" in ${label}; declared suites: ${declaredList(view)}` });
    }
  }
  return issues;
}

type DeclaredSuites = NonNullable<RawConfigView['suites']>;

const SUITES_PATH: Path = ['validation', 'suites'];

/** Errors about `validation.suites` itself and the hook/CI suite references. */
function findSuiteDeclarationIssues(view: RawConfigView): ConfigIssue[] {
  const suites = view.suites;
  if (!suites) return findSuiteReferenceIssues(view);
  return [
    ...findSuiteReferenceIssues(view),
    ...findSuiteNameAndIncludesIssues(suites),
    ...findHookSuiteMissingIssues(view),
    ...findDefaultSuiteIssues(view, suites),
    ...findEmptySuiteIssues(view, suites),
    ...findIncludesCycleIssues(suites),
  ];
}

/** Suite names that break the pattern, and `includes` naming an undeclared suite. */
function findSuiteNameAndIncludesIssues(suites: DeclaredSuites): ConfigIssue[] {
  const names = [...suites.keys()];
  return [...suites].flatMap(([name, suite]) => [
    ...(SUITE_NAME_PATTERN.test(name)
      ? []
      : [{ path: [...SUITES_PATH, name], message: `suite name "${name}" must match ${SUITE_NAME_PATTERN.source}` }]),
    ...suite.includes.flatMap((included, index) => (suites.has(included)
      ? []
      : [{
        path: [...SUITES_PATH, name, 'includes', index],
        message: `unknown suite "${included}" in validation.suites.${name}.includes; declared suites: ${names.join(', ')}`,
      }])),
  ]);
}

/** `hooks.preCommit.suite` is required with suites, whatever `enabled` says. */
function findHookSuiteMissingIssues(view: RawConfigView): ConfigIssue[] {
  if (typeof view.hookSuite === 'string') return [];
  return [{
    path: ['hooks', 'preCommit', 'suite'],
    message: 'hooks.preCommit.suite is required when validation.suites is present (even with hooks.preCommit.enabled: false)',
  }];
}

/** `default` declared, not optIn, and every other suite reachable from it or optIn. */
function findDefaultSuiteIssues(view: RawConfigView, suites: DeclaredSuites): ConfigIssue[] {
  const defaultSuite = suites.get(DEFAULT_SUITE);
  if (!defaultSuite) {
    return [{ path: SUITES_PATH, message: 'validation.suites must declare `default` (the suite `vv validate` runs)' }];
  }
  const issues: ConfigIssue[] = [];
  if (defaultSuite.optIn === true) {
    issues.push({
      path: [...SUITES_PATH, DEFAULT_SUITE, 'optIn'],
      message: 'optIn is not allowed on `default`; default is what `vv validate` runs',
    });
  }
  const reachable = includesClosure(view.suites, DEFAULT_SUITE);
  const stranded = [...suites].filter(([name, suite]) => !reachable.has(name) && suite.optIn !== true).map(([name]) => name);
  if (stranded.length > 0) {
    issues.push({
      path: SUITES_PATH,
      message: `suites neither reachable from \`default\` nor optIn: ${stranded.join(', ')}; include them from default or set optIn: true`,
    });
  }
  return issues;
}

/** Suites whose `includes` closure selects no step. */
function findEmptySuiteIssues(view: RawConfigView, suites: DeclaredSuites): ConfigIssue[] {
  return [...suites.keys()].flatMap((name) => {
    const closure = includesClosure(view.suites, name);
    const selectsAny = view.steps.some((step) => stepSuites(step).some((tag) => closure.has(tag)));
    return selectsAny
      ? []
      : [{ path: [...SUITES_PATH, name], message: `suite "${name}" selects no step: no step is tagged "${name}" or a suite it includes` }];
  });
}

function findIncludesCycleIssues(suites: DeclaredSuites): ConfigIssue[] {
  const edges = (name: string): string[] => (suites.get(name)?.includes ?? []).filter((included) => suites.has(included));
  return findCycles([...suites.keys()], edges).map((cycle) => ({
    path: [...SUITES_PATH, cycle[0], 'includes'],
    message: `validation.suites includes cycle: ${cycle.join(' -> ')}`,
  }));
}

/** A cycle as found on the walk's stack, rotated to start at its earliest node in `nodes` order, then closed. */
function canonicalCycle(loop: string[], nodes: string[]): string[] {
  const rank = (node: string): number => nodes.indexOf(node);
  const startIndex = loop.reduce((best, node, index) => (rank(node) < rank(loop[best]) ? index : best), 0);
  const rotated = [...loop.slice(startIndex), ...loop.slice(0, startIndex)];
  return [...rotated, rotated[0]];
}

/**
 * Cycles found by a depth-first walk, each reported once; every strongly
 * connected group with a cycle yields at least one.
 */
function findCycles(nodes: string[], edges: (node: string) => string[]): string[][] {
  const cycles = new Map<string, string[]>();
  const done = new Set<string>();
  const visit = (node: string, stack: string[]): void => {
    const at = stack.indexOf(node);
    if (at >= 0) {
      const cycle = canonicalCycle(stack.slice(at), nodes);
      cycles.set(cycle.join('\u0000'), cycle);
      return;
    }
    if (done.has(node)) return;
    for (const next of edges(node)) visit(next, [...stack, node]);
    done.add(node);
  };
  for (const node of nodes) visit(node, []);
  return [...cycles.values()];
}

/** The ordering error for one `needs` entry naming a known step other than itself, if any. */
function needsOrderIssue(view: RawConfigView, step: RawStep, target: RawStep, path: Path): ConfigIssue | undefined {
  const label = stepLabel(step);
  const needed = stepLabel(target);
  const phase = view.phases[step.phaseIndex];
  if (target.phaseIndex === step.phaseIndex && phase?.parallel) {
    return {
      path,
      message: `step "${label}" needs "${needed}" in the same parallel phase "${phase.name}"; move "${needed}" to an earlier phase`,
    };
  }
  if (target.order > step.order) {
    return { path, message: `step "${label}" needs "${needed}", which runs later; a step may only need an earlier step` };
  }
  return undefined;
}

/** The errors for one step's `needs` entries; `flaggedAdvisory` reports each needed advisory step once. */
function findStepNeedsIssues(
  view: RawConfigView,
  byName: ReadonlyMap<string, RawStep>,
  step: RawStep,
  flaggedAdvisory: Set<RawStep>,
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const [index, needed] of strings(step.needs).entries()) {
    const path = [...step.path, 'needs', index];
    const target = byName.get(needed);
    if (!target) {
      issues.push({ path, message: `step "${stepLabel(step)}" needs unknown step "${needed}"` });
      continue;
    }
    if (target === step) continue; // a self-need is reported as a cycle
    const orderIssue = needsOrderIssue(view, step, target, path);
    if (orderIssue) issues.push(orderIssue);
    if (target.continueOnError === true && !flaggedAdvisory.has(target)) {
      flaggedAdvisory.add(target);
      issues.push({
        path: [...target.path, 'continueOnError'],
        message: `step "${needed}" has continueOnError and is needed by "${stepLabel(step)}"; dependents would run on failed outputs`,
      });
    }
  }
  return issues;
}

/** `needs` naming an unknown, later or same-parallel-phase step, cycles, and needed advisory steps. */
function findNeedsIssues(view: RawConfigView): ConfigIssue[] {
  const byName = new Map<string, RawStep>();
  for (const step of view.steps) {
    if (step.name !== undefined && !byName.has(step.name)) byName.set(step.name, step);
  }
  const flaggedAdvisory = new Set<RawStep>();
  const issues = view.steps.flatMap((step) => findStepNeedsIssues(view, byName, step, flaggedAdvisory));

  const edges = (name: string): string[] => strings(byName.get(name)?.needs).filter((needed) => byName.has(needed));
  for (const cycle of findCycles([...byName.keys()], edges)) {
    const first = byName.get(cycle[0]);
    issues.push({ path: [...(first?.path ?? []), 'needs'], message: `needs cycle: ${cycle.join(' -> ')}` });
  }
  return issues;
}

/** One `runScope` error naming every step that sets it, with the 2.19 recipes. */
function findRunScopeIssues(view: RawConfigView): ConfigIssue[] {
  const scoped = view.steps.filter((step) => step.runScope !== undefined);
  if (scoped.length === 0) return [];
  const names = scoped.map((step) => `"${stepLabel(step)}"`).join(', ');
  const message = [
    `runScope (step ${names}) is replaced by suites in vibe-validate 0.21; nothing selects on CI any more.`,
    'Tag steps with suites instead. Three recipes:',
    '',
    ...RUNSCOPE_RECIPES,
    `Migration guide: ${MIGRATION_DOCS_URL}`,
  ].join('\n');
  return [{ path: [...scoped[0].path, 'runScope'], message }];
}

/** The `cacheEnv` names that key verdicts: the config's list, or the default. */
export function effectiveCacheEnv(config: VibeValidateConfig): string[] {
  return [...(config.validation.cacheEnv ?? DEFAULT_CACHE_ENV)];
}

/** One startup warning per `cacheEnv` name that looks like a secret (spec 2.2). */
export function findCacheEnvSecretWarnings(names: readonly string[]): string[] {
  return names
    .filter((name) => SECRET_NAME_PATTERN.test(name))
    .map((name) => `cacheEnv ${name} looks like a secret; key on a non-secret setting (model, endpoint, auth mode) instead`);
}

/** The declared suite names, or `['default']` when the config declares none. */
export function declaredSuites(config: VibeValidateConfig): string[] {
  const names = Object.keys(config.validation.suites ?? {});
  return names.length > 0 ? names : [DEFAULT_SUITE];
}

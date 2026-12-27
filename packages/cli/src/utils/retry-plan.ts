/**
 * What `--retry-failed` executes and what it answers from the ledger (spec 2.17).
 */

import { needsClosure } from '@vibe-validate/config';
import type { Coverage, Decision } from '@vibe-validate/history';

import type { BuiltRequest } from './request.js';

/** Where a cached step's answer came from, as the runner and the documents show it. */
export interface CachedFrom {
  runId: string;
  age: string;
}

const UNITS = [
  ['d', 86_400],
  ['h', 3600],
  ['m', 60],
] as const;

/** Time since `finishedAt` in its largest whole unit, e.g. `2h`. */
export function formatAge(finishedAt: string | undefined, now: number = Date.now()): string {
  const finished = finishedAt === undefined ? Number.NaN : Date.parse(finishedAt);
  if (Number.isNaN(finished)) return 'age unknown';
  const seconds = Math.max(0, Math.floor((now - finished) / 1000));
  const unit = UNITS.find(([, size]) => seconds >= size);
  return unit ? `${Math.floor(seconds / unit[1])}${unit[0]}` : `${seconds}s`;
}

export function cachedFrom(coverage: Coverage, now?: number): CachedFrom {
  return { runId: coverage.runId, age: formatAge(coverage.finishedAt, now) };
}

/**
 * The runner's plan, by step name of the current config: execute every step the
 * ledger does not cover plus, transitively, the steps those need (a needed step
 * runs again even when covered, since its output may be stale); answer the rest
 * from the runs that cover them.
 *
 * Which steps to execute comes only from the decision on current fingerprints,
 * never from the step names of a recorded run: an edited step must execute too.
 */
export function buildRetryPlan(
  request: BuiltRequest,
  decision: Decision,
  needs: ReadonlyMap<string, readonly string[]>,
  now?: number,
): { execute: Set<string>; cached: Map<string, CachedFrom> } {
  const { required } = request.decision;
  const uncovered = required.filter(({ fingerprint }) => !decision.covered.has(fingerprint)).map(({ name }) => name);
  const executing = needsClosure(needs, uncovered);

  const execute = new Set<string>();
  const cached = new Map<string, CachedFrom>();
  for (const { name, fingerprint } of required) {
    const coverage = decision.covered.get(fingerprint);
    if (coverage === undefined || executing.has(name)) execute.add(name);
    else cached.set(name, cachedFrom(coverage, now));
  }
  return { execute, cached };
}

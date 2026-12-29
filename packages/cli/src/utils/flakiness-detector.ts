/**
 * Names the steps that failed and then passed on the same tree, runtime and
 * submodules (spec 2.5): with nothing changed, the step itself is unreliable.
 */

import { DEFAULT_SUITE } from '@vibe-validate/config';
import type { StepOutcome, ValidationResult } from '@vibe-validate/core';
import type { Decision, UncoveredReason } from '@vibe-validate/history';

import type { BuiltRequest } from './request.js';
import type { NotRecorded } from './verdict.js';

/** Not `killed` or `stopped`: something other than the step ended those. */
const FLAKY_AFTER: ReadonlySet<string> = new Set<StepOutcome>(['failed', 'timed-out']);

/** With one of these the run did not verify the tree it started on. */
const OTHER_TREE: ReadonlySet<NotRecorded['reason']> = new Set(['tree-changed', 'submodule-state-unknown'] as const);

type RecordedFailure = Extract<UncoveredReason, { code: 'failed' }>;

function recordedFailure(reason: UncoveredReason | undefined): RecordedFailure | undefined {
  return reason?.code === 'failed' && FLAKY_AFTER.has(reason.outcome) && !reason.onOtherContent ? reason : undefined;
}

/**
 * @param decision - What the ledger said before the run
 * @param result - The run
 * @param notRecorded - What of the run did not reach the ledger
 * @returns A warning, or nothing when no step was flaky or validation failed
 */
export function detectFlakiness(
  request: BuiltRequest,
  decision: Decision,
  result: ValidationResult,
  notRecorded: readonly NotRecorded[] = [],
): string | undefined {
  if (decision.kind === 'hit' || !result.passed || notRecorded.some(({ reason }) => OTHER_TREE.has(reason))) return undefined;

  const flaky = (result.phases ?? []).flatMap(({ steps }) => steps).flatMap(({ name, provenance, outcome }) => {
    const failure = recordedFailure(decision.uncovered.get(request.fingerprints.get(name) ?? ''));
    if (!failure || provenance !== 'executed' || outcome !== 'passed') return [];
    const failedAt = failure.finishedAt ?? `in run ${failure.runId}`;
    return [`    - ${name} (failed ${failedAt}, passed ${result.timestamp})`];
  });
  if (flaky.length === 0) return undefined;

  const subject = request.suite === DEFAULT_SUITE ? 'Validation' : `Suite ${request.suite}`;
  return [
    `⚠️  ${subject} passed, but failed on previous run without code changes.`,
    '',
    '    Failed steps from previous run:',
    ...flaky,
    '',
    '    This may indicate flaky tests. Consider investigating:',
    '    - Non-deterministic test behavior',
    '    - System resource contention',
    '    - External dependency issues',
  ].join('\n');
}

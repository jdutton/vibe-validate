import type { StepResult, ValidationResult } from '@vibe-validate/core';
import type { LedgerRecord } from '@vibe-validate/history';
import { describe, expect, it } from 'vitest';

import { detectFlakiness } from '../../src/utils/flakiness-detector.js';
import type { NotRecorded } from '../../src/utils/verdict.js';
import { ALL_PASSED, createRequest, createRun, decideFrom, FINISHED_AT, recordFor } from '../helpers/suite-fixtures.js';

const PASSED_AT = '2026-11-13T12:00:00Z';
const request = createRequest();
const lintFailed = recordFor(request, { ...ALL_PASSED, lint: 'failed' });

/** A passing run in which `lint` ended as given. */
function runWithLint(step: Partial<StepResult> = {}, passed = true): ValidationResult {
  const lint: StepResult = { name: 'lint', provenance: 'executed', outcome: 'passed', passed: true, durationSecs: 1, ...step };
  return createRun(passed, { timestamp: PASSED_AT, phases: [{ name: 'Checks', passed, durationSecs: 1, steps: [lint] }] });
}

function detect(records: LedgerRecord[], result = runWithLint(), notRecorded: NotRecorded[] = []): string | undefined {
  return detectFlakiness(request, decideFrom(request, ...records), result, notRecorded);
}

describe('detectFlakiness', () => {
  it.each(['failed', 'timed-out'])('names a step recorded as %s that now passes, and both times', (outcome) => {
    const warning = detect([recordFor(request, { ...ALL_PASSED, lint: outcome })]);
    expect(warning).toContain('Validation passed, but failed on previous run without code changes.');
    expect(warning).toContain(`- lint (failed ${FINISHED_AT}, passed ${PASSED_AT})`);
    expect(warning).not.toContain('typecheck');
  });

  it('names the suite that passed when it is not the default one', () => {
    const commit = createRequest('commit');
    const decision = decideFrom(commit, recordFor(commit, { typecheck: 'passed', lint: 'failed' }));
    expect(detectFlakiness(commit, decision, runWithLint())).toContain('Suite commit passed, but failed on previous run');
  });

  it.each(['killed', 'stopped', 'an-outcome-of-a-newer-vv'])('says nothing of a step recorded as %s', (outcome) => {
    expect(detect([recordFor(request, { ...ALL_PASSED, lint: outcome })])).toBeUndefined();
  });

  it.each<[string, LedgerRecord[]]>([
    ['nothing is recorded', []],
    ['the step failed under another runtime', [{ ...lintFailed, runtimeKey: 'f'.repeat(64) }]],
    ['the step failed with another submodule map', [{ ...lintFailed, submodules: { lib: 'a'.repeat(40) } }]],
    ['the submodule map of the failure is unknown', [{ ...lintFailed, submodules: 'unknown' }]],
    ['the tree changed while it failed', [{ ...lintFailed, passesWithheld: 'tree-changed' }]],
    ['the step passed since', [lintFailed, recordFor(request, ALL_PASSED, { runId: 'later' })]],
  ])('says nothing when %s', (_why, records) => {
    expect(detect(records)).toBeUndefined();
  });

  it.each<[string, ValidationResult]>([
    ['validation fails', runWithLint({}, false)],
    ['the step fails again as advisory', runWithLint({ outcome: 'failed-advisory', passed: false })],
    ['the step did not run', runWithLint({ provenance: 'not-run', outcome: undefined })],
  ])('says nothing when %s', (_why, result) => {
    expect(detect([lintFailed], result)).toBeUndefined();
  });

  it.each<[NotRecorded, boolean]>([
    [{ reason: 'tree-changed', changedPaths: ['a.txt'] }, false],
    [{ reason: 'submodule-state-unknown', cause: 'no map' }, false],
    [{ reason: 'write-failed', cause: 'disk full' }, true],
  ])('compares only runs of one tree: %j', (notRecorded, reported) => {
    expect(detect([lintFailed], runWithLint(), [notRecorded]) !== undefined).toBe(reported);
  });
});

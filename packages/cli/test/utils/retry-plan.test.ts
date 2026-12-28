/**
 * The retry plan (spec 2.17, 3.1): what `--retry-failed` executes, by the
 * current config's step names.
 */

import { describe, expect, it } from 'vitest';

import { buildRequest, type BuiltRequest } from '../../src/utils/request.js';
import { buildRetryPlan, formatAge } from '../../src/utils/retry-plan.js';
import {
  ALL_PASSED,
  createRequest,
  createSuiteConfig,
  createTreeHash,
  decideFrom,
  FINISHED_AT,
  NOW,
  recordFor,
  RUN_ID,
  TOP_LEVEL,
} from '../helpers/suite-fixtures.js';

function planFor(outcomes: Record<string, string>, request: BuiltRequest = createRequest()) {
  const decision = decideFrom(request, recordFor(createRequest(), outcomes));
  const plan = buildRetryPlan(request, decision, NOW);
  return { execute: [...plan.execute], cached: [...plan.cached.keys()], plan };
}

describe('buildRetryPlan', () => {
  it('executes the failed step and answers the rest from the run that covered them', () => {
    const { execute, plan } = planFor({ ...ALL_PASSED, lint: 'failed' });
    expect(execute).toEqual(['lint']);
    expect(plan.cached).toEqual(new Map(['typecheck', 'build', 'evals'].map((name) => [name, { runId: RUN_ID, age: '2h' }])));
  });

  it('executes a step whose command was edited since the recorded run, beside the one that failed', () => {
    const edited = createSuiteConfig();
    const typecheck = edited.validation.phases[0].steps[0];
    typecheck.command = 'tsc --noEmit --strict';
    const request = buildRequest(edited, TOP_LEVEL, 'default', createTreeHash());
    expect(planFor({ ...ALL_PASSED, lint: 'failed' }, request).execute).toEqual(['typecheck', 'lint']);
  });

  it('executes a covered step again when a step that needs it executes', () => {
    const { execute, cached } = planFor({ ...ALL_PASSED, evals: 'failed' });
    expect(execute).toEqual(['build', 'evals']);
    expect(cached).toEqual(['typecheck', 'lint']);
  });

  it('executes the steps before one that does not say what it needs', () => {
    const config = createSuiteConfig();
    delete config.validation.phases[1].steps[0].needs;
    const request = buildRequest(config, TOP_LEVEL, 'default', createTreeHash());
    expect(planFor({ ...ALL_PASSED, evals: 'failed' }, request).execute).toEqual(['typecheck', 'lint', 'build', 'evals']);
    expect(planFor({ ...ALL_PASSED, lint: 'failed' }, request).execute).toEqual(['typecheck', 'lint', 'build', 'evals']);
  });

  it('executes the steps that need one without a pass, but not those that need a step it only runs again', () => {
    expect(planFor({ ...ALL_PASSED, build: 'failed' }).execute).toEqual(['build', 'evals']);
    const config = createSuiteConfig();
    config.validation.phases[1].steps.push({ name: 'report', command: 'report', needs: ['build'] });
    const request = buildRequest(config, TOP_LEVEL, 'default', createTreeHash());
    const decision = decideFrom(request, recordFor(request, { ...ALL_PASSED, evals: 'failed', report: 'passed' }));
    expect([...buildRetryPlan(request, decision, NOW).execute]).toEqual(['build', 'evals']);
  });

  it('executes nothing on a hit', () => {
    expect(planFor(ALL_PASSED).execute).toEqual([]);
  });
});

describe('formatAge', () => {
  const finished = Date.parse(FINISHED_AT);

  it.each([
    [0, '0s'],
    [59, '59s'],
    [60, '1m'],
    [2 * 3600 + 59, '2h'],
    [49 * 3600, '2d'],
    [-30, '0s'],
  ])('%d seconds reads %s', (seconds, expected) => {
    expect(formatAge(FINISHED_AT, finished + seconds * 1000)).toBe(expected);
  });

  it('says so when the run recorded no usable time', () => {
    expect(formatAge(undefined, NOW)).toBe('age unknown');
  });
});

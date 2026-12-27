/**
 * The retry plan (spec 2.17, 3.1): what `--retry-failed` executes, by the
 * current config's step names.
 */

import { needsMap, type VibeValidateConfig } from '@vibe-validate/config';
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

function planFor(outcomes: Record<string, string>, request: BuiltRequest = createRequest(), config: VibeValidateConfig = createSuiteConfig()) {
  const decision = decideFrom(request, recordFor(createRequest(), outcomes));
  const plan = buildRetryPlan(request, decision, needsMap(config), NOW);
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
    expect(planFor({ ...ALL_PASSED, lint: 'failed' }, request, edited).execute).toEqual(['typecheck', 'lint']);
  });

  it('executes a covered step again when a step that needs it executes', () => {
    const { execute, cached } = planFor({ ...ALL_PASSED, evals: 'failed' });
    expect(execute).toEqual(['build', 'evals']);
    expect(cached).toEqual(['typecheck', 'lint']);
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

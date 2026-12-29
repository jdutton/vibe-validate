/**
 * The request a command asks the ledger (spec 2.2, 2.4, 2.17): which steps,
 * under which fingerprints, tree, submodule map and runtime.
 */

import { stepFingerprint } from '@vibe-validate/history';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildRequest } from '../../src/utils/request.js';
import {
  ALL_PASSED,
  createRequest,
  createSuiteConfig,
  createTreeHash,
  decideFrom,
  recordFor,
  TOP_LEVEL,
  TREE,
} from '../helpers/suite-fixtures.js';

const names = (request: ReturnType<typeof createRequest>): string[] => request.decision.required.map((step) => step.name);

describe('buildRequest', () => {
  it('requires exactly the steps the suite selects, in config order', () => {
    expect(names(createRequest('commit'))).toEqual(['typecheck', 'lint']);
    expect(names(createRequest('default'))).toEqual(['typecheck', 'lint', 'build', 'evals']);
    expect(createRequest('default').phases.map(({ phase }) => phase.name)).toEqual(['Checks', 'Evals']);
  });

  it('keys each step by its fingerprint, with the directory relative to the hashed top level', () => {
    const request = createRequest('commit');
    const expected = stepFingerprint({ name: 'lint', command: 'eslint .', effectiveCwd: '.', continueOnError: false });
    expect(request.fingerprints.get('lint')).toBe(expected);
    expect(request.decision.required[1]).toEqual({ name: 'lint', fingerprint: expected });
  });

  it('takes the tree and submodule map from the hash it is given', () => {
    const submodules = { 'libs/x': '9ab0000000000000000000000000000000000000' as typeof TREE };
    expect(createRequest('commit', createTreeHash({ submodules })).decision).toMatchObject({ tree: TREE, submodules });
  });

  it('refuses a selection with no steps: an empty request would be answered as covered', () => {
    const config = createSuiteConfig();
    config.validation.phases = [];
    expect(() => buildRequest(config, TOP_LEVEL, 'default', createTreeHash())).toThrow('suite "default" selects no steps');
  });

  it.each([
    ['unknown', createTreeHash({ submodules: 'unknown' })],
    ['missing (outside a repository)', createTreeHash({ hash: 'unknown' as typeof TREE, submodules: undefined, topLevel: undefined })],
  ])('a submodule map that is %s is never answered, even by a record of the same tree', (_label, hash) => {
    const request = createRequest('default', hash);
    expect(request.decision.submodules).toBe('unknown');
    const decision = decideFrom(request, recordFor(createRequest('default'), ALL_PASSED), recordFor(request, ALL_PASSED));
    expect(decision.kind).toBe('miss');
    expect(decision.covered.size).toBe(0);
  });
});

describe('cacheEnv names that look like secrets', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('are warned about once per process on stderr, by name and never by value', async () => {
    vi.stubEnv('MODEL_API_KEY', 'value-that-must-not-print');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fresh = await import('../../src/utils/request.js');
    const config = createSuiteConfig({ validation: { cacheEnv: ['MODEL_API_KEY'] } });

    fresh.buildRequest(config, TOP_LEVEL, 'default', createTreeHash());
    fresh.buildRequest(config, TOP_LEVEL, 'commit', createTreeHash());

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('cacheEnv MODEL_API_KEY looks like a secret');
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain('value-that-must-not-print');
  });
});

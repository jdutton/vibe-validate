/**
 * The YAML documents vv prints, against what reads them: the published JSON schema, the strict schema,
 * and the reader of `vv watch-pr`, which has not changed since 0.20.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { ValidationResult } from '@vibe-validate/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { GitHubActionsProvider } from '../../src/services/ci-providers/github-actions.js';
import { createFixture, phase, removeFixtures, SCENARIO_TIMEOUT_MS, step, TWO_TIER_SUITES, type VvRun } from '../helpers/marker-fixture.js';
import { validateValidationResultStrict } from '../helpers/schema-helpers.js';

const packageFile = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/** The schema validator is a dependency of the extractors package. */
const requireFromExtractors = createRequire(packageFile('extractors/package.json'));

interface Ajv {
  compile(schema: unknown): { (document: unknown): boolean; errors?: unknown };
}

/** What is wrong with a document by the JSON schema file the core package publishes. */
function schemaErrorsOf(document: unknown): unknown {
  const { Ajv: Validator } = requireFromExtractors('ajv') as { Ajv: new (options: object) => Ajv };
  const { default: addFormats } = requireFromExtractors('ajv-formats') as { default: (ajv: Ajv) => void };
  const ajv = new Validator({ allErrors: true });
  addFormats(ajv);
  const isValid = ajv.compile(JSON.parse(readFileSync(packageFile('core/validate-result.schema.json'), 'utf-8')));
  return isValid(document) ? [] : isValid.errors;
}

/** What a run printed, as `gh run view --log` shows it. */
function asActionsLog({ stdout, stderr }: VvRun): string {
  return `${stderr}${stdout}`.split('\n').map((line) => `validate\tRun vv\t2026-01-01T00:00:00.0000000Z ${line}`).join('\n');
}

function stepsOf(document: ValidationResult): string[] {
  return (document.phases ?? []).flatMap(({ steps }) => steps).map(({ name, provenance, outcome }) => [name, provenance, outcome].filter(Boolean).join(' '));
}

const VALIDATIONS = ['failure', 'miss', 'hit'] as const;
const runs = {} as Record<(typeof VALIDATIONS)[number] | 'state', VvRun>;

beforeAll(async () => {
  const fx = createFixture((cmd) => ({
    validation: {
      suites: TWO_TIER_SUITES,
      phases: [
        phase('Build', [step('a', cmd('a'), { suites: ['commit'] })]),
        phase('Test', [step('b', cmd('b', 'toggle'), { needs: [] })]),
        phase('Late', [step('c', cmd('c'), { needs: ['b'] })]),
      ],
      failFast: true,
    },
    hooks: { preCommit: { suite: 'commit' } },
  }));
  fx.flag('b.fail', true);
  runs.failure = await fx.vv(['validate', '--yaml']);
  fx.flag('b.fail', false);
  runs.miss = await fx.vv(['validate', '--yaml']);
  runs.hit = await fx.vv(['validate', '--yaml']);
  runs.state = await fx.vv(['state']);
}, SCENARIO_TIMEOUT_MS);

afterAll(removeFixtures);

describe('the documents of vv', () => {
  it('cover a failure, a miss and a hit, with executed, cached and not-run steps', () => {
    const steps = Object.fromEntries(VALIDATIONS.map((name) => [name, stepsOf(parse(runs[name].stdout.replaceAll(/^---$/gm, '')) as ValidationResult)]));
    expect(steps).toEqual({
      failure: ['a executed passed', 'b executed failed', 'c not-run'],
      miss: ['a cached', 'b executed passed', 'c executed passed'],
      hit: ['a cached', 'b cached', 'c cached'],
    });
    expect(parse(runs.state.stdout)).toMatchObject({ passed: true, suites: { commit: expect.any(String), default: expect.any(String) } });
  });

  it.each([...VALIDATIONS, 'state'] as const)('match both schemas: %s', (name) => {
    const document: unknown = parse(runs[name].stdout.replaceAll(/^---$/gm, ''));
    expect(schemaErrorsOf(document)).toEqual([]);
    expect(validateValidationResultStrict(document)).toEqual(document);
  });

  it.each([['failure', false], ['miss', true], ['hit', true]] as const)('are found in a CI log by watch-pr, and by 0.20: %s', (name, passed) => {
    const { stdout } = runs[name];
    expect(stdout).toMatch(/^---\npassed: (true|false)\n/);
    expect(stdout).toMatch(/\n---\n$/);
    const document = parse(stdout.replaceAll(/^---$/gm, '')) as ValidationResult;
    expect(document.passed).toBe(passed);
    expect(new GitHubActionsProvider().extractValidationResult(asActionsLog(runs[name]))).toEqual(document);
  });
});

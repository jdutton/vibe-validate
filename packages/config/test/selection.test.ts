/**
 * Suite selection and the `needs` closure (spec 2.17, 2.18)
 *
 * Every config is loaded through the real loader, so each case also passes 2.16.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { loadConfigFromFile } from '../src/loader.js';
import { needsClosure, needsMap, resolveSuite, selectPhases, stepDependencies, UnknownSuiteError } from '../src/selection.js';

import { stepNames, useYamlLoader } from './load-helpers.js';

const load = useYamlLoader();

const PLAIN = `
validation:
  phases:
    - name: One
      steps:
        - { name: a, command: echo a }
    - name: Two
      parallel: true
      steps:
        - { name: b, command: echo b }
        - { name: c, command: echo c }
`;

/** Build -> Checks; typecheck (commit) needs build (tagged docs, so another suite). */
const CROSS_SUITE = `
validation:
  suites:
    commit: {}
    docs: {}
    default: { includes: [commit, docs] }
  phases:
    - name: Build
      steps:
        - { name: build, command: echo build, suites: [docs] }
    - name: Checks
      parallel: true
      steps:
        - { name: typecheck, command: echo tc, suites: [commit], needs: [build] }
        - { name: links, command: echo links, suites: [docs] }
        - { name: integration, command: echo int }
hooks: { preCommit: { suite: commit } }
`;

describe('selectPhases', () => {
  it('untagged steps are default', async () => {
    const config = await load(PLAIN);
    expect(stepNames(selectPhases(config, 'default'))).toEqual([['a'], ['b', 'c']]);
  });

  it('untagged steps are default when suites are declared', async () => {
    const config = await load(CROSS_SUITE);
    expect(stepNames(selectPhases(config, 'default'))).toEqual([['build'], ['typecheck', 'links', 'integration']]);
  });

  it('suites that include each other select the same steps', async () => {
    const config = await load(`
validation:
  suites: { a: { includes: [default] }, default: { includes: [a] }, self: { includes: [self], optIn: true } }
  phases:
    - name: P
      steps:
        - { name: in-a, command: echo, suites: [a] }
        - { name: loose, command: echo }
        - { name: in-self, command: echo, suites: [self] }
hooks: { preCommit: { suite: default } }
`);
    expect(stepNames(selectPhases(config, 'a'))).toEqual([['in-a', 'loose']]);
    expect(stepNames(selectPhases(config, 'default'))).toEqual([['in-a', 'loose']]);
    expect(stepNames(selectPhases(config, 'self'))).toEqual([['in-self']]);
  });

  it('includes is transitive set union', async () => {
    const config = await load(`
validation:
  suites:
    a: {}
    b: { includes: [a] }
    c: {}
    default: { includes: [b, c] }
  phases:
    - name: P
      steps:
        - { name: in-a, command: echo, suites: [a] }
        - { name: in-b, command: echo, suites: [b] }
        - { name: in-c, command: echo, suites: [c] }
        - { name: in-both, command: echo, suites: [a, c] }
        - { name: loose, command: echo }
hooks: { preCommit: { suite: default } }
`);
    expect(stepNames(selectPhases(config, 'b'))).toEqual([['in-a', 'in-b', 'in-both']]);
    expect(stepNames(selectPhases(config, 'c'))).toEqual([['in-c', 'in-both']]);
    expect(stepNames(selectPhases(config, 'default'))).toEqual([['in-a', 'in-b', 'in-c', 'in-both', 'loose']]);
  });

  it('needs closure pulls a step from another suite into its own phase', async () => {
    const config = await load(CROSS_SUITE);
    const selected = selectPhases(config, 'commit');
    expect(stepNames(selected)).toEqual([['build'], ['typecheck']]);
    expect(selected.map((entry) => entry.phase.name)).toEqual(['Build', 'Checks']);
  });

  it('a step pulled by needs keeps its phase parallel setting', async () => {
    const config = await load(`
validation:
  suites:
    commit: {}
    default: { includes: [commit] }
  phases:
    - name: Parallel warmup
      parallel: true
      steps:
        - { name: warm, command: echo warm }
        - { name: other, command: echo other }
    - name: Serial store
      parallel: false
      steps:
        - { name: seed, command: echo seed }
        - { name: lint, command: echo lint, suites: [commit], needs: [warm, seed] }
hooks: { preCommit: { suite: commit } }
`);
    const selected = selectPhases(config, 'commit');
    expect(stepNames(selected)).toEqual([['warm'], ['seed', 'lint']]);
    expect(selected.map((entry) => entry.phase.parallel)).toEqual([true, false]);
  });

  it('empty phases omitted', async () => {
    const config = await load(CROSS_SUITE);
    const selected = selectPhases(config, 'docs');
    expect(selected.map((entry) => entry.phase.name)).toEqual(['Build', 'Checks']);
    expect(stepNames(selected)).toEqual([['build'], ['links']]);
    const plain = await load(`
validation:
  suites: { only: {}, default: { includes: [only] } }
  phases:
    - { name: Skipped, steps: [{ name: x, command: echo x }] }
    - { name: Kept, steps: [{ name: y, command: echo y, suites: [only] }] }
hooks: { preCommit: { suite: only } }
`);
    expect(selectPhases(plain, 'only').map((entry) => entry.phase.name)).toEqual(['Kept']);
  });

  it('config order kept', async () => {
    const config = await load(`
validation:
  phases:
    - name: P
      steps:
        - { name: z, command: echo z }
        - { name: y, command: echo y, needs: [z] }
        - { name: x, command: echo x }
`);
    expect(stepNames(selectPhases(config, 'default'))).toEqual([['z', 'y', 'x']]);
  });

  it('rejects an undeclared suite and a prototype name', async () => {
    const config = await load(CROSS_SUITE);
    expect(() => selectPhases(config, 'nope')).toThrow(UnknownSuiteError);
    expect(() => selectPhases(config, 'constructor')).toThrow(UnknownSuiteError);
  });
});

describe('needsMap and needsClosure', () => {
  it('maps every step to its needs, empty when none', async () => {
    const config = await load(CROSS_SUITE);
    expect(needsMap(config).get('typecheck')).toEqual(['build']);
    expect(needsMap(config).get('build')).toEqual([]);
    expect(needsMap(config).has('constructor')).toBe(false);
  });

  it('closes transitively and includes the roots', async () => {
    const config = await load(await readVatFixtureText());
    const closure = needsClosure(needsMap(config), ['VAT dogfood: verify all artifacts']);
    expect(closure).toEqual(new Set([
      'Build packages',
      'VAT dogfood: build skills and claude artifacts',
      'VAT dogfood: verify all artifacts',
    ]));
  });

  it('ignores a prototype name as a root', async () => {
    const config = await load(CROSS_SUITE);
    expect([...needsClosure(needsMap(config), ['constructor'])]).toEqual(['constructor']);
  });
});

describe('stepDependencies', () => {
  const PHASES = `
validation:
  phases:
    - name: Serial
      steps:
        - { name: a, command: echo a }
        - { name: b, command: echo b }
        - { name: declared, command: echo d, needs: [a] }
        - { name: independent, command: echo i, needs: [] }
    - name: Parallel
      parallel: true
      steps:
        - { name: c, command: echo c }
        - { name: d, command: echo d }
`;

  it('without needs a step depends on every step before it, but not on those beside it', async () => {
    const dependencies = stepDependencies(selectPhases(await load(PHASES), 'default'));
    const all = ['a', 'b', 'declared', 'independent'];
    expect(Object.fromEntries(dependencies)).toEqual({ a: [], b: ['a'], declared: ['a'], independent: [], c: all, d: all });
  });

  it('counts only the steps that the suite selects', async () => {
    const dependencies = stepDependencies(selectPhases(await load(CROSS_SUITE), 'docs'));
    const selected = new Set(dependencies.keys());
    for (const names of dependencies.values()) expect(names.every((name) => selected.has(name))).toBe(true);
  });

  it('mustPass leaves out a step that may fail', async () => {
    const phases = selectPhases(await load(PHASES.replace('command: echo a }', 'command: echo a, continueOnError: true }').replace('[a]', '[b]')), 'default');
    const later = ['b', 'declared', 'independent'];
    expect(Object.fromEntries(stepDependencies(phases, { mustPass: true }))).toEqual({ a: [], b: [], declared: ['b'], independent: [], c: later, d: later });
    expect(stepDependencies(phases).get('b')).toEqual(['a']);
  });
});

const VAT_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'vat-suites.yaml');

/** The VAT fixture text, for tests that load it through `load`. */
function readVatFixtureText(): Promise<string> {
  return readFile(VAT_FIXTURE, 'utf-8');
}

describe('resolveSuite', () => {
  it('undeclared --suite throws listing declared suites', async () => {
    const config = await load(CROSS_SUITE);
    for (const command of ['validate', 'pre-commit', 'state', 'check'] as const) {
      expect(() => resolveSuite(config, 'fast', command)).toThrow(UnknownSuiteError);
    }
    try {
      resolveSuite(config, 'fast', 'validate');
    } catch (error) {
      expect(error).toBeInstanceOf(UnknownSuiteError);
      expect((error as UnknownSuiteError).declared).toEqual(['commit', 'docs', 'default']);
      expect((error as Error).message).toContain('unknown suite "fast"');
      expect((error as Error).message).toContain('declared suites: commit, docs, default');
    }
  });

  it('a prototype name is not a declared suite', async () => {
    const config = await load(CROSS_SUITE);
    expect(() => resolveSuite(config, 'constructor', 'validate')).toThrow(UnknownSuiteError);
    expect(() => resolveSuite(config, 'toString', 'state')).toThrow(UnknownSuiteError);
  });

  it('--suite default accepted without declared suites', async () => {
    const config = await load(PLAIN);
    expect(resolveSuite(config, 'default', 'validate')).toBe('default');
    expect(() => resolveSuite(config, 'commit', 'validate')).toThrow(UnknownSuiteError);
    expect(() => resolveSuite(config, 'constructor', 'validate')).toThrow(UnknownSuiteError);
  });

  it('a declared suite is accepted', async () => {
    const config = await load(CROSS_SUITE);
    expect(resolveSuite(config, 'docs', 'validate')).toBe('docs');
  });

  it('no --suite: validate, state and check run default', async () => {
    const config = await load(CROSS_SUITE);
    for (const command of ['validate', 'state', 'check'] as const) {
      expect(resolveSuite(config, undefined, command)).toBe('default');
    }
  });

  it('pre-commit default is hooks.preCommit.suite', async () => {
    const config = await load(CROSS_SUITE);
    expect(resolveSuite(config, undefined, 'pre-commit')).toBe('commit');
    expect(resolveSuite(config, 'docs', 'pre-commit')).toBe('docs');
    const plain = await load(PLAIN);
    expect(resolveSuite(plain, undefined, 'pre-commit')).toBe('default');
  });
});

describe('VAT adopter fixture', () => {
  it('loads, and the hook suite is commit', async () => {
    const config = await loadConfigFromFile(VAT_FIXTURE);
    expect(resolveSuite(config, undefined, 'pre-commit')).toBe('commit');
  });

  it('commit selects Build packages, TypeScript type checking, ESLint', async () => {
    const config = await loadConfigFromFile(VAT_FIXTURE);
    expect(stepNames(selectPhases(config, 'commit'))).toEqual([['Build packages', 'TypeScript type checking', 'ESLint']]);
  });

  it('default selects every step', async () => {
    const config = await loadConfigFromFile(VAT_FIXTURE);
    const all = config.validation.phases.map((phase) => phase.steps.map((step) => step.name));
    expect(stepNames(selectPhases(config, 'default'))).toEqual(all);
  });
});

/**
 * Spec 2.16 startup errors for suites, needs and cacheEnv (vv 0.21)
 *
 * Every error is loaded through the real loader from a temp YAML file, beside a
 * negative control that differs only in the offending detail and loads cleanly.
 * The runScope error is pinned on findConfigIssues until the loader rejects
 * runScope (task 17b).
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTempTestDir } from '@vibe-validate/utils/test-helpers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { loadConfigFromFile } from '../src/loader.js';
import { RUNSCOPE_RECIPES } from '../src/recipes.js';
import { safeValidateConfig, type VibeValidateConfig } from '../src/schema.js';
import {
  DEFAULT_CACHE_ENV,
  DEFAULT_SUITE,
  declaredSuites,
  effectiveCacheEnv,
  findCacheEnvSecretWarnings,
  findConfigIssues,
} from '../src/suites.js';

type Raw = Record<string, unknown>;
type StepSpec = Raw & { name: string };
type PhaseSpec = { name: string; parallel?: boolean; steps: StepSpec[] };

let testDir: string;
let fileCounter = 0;

beforeAll(async () => {
  testDir = await createTempTestDir();
});

afterAll(async () => {
  await rm(testDir, { recursive: true, force: true });
});

/** A step with a command derived from its name. */
function createStep(name: string, extra: Raw = {}): StepSpec {
  return { name, command: `echo ${name.replaceAll(' ', '-')}`, ...extra };
}

/** A phase; serial unless `parallel` is passed. */
function createPhase(name: string, steps: StepSpec[], parallel = false): PhaseSpec {
  return { name, parallel, steps };
}

/** A config without suites: one serial phase holding the given steps. */
function createPlainConfig(steps: StepSpec[], extra: Raw = {}): Raw {
  return { validation: { phases: [createPhase('Checks', steps)] }, ...extra };
}

/**
 * A two-tier suites config (commit + default) that passes every check;
 * overrides replace top-level parts.
 */
function createSuitesConfig(overrides: {
  suites?: Raw;
  phases?: PhaseSpec[];
  hooks?: Raw;
  ci?: Raw;
  validation?: Raw;
} = {}): Raw {
  return {
    validation: {
      suites: overrides.suites ?? { commit: {}, default: { includes: ['commit'] } },
      phases: overrides.phases ?? [
        createPhase('Checks', [createStep('lint', { suites: ['commit'] }), createStep('integration')]),
      ],
      ...overrides.validation,
    },
    hooks: overrides.hooks ?? { preCommit: { suite: 'commit' } },
    ...(overrides.ci ? { ci: overrides.ci } : {}),
  };
}

/** Write the object as YAML to a fresh temp file and return its path. */
async function writeConfig(raw: Raw): Promise<string> {
  fileCounter += 1;
  const dir = join(testDir, `case-${fileCounter}`);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'vibe-validate.config.yaml');
  await writeFile(path, stringify(raw));
  return path;
}

/** Load through the real loader and return the rejection message. */
async function loadExpectingFailure(raw: Raw): Promise<string> {
  const path = await writeConfig(raw);
  try {
    await loadConfigFromFile(path);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the loader to reject the config');
}

/** Assert the loader rejects the config with every given text in its message. */
async function expectLoadError(raw: Raw, ...texts: string[]): Promise<string> {
  const message = await loadExpectingFailure(raw);
  for (const text of texts) expect(message).toContain(text);
  return message;
}

/** Assert the loader accepts the config. */
async function expectLoads(raw: Raw): Promise<VibeValidateConfig> {
  const path = await writeConfig(raw);
  return loadConfigFromFile(path);
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('spec 2.16 startup errors through the real loader', () => {
  it('suites without default', async () => {
    await expectLoadError(
      createSuitesConfig({ suites: { commit: {} }, hooks: { preCommit: { suite: 'commit' } } }),
      'validation.suites must declare `default`',
    );
    await expectLoads(createSuitesConfig());
  });

  it('suites without hooks.preCommit.suite (also with enabled: false)', async () => {
    const expected = 'hooks.preCommit.suite is required when validation.suites is present';
    await expectLoadError(createSuitesConfig({ hooks: { preCommit: {} } }), expected);
    await expectLoadError(createSuitesConfig({ hooks: { preCommit: { enabled: false } } }), expected);
    await expectLoadError({ validation: createSuitesConfig().validation }, expected);
    await expectLoads(createSuitesConfig({ hooks: { preCommit: { enabled: false, suite: 'commit' } } }));
  });

  it('suite neither reachable nor optIn (all named)', async () => {
    const phases = [createPhase('Checks', [
      createStep('lint'), createStep('docs', { suites: ['docs'] }), createStep('evals', { suites: ['evals'] }),
    ])];
    const message = await expectLoadError(
      createSuitesConfig({ suites: { default: {}, docs: {}, evals: {} }, phases, hooks: { preCommit: { suite: 'default' } } }),
      'neither reachable from `default` nor optIn: docs, evals',
    );
    expect(countOccurrences(message, 'neither reachable')).toBe(1);
    await expectLoads(createSuitesConfig({
      suites: { default: { includes: ['docs'] }, docs: {}, evals: { optIn: true } },
      phases,
      hooks: { preCommit: { suite: 'default' } },
    }));
  });

  it('suite whose closure selects no step', async () => {
    await expectLoadError(
      createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'] }, release: { optIn: true } } }),
      'suite "release" selects no step',
    );
    await expectLoads(createSuitesConfig({
      suites: { commit: {}, default: { includes: ['commit'] }, release: { includes: ['default'], optIn: true } },
    }));
  });

  describe('unknown suite', () => {
    it('in a step\'s suites', async () => {
      await expectLoadError(
        createSuitesConfig({ phases: [createPhase('Checks', [createStep('lint', { suites: ['comit'] }), createStep('x')])] }),
        'unknown suite "comit" in step "lint" suites',
        'declared suites: commit, default',
      );
      await expectLoads(createSuitesConfig());
    });

    it('in includes', async () => {
      await expectLoadError(
        createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit', 'docs'] } } }),
        'unknown suite "docs" in validation.suites.default.includes',
      );
      await expectLoads(createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'] } } }));
    });

    it('in hooks.preCommit.suite', async () => {
      await expectLoadError(createSuitesConfig({ hooks: { preCommit: { suite: 'fast' } } }), 'unknown suite "fast" in hooks.preCommit.suite');
      await expectLoads(createSuitesConfig({ hooks: { preCommit: { suite: 'default' } } }));
    });

    it('in ci.suite', async () => {
      await expectLoadError(createSuitesConfig({ ci: { suite: 'full' } }), 'unknown suite "full" in ci.suite');
      await expectLoads(createSuitesConfig({ ci: { suite: 'default' } }));
    });
  });

  it('includes cycle', async () => {
    await expectLoadError(
      createSuitesConfig({ suites: { commit: { includes: ['default'] }, default: { includes: ['commit'] } } }),
      'includes cycle: commit -> default -> commit',
    );
    await expectLoadError(
      createSuitesConfig({ suites: { commit: { includes: ['commit'] }, default: { includes: ['commit'] } } }),
      'includes cycle: commit -> commit',
    );
    await expectLoads(createSuitesConfig());
  });

  it('suites: [] says "omit `suites` to place the step in `default`" exactly once', async () => {
    const phases = [createPhase('Checks', [createStep('lint', { suites: [] }), createStep('unit', { suites: ['commit'] })])];
    const message = await expectLoadError(createSuitesConfig({ phases }), 'omit `suites` to place the step in `default`');
    expect(countOccurrences(message, 'omit `suites`')).toBe(1);
    const plain = await expectLoadError(createPlainConfig([createStep('lint', { suites: [] })]), 'omit `suites`');
    expect(countOccurrences(plain, 'omit `suites`')).toBe(1);
    await expectLoads(createSuitesConfig({
      phases: [createPhase('Checks', [createStep('lint'), createStep('unit', { suites: ['commit'] })])],
    }));
  });

  it('step suites without validation.suites', async () => {
    await expectLoadError(
      createPlainConfig([createStep('lint', { suites: ['default'] })]),
      'step "lint" sets suites but validation.suites is not declared',
    );
    await expectLoads(createPlainConfig([createStep('lint')]));
  });

  it('non-default hook suite without validation.suites', async () => {
    await expectLoadError(
      createPlainConfig([createStep('lint')], { hooks: { preCommit: { suite: 'commit' } } }),
      'hooks.preCommit.suite "commit" needs validation.suites',
    );
    await expectLoads(createPlainConfig([createStep('lint')], { hooks: { preCommit: { suite: 'default' } } }));
  });

  it('non-default ci suite without validation.suites', async () => {
    await expectLoadError(
      createPlainConfig([createStep('lint')], { ci: { suite: 'full' } }),
      'ci.suite "full" needs validation.suites',
    );
    await expectLoads(createPlainConfig([createStep('lint')], { ci: { suite: 'default' } }));
  });

  it('duplicate step names', async () => {
    await expectLoadError(
      { validation: { phases: [createPhase('A', [createStep('lint')]), createPhase('B', [createStep('lint')])] } },
      'Duplicate step name "lint"; step names must be unique across all phases',
    );
    await expectLoads({ validation: { phases: [createPhase('A', [createStep('lint')]), createPhase('B', [createStep('lint 2')])] } });
  });

  it('step name starting vv:', async () => {
    await expectLoadError(createPlainConfig([createStep('vv:lint')]), 'step name "vv:lint" is reserved');
    await expectLoads(createPlainConfig([createStep('lint vv:')]));
  });

  describe('needs', () => {
    it('unknown', async () => {
      await expectLoadError(createPlainConfig([createStep('unit', { needs: ['biuld'] })]), 'step "unit" needs unknown step "biuld"');
      await expectLoads(createPlainConfig([createStep('build'), createStep('unit', { needs: ['build'] })]));
    });

    it('later', async () => {
      const phases = [createPhase('Checks', [createStep('unit', { needs: ['build'] })]), createPhase('Build', [createStep('build')])];
      await expectLoadError({ validation: { phases } }, 'step "unit" needs "build", which runs later');
      await expectLoads({ validation: { phases: [phases[1], phases[0]] } });
    });

    it('same parallel phase', async () => {
      const steps = [createStep('build'), createStep('unit', { needs: ['build'] })];
      await expectLoadError(
        { validation: { phases: [createPhase('Checks', steps, true)] } },
        'step "unit" needs "build" in the same parallel phase "Checks"',
      );
      await expectLoads({ validation: { phases: [createPhase('Build', [steps[0]]), createPhase('Checks', [steps[1]], true)] } });
    });

    it('cycle', async () => {
      await expectLoadError(createPlainConfig([createStep('a', { needs: ['b'] }), createStep('b', { needs: ['a'] })]), 'needs cycle: a -> b -> a');
      await expectLoadError(createPlainConfig([createStep('a', { needs: ['a'] })]), 'needs cycle: a -> a');
      await expectLoads(createPlainConfig([createStep('a'), createStep('b', { needs: ['a'] })]));
    });

    it('earlier step of same serial phase is accepted', async () => {
      const config = await expectLoads(createPlainConfig([createStep('build'), createStep('unit', { needs: ['build'] })]));
      expect(config.validation.phases[0].steps[1].needs).toEqual(['build']);
      await expectLoadError(createPlainConfig([createStep('unit', { needs: ['build'] }), createStep('build')]), 'which runs later');
    });
  });

  it('needed step with continueOnError', async () => {
    await expectLoadError(
      createPlainConfig([createStep('build', { continueOnError: true }), createStep('unit', { needs: ['build'] })]),
      'step "build" has continueOnError and is needed by "unit"',
    );
    await expectLoads(createPlainConfig([createStep('build', { continueOnError: true }), createStep('unit')]));
  });

  it('optIn on default', async () => {
    await expectLoadError(
      createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'], optIn: true } } }),
      'optIn is not allowed on `default`',
    );
    await expectLoads(createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'], optIn: false } } }));
  });

  it('suite name must match ^[A-Za-z0-9][A-Za-z0-9_-]*$', async () => {
    for (const bad of ['-x', '_x', 'a.b', 'a b']) {
      await expectLoadError(
        createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'] }, [bad]: { optIn: true, includes: ['default'] } } }),
        `suite name "${bad}" must match ^[A-Za-z0-9][A-Za-z0-9_-]*$`,
      );
    }
    for (const good of ['a', 'A1_b-c']) {
      await expectLoads(createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit'] }, [good]: { optIn: true, includes: ['default'] } } }));
    }
  });
});

describe('only declared suite names are suites (Object.prototype names are not)', () => {
  it('constructor as hook suite, ci suite, step suite and inside includes gives the unknown-suite error', async () => {
    await expectLoadError(
      createSuitesConfig({ hooks: { preCommit: { suite: 'constructor' } } }),
      'unknown suite "constructor" in hooks.preCommit.suite',
    );
    await expectLoadError(createSuitesConfig({ ci: { suite: 'constructor' } }), 'unknown suite "constructor" in ci.suite');
    await expectLoadError(
      createSuitesConfig({ phases: [createPhase('Checks', [createStep('lint', { suites: ['constructor'] }), createStep('x', { suites: ['commit'] })])] }),
      'unknown suite "constructor" in step "lint" suites',
    );
    await expectLoadError(
      createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit', 'constructor'] } } }),
      'unknown suite "constructor" in validation.suites.default.includes',
    );
  });

  it('toString in includes is a config error, not a throw', async () => {
    const raw = createSuitesConfig({ suites: { commit: {}, default: { includes: ['commit', 'toString'] } } });
    expect(() => findConfigIssues(raw)).not.toThrow();
    const message = await expectLoadError(raw, 'unknown suite "toString" in validation.suites.default.includes');
    expect(message).toContain('Invalid configuration');
  });

  it('negative control: constructor declared as a suite loads', async () => {
    const config = await expectLoads(createSuitesConfig({
      suites: { constructor: {}, default: { includes: ['constructor'] } },
      phases: [createPhase('Checks', [createStep('lint', { suites: ['constructor'] }), createStep('unit')])],
      hooks: { preCommit: { suite: 'constructor' } },
      ci: { suite: 'constructor' },
    }));
    expect(declaredSuites(config)).toEqual(['constructor', 'default']);
  });
});

describe('runScope (findConfigIssues until task 17b rejects it in the loader)', () => {
  const runScopeConfig = createPlainConfig([createStep('audit', { runScope: 'ci' }), createStep('lint')]);

  it('runScope error prints the three recipes and a docs link', async () => {
    const issues = findConfigIssues(runScopeConfig);
    const runScope = issues.filter((issue) => issue.path.at(-1) === 'runScope');
    expect(runScope).toHaveLength(1);
    expect(runScope[0].message).toContain('runScope (step "audit")');
    expect(RUNSCOPE_RECIPES).toHaveLength(3);
    for (const recipe of RUNSCOPE_RECIPES) expect(runScope[0].message).toContain(recipe);
    expect(runScope[0].message).toContain('https://github.com/jdutton/vibe-validate/blob/main/docs/migration-0.21.md');
    expect(findConfigIssues(createPlainConfig([createStep('audit'), createStep('lint')]))).toEqual([]);
    // Until task 17b the loader keeps main's behaviour and accepts runScope.
    await expectLoads(runScopeConfig);
  });

  it('reports a runScope error and an unknown-suite error together', () => {
    const raw = createSuitesConfig({
      phases: [createPhase('Checks', [createStep('audit', { runScope: 'ci', suites: ['commit'] }), createStep('lint', { suites: ['nope'] })])],
    });
    const messages = findConfigIssues(raw).map((issue) => issue.message);
    expect(messages.some((m) => m.startsWith('runScope'))).toBe(true);
    expect(messages.some((m) => m.includes('unknown suite "nope"'))).toBe(true);
  });
});

describe('every error at once, structural failures included', () => {
  it('reports a structural error beside suite errors', async () => {
    const raw = createSuitesConfig({
      phases: [createPhase('Checks', [createStep('lint', { suites: ['commit'], timeout: 'soon' }), createStep('lint')])],
      hooks: { preCommit: { suite: 'fast' } },
    });
    await expectLoadError(raw, 'timeout', 'Duplicate step name "lint"', 'unknown suite "fast"');
    const result = safeValidateConfig(raw);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.join('\n')).toContain('unknown suite "fast"');
      expect(result.errors.join('\n')).toContain('Duplicate step name');
    }
  });

  it('findConfigIssues tolerates a malformed raw object', () => {
    for (const raw of [null, 42, 'x', {}, { validation: 1 }, { validation: { phases: 'x', suites: [] } }, { validation: { phases: [null, { steps: [7] }] } }]) {
      expect(() => findConfigIssues(raw)).not.toThrow();
    }
  });
});

describe('cacheEnv (spec 2.2, 3.4)', () => {
  const secretWords = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'PASS', 'PWD', 'PAT', 'AUTH', 'CREDENTIAL', 'PRIVATE', 'DSN', 'CONNECTION', 'COOKIE', 'SESSION'];

  it('secret-name warning for each listed word; none for PATH, AUTHOR, PASSAGE', () => {
    for (const word of secretWords) {
      for (const name of [word, `API_${word}`, `${word}_FILE`, word.toLowerCase()]) {
        expect(findCacheEnvSecretWarnings([name])).toEqual([
          `cacheEnv ${name} looks like a secret; key on a non-secret setting (model, endpoint, auth mode) instead`,
        ]);
      }
    }
    expect(findCacheEnvSecretWarnings(['API_KEY', 'GH_PAT'])).toHaveLength(2);
    expect(findCacheEnvSecretWarnings(['PATH', 'AUTHOR', 'PASSAGE', 'CI', 'NODE_ENV', 'NET_AVAILABLE'])).toEqual([]);
  });

  it('cacheEnv list replaces the default', async () => {
    expect(DEFAULT_CACHE_ENV).toEqual(['CI', 'NODE_ENV']);
    const replaced = await expectLoads(createPlainConfig([createStep('lint')], {}));
    expect(effectiveCacheEnv(replaced)).toEqual(['CI', 'NODE_ENV']);
    const custom = await expectLoads({ validation: { cacheEnv: ['NET_AVAILABLE'], phases: [createPhase('Checks', [createStep('lint')])] } });
    expect(effectiveCacheEnv(custom)).toEqual(['NET_AVAILABLE']);
    const empty = await expectLoads({ validation: { cacheEnv: [], phases: [createPhase('Checks', [createStep('lint')])] } });
    expect(effectiveCacheEnv(empty)).toEqual([]);
  });
});

describe('2.19 recipes', () => {
  it('each recipe loads cleanly through the real loader', async () => {
    for (const recipe of RUNSCOPE_RECIPES) {
      const path = await writeConfig({});
      await writeFile(path, recipe);
      await expect(loadConfigFromFile(path)).resolves.toBeDefined();
    }
  });
});

describe('declaredSuites', () => {
  it('is [default] without validation.suites and the declared names with it', async () => {
    expect(DEFAULT_SUITE).toBe('default');
    expect(declaredSuites(await expectLoads(createPlainConfig([createStep('lint')])))).toEqual(['default']);
    expect(declaredSuites(await expectLoads(createSuitesConfig()))).toEqual(['commit', 'default']);
  });
});

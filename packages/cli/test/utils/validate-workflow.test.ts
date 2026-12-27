/**
 * What `validate` and `pre-commit` do with a suite, in a real repository with
 * the real ledger and runner.
 */

import { writeFileSync } from 'node:fs';
import { inspect } from 'node:util';

import type { VibeValidateConfig } from '@vibe-validate/config';
import * as core from '@vibe-validate/core';
import * as git from '@vibe-validate/git';
import * as utils from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { runValidateWorkflow, type ValidateWorkflowOptions } from '../../src/utils/validate-workflow.js';
import { setupCommanderTest, setupTempDirTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { createLedgerConfig, flushStdout, printed, recordOutcomes, setupLedgerRepo, written, type LedgerRepo } from '../helpers/ledger-repo.js';
import { readLedgerRecords } from '../helpers/marker-fixture.js';

vi.mock('@vibe-validate/core', async () => {
  const actual = await vi.importActual<typeof core>('@vibe-validate/core');
  return {
    ...actual,
    runValidation: vi.fn(actual.runValidation),
  };
});
vi.mock('@vibe-validate/utils', async () => {
  const actual = await vi.importActual<typeof utils>('@vibe-validate/utils');
  return {
    ...actual,
    runDependencyCheck: vi.fn(actual.runDependencyCheck),
  };
});
vi.mock('@vibe-validate/git', async () => {
  const actual = await vi.importActual<typeof git>('@vibe-validate/git');
  return { ...actual, getGitTreeHash: vi.fn(actual.getGitTreeHash) };
});

const POOR_EXTRACTION = {
  summary: 'unparsed output',
  totalErrors: 0,
  errors: [],
  metadata: { confidence: 10, completeness: 10, issues: [] },
};

function run(config: VibeValidateConfig, options: Partial<ValidateWorkflowOptions> = {}) {
  return runValidateWorkflow(config, {
    command: 'validate',
    suite: 'default',
    configDir: process.cwd(),
    context: { isAgent: false, isCI: false, isInteractive: true },
    ...options,
  });
}

/** `[step, provenance]` of every step of a result, in order. */
function provenances(result: core.ValidationResult): Array<[string, string | undefined]> {
  return (result.phases ?? []).flatMap(({ steps }) => steps.map(({ name, provenance }) => [name, provenance] as [string, string | undefined]));
}

type Ran = Pick<core.StepResult, 'name' | 'command'> & Partial<core.StepResult>;

function phaseOf(name: string, steps: Ran[]) {
  return {
    name,
    passed: steps.every(({ outcome }) => outcome === 'passed'),
    durationSecs: 1,
    steps: steps.map((step) => ({ durationSecs: 1, provenance: 'executed' as const, passed: step.outcome === 'passed', ...step })),
  };
}

/** What a run that ended with `phases` writes to stderr. */
async function renderFailure(failedStep: string, phases: ReturnType<typeof phaseOf>[]): Promise<string> {
  vi.mocked(core.runValidation).mockResolvedValueOnce({ passed: false, timestamp: '2026-11-01T10:00:00Z', failedStep, phases });
  await run(createLedgerConfig({ developerFeedback: true }));
  return printed('error');
}

const EVERY_STEP_PASSED = { lint: 'passed', unit: 'passed' };

/** Forget what the runs so far printed and called. */
function clearCalls(): void {
  vi.clearAllMocks();
}

describe('runValidateWorkflow', () => {
  const config = createLedgerConfig();
  let repo: LedgerRepo;
  let env: CommanderTestEnv;

  beforeEach(() => {
    clearCalls();
    repo = setupLedgerRepo();
    env = setupCommanderTest();
    for (const name of ['VV_FORCE_EXECUTION', 'VV_SKIP_DEPENDENCY_CHECK', 'VV_CONTEXT']) delete process.env[name];
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
    vi.unstubAllEnvs();
  });

  describe('answering from the ledger', () => {
    it('runs what a smaller suite did not cover, then answers without running', async () => {
      const commit = await run(config, { suite: 'commit' });
      expect(commit.exitCode).toBe(0);
      expect(provenances(commit.result)).toEqual([['lint', 'executed']]);

      const full = await run(config);
      expect(full.exitCode).toBe(0);
      expect(provenances(full.result)).toEqual([['lint', 'cached'], ['unit', 'executed']]);

      clearCalls();
      const hit = await run(config);
      expect(hit.exitCode).toBe(0);
      expect(provenances(hit.result)).toEqual([['lint', 'cached'], ['unit', 'cached']]);
      expect(core.runValidation).not.toHaveBeenCalled();
      expect(printed('log')).toContain('(0 executed, 2 cached)');
    });

    it('runs a step again after a recorded failure, with or without --retry-failed', async () => {
      repo.breakUnit();
      expect((await run(config)).exitCode).toBe(1);
      expect((await run(config)).result.phases?.[0]?.steps[1]?.provenance).toBe('executed');

      repo.repairUnit();
      clearCalls();
      const retried = await run(config, { retryFailed: true });
      expect(retried.exitCode).toBe(0);
      expect(provenances(retried.result)).toEqual([['lint', 'cached'], ['unit', 'executed']]);
      expect(printed('error')).toContain('recorded failure in run');
    });

    it('says so when --retry-failed has nothing to retry', async () => {
      await recordOutcomes(config, EVERY_STEP_PASSED);
      expect((await run(config, { retryFailed: true })).exitCode).toBe(0);
      expect(core.runValidation).not.toHaveBeenCalled();
      expect(printed('log')).toContain('(nothing to retry)');
    });

    it.each([
      ['--force', { force: true }, undefined],
      ['--force --retry-failed', { force: true, retryFailed: true }, undefined],
      ['a forced run above it', {}, '1'],
    ])('runs every step again under %s', async (_name, options, inherited) => {
      await recordOutcomes(config, EVERY_STEP_PASSED);
      vi.stubEnv('VV_FORCE_EXECUTION', inherited);

      const forced = await run(config, options);
      expect(provenances(forced.result)).toEqual([['lint', 'executed'], ['unit', 'executed']]);
      expect(process.env.VV_FORCE_EXECUTION).toBe('1');
      expect(printed('error')).not.toContain('never ran');
      expect(printed('log')).not.toContain('nothing to retry');
    });

    it('records no pass when the tree changes during the run', async () => {
      vi.mocked(core.runValidation).mockImplementationOnce(async (runnerConfig) => {
        const { runValidation: actual } = await vi.importActual<typeof core>('@vibe-validate/core');
        const result = await actual(runnerConfig);
        writeFileSync('new-file.txt', 'written by a step\n');
        return result;
      });
      const { exitCode, result } = await run(config);
      expect(exitCode).toBe(0);
      expect(result.recording).toEqual({ recorded: 'failures-only', reason: 'tree-changed', changedPaths: ['new-file.txt'] });
      expect(printed('log')).toContain('not recorded: the tree changed during the run: new-file.txt');
    });

    it('runs every step outside a repository, and says nothing was recorded', async () => {
      const outside = setupTempDirTest('vv-no-repo');
      try {
        writeFileSync('check.cjs', '');
        const { exitCode, result } = await run(createLedgerConfig({ ci: { dependencyLockCheck: { runOn: 'validate' } } }), { verbose: true });
        expect(exitCode).toBe(0);
        expect(result.recording).toEqual({ recorded: 'none', reason: 'not-a-git-repository' });
        expect(printed('warn')).toContain('Could not get repository root - dependency check skipped');
        expect(utils.runDependencyCheck).not.toHaveBeenCalled();
      } finally {
        outside.cleanup();
      }
    });
  });

  describe('a step that passes after it failed on the same tree', () => {
    const WARNING = 'failed on previous run without code changes';

    beforeEach(() => recordOutcomes(config, { lint: 'passed', unit: 'failed' }));

    it.each([['a plain run', false], ['--retry-failed', true]])('is reported once, after %s', async (_name, retryFailed) => {
      const { exitCode } = await run(config, { retryFailed });
      expect(exitCode).toBe(0);
      expect(printed('warn')).toContain(WARNING);
      expect(printed('warn')).toContain('- unit (failed ');
      expect(printed('warn')).not.toContain('- lint');

      clearCalls();
      await run(config, { retryFailed });
      expect(printed('warn')).not.toContain(WARNING);
    });

    it.each([['--yaml', { yaml: true }], ['--force, which reads no recorded result', { force: true }]])('is not reported with %s', async (_name, options) => {
      flushStdout();
      expect((await run(config, options)).exitCode).toBe(0);
      expect(printed('warn')).not.toContain(WARNING);
    });

    it('is not reported while validation fails', async () => {
      repo.breakUnit();
      expect((await run(config, { retryFailed: true })).exitCode).toBe(1);
      expect(printed('warn')).not.toContain(WARNING);
    });
  });

  describe('when the tree cannot be hashed', () => {
    it.each([['passes', 0], ['fails', 1]])('runs every step, records nothing and says why: a run that %s', async (verdict, expected) => {
      await recordOutcomes(config, EVERY_STEP_PASSED);
      const recorded = readLedgerRecords(repo.dir).length;
      if (verdict === 'fails') repo.breakUnit();
      vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(new Error('index is corrupt'));
      const { exitCode, result } = await run(config);
      expect(exitCode).toBe(expected);
      expect(provenances(result)).toEqual([['lint', 'executed'], ['unit', 'executed']]);
      expect(result.recording).toEqual({ recorded: 'none', reason: 'tree-not-hashed' });
      expect(printed('log')).toContain('(not recorded: the tree could not be hashed: index is corrupt)');
      expect(readLedgerRecords(repo.dir)).toHaveLength(recorded);
    });
  });

  describe('the environment', () => {
    it('reaches the steps, but no config, result or record handed around', async () => {
      const secret = 'only-in-the-environment';
      vi.stubEnv('VV_TEST_ONLY', secret);
      // Git sets this one for a hook; it would point a step's git elsewhere
      vi.stubEnv('GIT_INDEX_VERSION', '4');
      // An operator sets these, to send git to a mirror
      vi.stubEnv('GIT_CONFIG_COUNT', '1');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'vv.test');
      vi.stubEnv('GIT_CONFIG_VALUE_0', '1');
      writeFileSync('check.cjs', `const { env } = process; process.exit(env.VV_TEST_ONLY && env.GIT_CONFIG_COUNT && !env.GIT_INDEX_VERSION ? 0 : 1);`);

      const { exitCode, result } = await run(config);
      expect(exitCode).toBe(0);
      const handedAround = inspect([vi.mocked(core.runValidation).mock.calls, result, readLedgerRecords(repo.dir)], { depth: null, maxArrayLength: null, maxStringLength: null });
      // Compared as a boolean, so a failure prints no environment
      expect(handedAround.includes(secret)).toBe(false);
    });
  });

  describe('dependency lock check', () => {
    const passing = { passed: true, skipped: false, duration: 1 };

    it.each([
      { runOn: 'no config', validate: 0, preCommit: 1 },
      { runOn: undefined, validate: 0, preCommit: 1 },
      { runOn: 'pre-commit', validate: 0, preCommit: 1 },
      { runOn: 'validate', validate: 1, preCommit: 1 },
      { runOn: 'disabled', validate: 0, preCommit: 0 },
    ])('with runOn $runOn, runs $validate time(s) for validate and $preCommit for pre-commit', async ({ runOn, validate, preCommit }) => {
      vi.mocked(utils.runDependencyCheck).mockResolvedValue(passing);
      const checked = createLedgerConfig(
        runOn === 'no config' ? {} : { ci: { dependencyLockCheck: { packageManager: 'npm', ...(runOn && { runOn }) } } },
      );
      await run(checked, { suite: 'commit', force: true });
      expect(utils.runDependencyCheck).toHaveBeenCalledTimes(validate);
      await run(checked, { suite: 'commit', command: 'pre-commit', force: true });
      expect(utils.runDependencyCheck).toHaveBeenCalledTimes(validate + preCommit);
      expect(printed('error')).not.toContain('Dependency lock check');
    });

    it('gives the package manager the environment of a step, not the one that names this repository', async () => {
      vi.mocked(utils.runDependencyCheck).mockResolvedValue(passing);
      vi.stubEnv('GIT_WORK_TREE', repo.dir);
      vi.stubEnv('VV_TEST_ONLY', '1');
      await run(config, { command: 'pre-commit' });
      const passed = vi.mocked(utils.runDependencyCheck).mock.lastCall?.[3] ?? {};
      expect(['GIT_WORK_TREE', 'VV_TEST_ONLY'].filter((name) => name in passed)).toEqual(['VV_TEST_ONLY']);
    });

    it('runs no step when it fails, and says how to fix it', async () => {
      vi.mocked(utils.runDependencyCheck).mockResolvedValue({ ...passing, passed: false, error: 'Lock file out of sync', command: 'npm ci' });
      const { exitCode, result } = await run(config, { command: 'pre-commit' });
      expect(exitCode).toBe(1);
      expect(result.passed).toBe(false);
      expect(core.runValidation).not.toHaveBeenCalled();
      for (const text of ['Dependency lock check failed', 'Lock file out of sync', 'npm ci']) {
        expect(printed('error')).toContain(text);
      }
      expect(printed('log')).toContain('dependency lock check failed; nothing executed');
    });

    it('says when VV_SKIP_DEPENDENCY_CHECK skipped it', async () => {
      vi.mocked(utils.runDependencyCheck).mockResolvedValue({ ...passing, skipped: true, skipReason: 'env-var' });
      expect((await run(config, { command: 'pre-commit' })).exitCode).toBe(0);
      expect(printed('error')).toContain('Dependency lock check skipped (VV_SKIP_DEPENDENCY_CHECK set)');
      expect(printed('log')).toContain('(dependency lock check skipped)');
    });
  });

  describe('output', () => {
    it('keeps stdout to the document with --yaml', async () => {
      flushStdout();
      await run(config, { yaml: true });
      expect(yaml.parse(written(process.stdout).replaceAll('---\n', ''))).toMatchObject({ passed: true, verdict: 'passed', suite: 'default' });
      expect(console.log).not.toHaveBeenCalled();
      expect(printed('error')).toContain('PASSED suite=default');
    });

    it('keeps stdout to the document with --yaml on a full hit', async () => {
      await recordOutcomes(config, EVERY_STEP_PASSED);
      flushStdout();
      await run(config, { yaml: true });
      expect(yaml.parse(written(process.stdout).replaceAll('---\n', ''))).toMatchObject({ passed: true, isCachedResult: true });
      expect(console.log).not.toHaveBeenCalled();
      expect(printed('error')).toContain('CACHED (run');
      expect(printed('error')).toContain('PASSED suite=default');
    });

    it('names the suite in the command that shows a failure, unless it is the default one', async () => {
      const failing = createLedgerConfig({
        validation: {
          suites: { commit: {}, default: { includes: ['commit'] } },
          phases: [{ name: 'Checks', steps: [{ name: 'lint', command: 'node check.cjs', suites: ['commit'] }] }],
        },
      });
      repo.breakUnit();
      await run(failing, { suite: 'commit' });
      expect(printed('error')).toMatch(/View error details:.* state --suite commit/);
      clearCalls();
      await run(failing);
      expect(printed('error')).toContain('View error details:');
      expect(printed('error')).not.toContain('state --suite');
    });
  });

  describe('failed-run footer', () => {
    it('offers the failing step\'s own command', async () => {
      const stderr = await renderFailure('unit', [
        phaseOf('Checks', [
          { name: 'lint', command: 'pnpm lint', outcome: 'passed' },
          { name: 'unit', command: 'pnpm unit', outcome: 'failed' },
        ]),
      ]);
      expect(stderr).toMatch(/To retry:.*pnpm unit/);
    });

    it.each([
      ['a stopped sibling', { outcome: 'stopped', stoppedByFailFast: true } as const, undefined, false],
      ['the failing step', { outcome: 'passed' } as const, undefined, true],
      ['the failing step, to a vibe-validate developer', { outcome: 'passed' } as const, 'dev', true],
    ])('reports the poor extraction of %s: only the failing step counts', async (_name, sibling, context, reported) => {
      vi.stubEnv('VV_CONTEXT', context);
      const stderr = await renderFailure('unit', [
        phaseOf('Checks', [
          { name: 'lint', command: 'pnpm lint', ...sibling, ...(reported ? {} : { extraction: POOR_EXTRACTION }) },
          { name: 'unit', command: 'pnpm unit', outcome: 'failed', ...(reported ? { extraction: POOR_EXTRACTION } : {}) },
        ]),
      ]);
      expect(stderr).toMatch(/To retry:.*pnpm unit/);
      expect(stderr.includes('Poor extraction quality')).toBe(reported);
      expect(stderr.includes('packages/extractors/test/samples')).toBe(context === 'dev');
    });
  });
});

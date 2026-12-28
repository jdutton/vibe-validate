/**
 * `vv state` shows what the ledger answers on the current tree, in a real
 * repository with a real ledger.
 */

import { writeFileSync } from 'node:fs';

import { validateConfig } from '@vibe-validate/config';
import * as git from '@vibe-validate/git';
import * as history from '@vibe-validate/history';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { stateCommand } from '../../src/commands/state.js';
import { checkValidationStatus } from '../../src/utils/check-validation.js';
import { buildRequest } from '../../src/utils/request.js';
import { executeCommandAndGetExitCode, getCommandByName, hasOption, setupCommanderTest, setupTempDirTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { createLedgerConfig, printed, recordOutcomes, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { CONFIG_FILE } from '../helpers/marker-fixture.js';
import { recordFor, RUN_ID } from '../helpers/suite-fixtures.js';

vi.mock('@vibe-validate/git', async () => {
  const actual = await vi.importActual<typeof git>('@vibe-validate/git');
  return { ...actual, getGitTreeHash: vi.fn(actual.getGitTreeHash), readLedgerNote: vi.fn(actual.readLedgerNote) };
});

vi.mock('@vibe-validate/history', async () => {
  const actual = await vi.importActual<typeof history>('@vibe-validate/history');
  return { ...actual, getAllRunCacheForTree: vi.fn(actual.getAllRunCacheForTree) };
});

const EXTRACTION = { summary: '1 error', totalErrors: 1, errors: [{ message: 'expected 1 to be 2', file: 'a.ts', line: 3 }] };

const CACHED_RUN: history.RunCacheNote = {
  treeHash: 'abc123def456',
  command: 'npm test',
  workdir: '',
  timestamp: '2026-11-13T10:22:05Z',
  exitCode: 0,
  durationSecs: 1,
};

const config = createLedgerConfig();

const PLAIN_CONFIG = validateConfig({ validation: { phases: [{ name: 'Checks', steps: [{ name: 'unit', command: 'node check.cjs' }] }] } });

/** Without it, `state` only knows the run cache. */
function writeConfig(written: unknown = config): void {
  writeFileSync(CONFIG_FILE, yaml.stringify(written));
}

async function state(env: CommanderTestEnv, ...args: string[]): Promise<number> {
  return executeCommandAndGetExitCode(env.program, ['state', ...args]);
}

/** The document, which is the first thing printed. */
function shown(): Record<string, unknown> {
  return yaml.parse(String(vi.mocked(console.log).mock.calls[0]?.[0]));
}

describe('state command', () => {
  let repo: LedgerRepo;
  let env: CommanderTestEnv;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = setupLedgerRepo();
    env = setupCommanderTest();
    stateCommand(env.program);
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
  });

  it('is registered with its options', () => {
    expect(getCommandByName(env.program, 'state')?.description()).toBe(
      'Show the recorded validation state of the current tree (or run cache if no config)',
    );
    for (const flags of ['-v, --verbose', '-y, --yaml', '--runs', '--all', '--suite <name>']) {
      expect(hasOption(env.program, 'state', flags)).toBe(true);
    }
  });

  it('says nothing is recorded, and how to validate', async () => {
    writeConfig();
    await state(env, '--verbose');
    expect(shown()).toEqual({
      exists: false,
      treeHash: (await git.getGitTreeHash()).hash,
      suites: { commit: 'uncovered, 1 step never ran', default: 'uncovered, 2 steps never ran' },
    });
    expect(printed('log')).toContain('No validation or run cache found');
  });

  it('shows a pass', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed', unit: 'passed' });
    await state(env, '--verbose');
    expect(shown()).toMatchObject({ passed: true, verdict: 'passed', checkExitCode: 0, exists: true, suite: 'default' });
    expect(printed('log')).toContain('Status: PASSED');
    expect(printed('log')).toContain('Safe to commit');
  });

  it('shows a recorded failure with its errors', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed', unit: 'failed' }, { extraction: EXTRACTION });
    await state(env, '--verbose');
    expect(shown()).toMatchObject({ passed: false, verdict: 'failed', checkExitCode: 1, failedStep: 'unit' });
    expect(printed('log')).toContain('expected 1 to be 2');
    expect(printed('log')).toContain('Status: FAILED');
    expect(printed('log')).toContain('Failed Step: unit');
    expect(printed('log')).toContain('Next Steps');
  });

  it('claims neither a pass nor a failure for a suite that is partly covered', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed' });
    await state(env, '--verbose');
    expect(shown()).toMatchObject({ passed: false, verdict: 'not-verified', checkExitCode: 2 });
    expect(printed('log')).toContain('Status: NOT VERIFIED');
    expect(printed('log')).toMatch(/To verify: .* validate$/m);
  });

  it('reports on the suite asked for', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed' });
    await state(env, '--suite', 'commit');
    expect(shown()).toMatchObject({ passed: true, suite: 'commit' });
  });

  describe('coverage per declared suite', () => {
    /** `commit` and `docs` hold one step each, `default` includes only `commit`. */
    const three = createLedgerConfig({
      validation: {
        suites: { commit: {}, docs: { optIn: true }, default: { includes: ['commit'] } },
        phases: [
          {
            name: 'Checks',
            steps: [
              { name: 'lint', command: 'node -e 0', suites: ['commit'] },
              { name: 'links', command: 'node -e 1', suites: ['docs'] },
              { name: 'unit', command: 'node check.cjs' },
            ],
          },
        ],
      },
    });
    const WORD_BY_CHECK_CODE = ['covered', 'failed', 'uncovered'];
    const RAN = `in run ${RUN_ID}`;

    it.each<[string, Record<string, string>, Record<string, unknown>]>([
      ['nothing recorded', {}, { commit: 'uncovered, 1 step never ran', docs: 'uncovered, 1 step never ran', default: 'uncovered, 2 steps never ran' }],
      ['the commit suite passed', { lint: 'passed' }, { commit: expect.stringContaining(`covered (run ${RUN_ID}, `), default: 'uncovered, 1 step never ran' }],
      ['a step outside the commit suite failed', { lint: 'passed', unit: 'failed' }, { commit: expect.stringMatching(/^covered/), default: `failed, 1 step failed ${RAN}` }],
      ['the included suite failed', { lint: 'failed', unit: 'passed' }, { commit: `failed, 1 step failed ${RAN}`, default: `failed, 1 step failed ${RAN}` }],
      ['a step was stopped', { lint: 'stopped', links: 'passed' }, { commit: `failed, 1 step stopped ${RAN}`, docs: expect.stringMatching(/^covered/) }],
      ['an outcome this version does not know', { lint: 'vacuous' }, { commit: expect.stringMatching(/^uncovered/) }],
      ['every suite passed', { lint: 'passed', links: 'passed', unit: 'passed' }, { commit: expect.stringMatching(/^covered/), docs: expect.stringMatching(/^covered/), default: expect.stringMatching(/^covered/) }],
    ])('%s: each line agrees with --check of that suite', async (_name, outcomes, expected) => {
      writeConfig(three);
      if (Object.keys(outcomes).length > 0) {
        const hash = await git.getGitTreeHash();
        // One record for every step, whatever suite would have run it
        const steps = ['docs', 'default'].map((suite) => recordFor(buildRequest(three, process.cwd(), suite, hash), outcomes).steps);
        const known = steps.flat().filter(({ fingerprint }) => !fingerprint.startsWith('unknown'));
        const record = { ...recordFor(buildRequest(three, process.cwd(), 'default', hash), {}), steps: known };
        await history.writeLedgerRecord(hash.hash, () => record);
      }
      expect(await state(env)).toBe(0);
      const { suites } = shown() as { suites: Record<string, string> };
      expect(suites).toMatchObject(expected);
      expect(Object.keys(suites)).toEqual(['commit', 'docs', 'default']);

      for (const [suite, line] of Object.entries(suites)) {
        const code = await checkValidationStatus(three, { configDir: process.cwd(), suite });
        expect(line.split(/[ ,]/)[0], suite).toBe(WORD_BY_CHECK_CODE[code]);
        vi.mocked(console.log).mockClear();
        await state(env, '--suite', suite);
        expect(shown().checkExitCode ?? 2, suite).toBe(code);
      }
    });

    it('hashes the tree and reads the ledger once', async () => {
      writeConfig();
      await recordOutcomes(config, { lint: 'passed' });
      vi.mocked(git.getGitTreeHash).mockClear();
      await state(env);
      expect(git.getGitTreeHash).toHaveBeenCalledTimes(1);
      expect(git.readLedgerNote).toHaveBeenCalledTimes(1);
    });

    it('keeps each line whole, however long', async () => {
      writeConfig();
      await recordOutcomes(config, { lint: 'stopped', unit: 'failed' });
      await state(env);
      expect(printed('log')).toContain(`  default: failed, 1 step stopped ${RAN}, 1 step failed ${RAN}\n`);
    });

    it('calls a commit safe only when the suite pre-commit runs is covered', async () => {
      writeConfig();
      await recordOutcomes(config, { lint: 'passed' });
      await state(env, '--suite', 'commit', '--verbose');
      expect(printed('log')).toContain('Suite commit passed. Safe to commit.');
      expect(printed('log')).toMatch(/^ {2}default: uncovered, 1 step never ran$/m);
      expect(printed('log')).not.toContain('Validation passed!');
    });

    it('does not call a commit safe because another suite passed', async () => {
      const separate = { ...three, hooks: { preCommit: { ...three.hooks?.preCommit, suite: 'docs' } } };
      writeConfig(separate);
      await recordOutcomes(three, { lint: 'passed', unit: 'passed' });
      await state(env, '--verbose');
      expect(shown()).toMatchObject({ passed: true, suite: 'default' });
      expect(printed('log')).not.toContain('Safe to commit');
      expect(printed('log')).toMatch(/Suite default passed\. A commit also needs suite docs: .* validate --suite docs$/m);
    });

    it.each([['nothing recorded', {}], ['a recorded failure', { lint: 'failed' }], ['no answer', { unit: 'passed' }]])(
      'advises validating the suite shown, with %s',
      async (_name, outcomes: Record<string, string>) => {
        writeConfig();
        if (Object.keys(outcomes).length > 0) await recordOutcomes(config, outcomes);
        await state(env, '--suite', 'commit', '--verbose');
        const advised = printed('log').split('\n').filter((line) => / validate\b/.test(line));
        expect(advised.length).toBeGreaterThan(0);
        for (const line of advised) expect(line).toContain('--suite commit');
      },
    );

    it('is shown with --all, and not with --runs', async () => {
      writeConfig();
      await state(env, '--all');
      expect(shown()).toMatchObject({ suites: { commit: 'uncovered, 1 step never ran' } });
      vi.mocked(console.log).mockClear();
      await state(env, '--runs');
      expect(shown()).not.toHaveProperty('suites');
    });
  });

  it('shows no suites when the config declares none', async () => {
    writeConfig(PLAIN_CONFIG);
    await state(env);
    expect(shown()).toEqual({ exists: false, treeHash: (await git.getGitTreeHash()).hash });
    await recordOutcomes(PLAIN_CONFIG, { unit: 'passed' });
    vi.mocked(console.log).mockClear();
    await state(env, '--verbose');
    expect(shown()).toMatchObject({ passed: true, suite: 'default' });
    expect(shown()).not.toHaveProperty('suites');
    expect(printed('log')).toContain('Validation passed! Safe to commit.');
  });

  it('with --yaml writes only the document to stdout, verbose or not', async () => {
    writeConfig();
    await state(env, '--yaml', '--verbose');
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(printed('error')).toContain('No validation or run cache found');
  });

  it('reports without a verdict when the config cannot be used, and says why on stderr', async () => {
    writeConfig({ validation: { suites: { commit: {} }, phases: [] } });
    expect(await state(env)).toBe(0);
    expect(shown()).toEqual({ exists: false, treeHash: (await git.getGitTreeHash()).hash });
    expect(printed('error')).toContain('Configuration is invalid');
  });

  it('lets a later run answer for an earlier one', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed', unit: 'failed' });
    await recordOutcomes(config, { unit: 'passed' }, { runId: `${RUN_ID}-later` });
    await state(env);
    expect(shown()).toMatchObject({ passed: true });
    expect(printed('log')).not.toContain('failedStep');
  });

  it('shows the run cache when there is no config', async () => {
    vi.mocked(history.getAllRunCacheForTree).mockResolvedValueOnce([CACHED_RUN]);
    await state(env, '--yaml');
    expect(shown()).toMatchObject({ runCache: [{ command: 'npm test' }] });
  });

  it.each([
    ['--runs', false],
    ['--all', true],
  ])('shows the run cache with %s, and the validation too: %s', async (flag, showsValidation) => {
    vi.mocked(history.getAllRunCacheForTree).mockResolvedValueOnce([CACHED_RUN]);
    writeConfig();
    await recordOutcomes(config, { lint: 'passed', unit: 'passed' });
    await state(env, flag, '--verbose');
    expect(printed('log')).toContain('npm test');
    expect(printed('log').includes('passed: true')).toBe(showsValidation);
  });

  it('reports no data outside a repository, where --check has no answer either', async () => {
    const outside = setupTempDirTest('vv-no-repo');
    try {
      writeConfig();
      expect(await state(env)).toBe(0);
      expect(shown()).toEqual({ exists: false, treeHash: 'unknown' });
      expect(await checkValidationStatus(config, { configDir: process.cwd(), suite: 'commit' })).toBe(2);
    } finally {
      outside.cleanup();
    }
  });

  it('looks nothing up when there is no tree to hash', async () => {
    vi.mocked(git.getGitTreeHash).mockResolvedValueOnce({ hash: 'unknown' as git.TreeHash });
    await state(env);
    expect(shown()).toEqual({ exists: false, treeHash: 'unknown' });
    expect(history.getAllRunCacheForTree).not.toHaveBeenCalled();
  });

  it('exits 0 and says so when git reports no repository', async () => {
    vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(new Error('not a git repository'));
    expect(await state(env, '--verbose')).toBe(0);
    expect(shown()).toEqual({ exists: false, error: 'Not in git repository' });
    expect(printed('log')).toContain('Not in a git repository');
  });

  it('exits 1 on another git error', async () => {
    vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(new Error('some git error'));
    expect(await state(env)).toBe(1);
    expect(printed('error')).toContain('Failed to read validation state');
  });
});

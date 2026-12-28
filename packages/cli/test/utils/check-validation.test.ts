/**
 * `validate --check` reads the ledger and runs nothing.
 */

import * as git from '@vibe-validate/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { checkValidationStatus } from '../../src/utils/check-validation.js';
import { setupCommanderTest, setupTempDirTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { createLedgerConfig, flushStdout, printed, recordOutcomes, setupLedgerRepo, written, type LedgerRepo } from '../helpers/ledger-repo.js';
import { RUN_ID } from '../helpers/suite-fixtures.js';

vi.mock('@vibe-validate/git', async () => {
  const actual = await vi.importActual<typeof git>('@vibe-validate/git');
  return {
    ...actual,
    getGitTreeHash: vi.fn(actual.getGitTreeHash),
    readLedgerNote: vi.fn(actual.readLedgerNote),
  };
});

const config = createLedgerConfig();

function check(suite = 'default', yamlOutput = false): ReturnType<typeof checkValidationStatus> {
  return checkValidationStatus(async () => ({ config, configDir: process.cwd(), suite }), { yaml: yamlOutput });
}

describe('checkValidationStatus', () => {
  let repo: LedgerRepo;
  let env: CommanderTestEnv;

  beforeEach(() => {
    repo = setupLedgerRepo();
    env = setupCommanderTest();
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
  });

  it('exits 2 when nothing is recorded, and says how to run it', async () => {
    expect(await check('commit')).toBe(2);
    expect(printed('log')).toContain('never ran: lint');
    expect(printed('log')).toContain('NOT VERIFIED suite=commit');
    expect(printed('log')).toMatch(/Run validation:.* validate --suite commit/);
  });

  it('exits 0 when every step is covered', async () => {
    await recordOutcomes(config, { lint: 'passed', unit: 'passed' });
    expect(await check()).toBe(0);
    expect(printed('log')).toContain(`lint - CACHED (run ${RUN_ID}`);
    expect(printed('log')).toContain('PASSED suite=default');
    expect(printed('log')).not.toContain('Run validation:');
  });

  it('answers each suite by its own steps', async () => {
    await recordOutcomes(config, { lint: 'passed' });
    expect(await check('commit')).toBe(0);
    expect(await check()).toBe(2);
  });

  it.each(['failed', 'killed', 'timed-out'])('exits 1 on a step recorded as %s, and says nothing executed', async (outcome) => {
    await recordOutcomes(config, { lint: 'passed', unit: outcome });
    expect(await check()).toBe(1);
    expect(printed('log')).toContain(`in run ${RUN_ID}, nothing executed: unit`);
    expect(printed('log')).toContain('FAILED suite=default');
  });

  it('writes only the document with --yaml', async () => {
    await recordOutcomes(config, { lint: 'passed', unit: 'passed' });
    flushStdout();
    expect(await check('default', true)).toBe(0);
    expect(yaml.parse(written(process.stdout).replaceAll('---\n', ''))).toMatchObject({ passed: true, checkExitCode: 0, exists: true });
    expect(console.log).not.toHaveBeenCalled();
  });

  it.each<{ answer: string; prepare: () => Promise<(() => void) | void>; expected: Record<string, unknown> }>([
    { answer: 'nothing recorded', prepare: async () => {}, expected: { verdict: 'not-verified', checkExitCode: 2, exists: false } },
    {
      answer: 'a recorded failure',
      prepare: () => recordOutcomes(config, { lint: 'passed', unit: 'failed' }),
      expected: { verdict: 'failed', checkExitCode: 1, failedStep: 'unit' },
    },
    { answer: 'no repository', prepare: async () => setupTempDirTest('vv-no-repo').cleanup, expected: { verdict: 'not-verified', checkExitCode: 2 } },
    {
      answer: 'a tree it cannot hash',
      prepare: async () => {
        vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(new Error('index is corrupt'));
      },
      expected: { verdict: 'not-verified', checkExitCode: 2, notVerified: { reason: 'uncovered', detail: 'the tree could not be hashed: index is corrupt' } },
    },
  ])('writes only the document with --yaml for $answer', async ({ prepare, expected }) => {
    const cleanup = await prepare();
    try {
      flushStdout();
      expect(await check('default', true)).toBe(expected.checkExitCode);
      expect(yaml.parse(written(process.stdout).replaceAll('---\n', ''))).toMatchObject({ passed: false, ...expected });
      expect(console.log).not.toHaveBeenCalled();
    } finally {
      cleanup?.();
    }
  });

  it.each([['default', /View error details:.* state$/m], ['commit', /View error details:.* state --suite commit$/m]])(
    'names the failed step of suite %s and where its errors are',
    async (suite, hint) => {
      await recordOutcomes(config, { lint: 'failed', unit: 'passed' });
      expect(await check(suite)).toBe(1);
      expect(printed('log')).toContain('Failed step: lint');
      expect(printed('log')).toMatch(hint);
    },
  );

  it('exits 2 outside a repository', async () => {
    const outside = setupTempDirTest('vv-no-repo');
    try {
      expect(await check()).toBe(2);
      expect(printed('log')).toContain('(not a git repository)');
    } finally {
      outside.cleanup();
    }
  });

  it('exits 2 when the tree cannot be hashed', async () => {
    vi.mocked(git.getGitTreeHash).mockRejectedValueOnce(new Error('index is corrupt'));
    expect(await check()).toBe(2);
    expect(printed('log')).toContain('NOT VERIFIED suite=default');
    expect(printed('log')).toContain('(the tree could not be hashed: index is corrupt)');
    expect(printed('log')).not.toContain('Failed step');
  });

  it('counts an unreadable ledger as no answer', async () => {
    await recordOutcomes(config, { lint: 'passed', unit: 'passed' });
    vi.mocked(git.readLedgerNote).mockImplementationOnce(() => {
      throw new Error('git is broken');
    });
    expect(await check()).toBe(2);
    expect(printed('error')).toContain('Could not read the validation ledger: git is broken');
  });
});

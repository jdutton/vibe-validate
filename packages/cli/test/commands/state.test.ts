/**
 * `vv state` shows what the ledger answers on the current tree, in a real
 * repository with a real ledger.
 */

import { writeFileSync } from 'node:fs';

import * as git from '@vibe-validate/git';
import * as history from '@vibe-validate/history';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { stateCommand } from '../../src/commands/state.js';
import { executeCommandAndGetExitCode, getCommandByName, hasOption, setupCommanderTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { createLedgerConfig, printed, recordOutcomes, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { CONFIG_FILE } from '../helpers/marker-fixture.js';
import { RUN_ID } from '../helpers/suite-fixtures.js';

vi.mock('@vibe-validate/git', async () => {
  const actual = await vi.importActual<typeof git>('@vibe-validate/git');
  return { ...actual, getGitTreeHash: vi.fn(actual.getGitTreeHash) };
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

/** Without it, `state` only knows the run cache. */
function writeConfig(): void {
  writeFileSync(CONFIG_FILE, yaml.stringify(config));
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
    expect(shown()).toEqual({ exists: false, treeHash: (await git.getGitTreeHash()).hash });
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
    expect(printed('log')).toContain('validate --suite default');
  });

  it('reports on the suite asked for', async () => {
    writeConfig();
    await recordOutcomes(config, { lint: 'passed' });
    await state(env, '--suite', 'commit');
    expect(shown()).toMatchObject({ passed: true, suite: 'commit' });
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

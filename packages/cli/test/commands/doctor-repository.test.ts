/**
 * The doctor command in a real repository, with every check as it is; only the
 * version on npm is not fetched.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { LEDGER_REF } from '@vibe-validate/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

import { doctorCommand, runDoctor } from '../../src/commands/doctor.js';
import { executeCommandAndGetExitCode, setupCommanderTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { createLedgerConfig, loseObject, printed, recordOutcomes, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { gitIn, writeFiles } from '../helpers/marker-fixture.js';

vi.mock('@vibe-validate/utils', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getLatestVersion: async () => '0.0.1',
}));

const config = createLedgerConfig({
  hooks: { preCommit: { suite: 'commit', enabled: false, secretScanning: { enabled: false } } },
  ci: { suite: 'commit', dependencyLockCheck: { runOn: 'disabled' } },
});

describe('doctor in a real repository', () => {
  let env: CommanderTestEnv;
  let repo: LedgerRepo;

  beforeEach(async () => {
    repo = setupLedgerRepo();
    // Its own remote, so that every check has what it looks for
    gitIn(repo.dir, 'branch', '-M', 'main');
    gitIn(repo.dir, 'remote', 'add', 'origin', repo.dir);
    writeFileSync(join(repo.dir, 'vibe-validate.config.yaml'), stringify(config));
    await recordOutcomes(config, { lint: 'passed' });
    env = setupCommanderTest();
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
  });

  const doctor = async (...args: string[]): Promise<number> => {
    doctorCommand(env.program);
    return executeCommandAndGetExitCode(env.program, ['doctor', ...args]);
  };

  it('should exit 0, and neither show nor count a skipped check as passed', async () => {
    expect(await doctor('--verbose')).toBe(0);

    const output = printed('log');
    expect(output).toMatch(/⏭️ {2}CLI build status\n {3}Skipped \(not in vibe-validate source tree\)/);
    const { total, passed, skipped } = /Results: (?<passed>\d+)\/(?<total>\d+) checks passed, (?<skipped>\d+) skipped/.exec(output)?.groups ?? {};
    expect(Number(passed) + Number(skipped)).toBe(Number(total));
    expect(output.match(/^⏭️/gm)).toHaveLength(Number(skipped));
    expect(output).not.toContain('All checks passed');
  });

  it('should exit 1 with --yaml too, after the document, and 0 when no check failed', async () => {
    const document = vi.spyOn(process.stdout, 'write').mockImplementation((_chunk, ...rest) => {
      const written = rest.at(-1);
      if (typeof written === 'function') (written as () => void)();
      return true;
    });
    const passed = await doctor('--yaml');
    loseObject(repo.dir, LEDGER_REF);
    const failed = await executeCommandAndGetExitCode(env.program, ['doctor', '--yaml']);
    const text = document.mock.calls.map(([chunk]) => String(chunk)).join('');
    document.mockRestore();

    expect([passed, failed]).toEqual([0, 1]);
    expect(text).toContain('allPassed: true');
    expect(text).toContain('allPassed: false');
  });

  it('should exit 1 when git cannot read the ledger', async () => {
    loseObject(repo.dir, LEDGER_REF);

    expect(await doctor()).toBe(1);

    expect(printed('log')).toContain(`❌ Validation history\n   ${LEDGER_REF} cannot be read`);
    expect(printed('log')).toContain('history prune --all');
  });

  it('should suggest a hook that runs without a global install', async () => {
    writeFileSync(join(repo.dir, 'vibe-validate.config.yaml'), stringify({ ...config, hooks: { preCommit: { suite: 'commit' } } }));
    const { suggestions } = await runDoctor();
    expect(suggestions.join('\n')).toContain('echo "npx vibe-validate pre-commit" > .husky/pre-commit');
  });

  it('should ask for the lock check only where it has something to check', async () => {
    const lockCheck = async (ci: object, files: Record<string, string> = {}) => {
      writeFiles(repo.dir, { ...files, 'vibe-validate.config.yaml': stringify({ ...config, ci: { suite: 'commit', ...ci } }) });
      const { checks } = await runDoctor({ verbose: true });
      return checks.find(({ name }) => name === 'Dependency lock check configuration');
    };

    expect(await lockCheck({})).toEqual({
      name: 'Dependency lock check configuration', passed: false, skipped: true,
      message: 'Skipped (no package.json at the top level of the repository)',
    });
    expect(await lockCheck({ dependencyLockCheck: { command: 'uv lock --check' } })).toMatchObject({ passed: false, suggestion: expect.stringContaining('runOn') });
    expect(await lockCheck({}, { 'package.json': '{"dependencies":{"ms":"2.1.3"}}' })).toMatchObject({ passed: false, suggestion: expect.stringContaining('runOn') });
  });

  it('should skip a check that throws, and run the others', async () => {
    writeFiles(repo.dir, { '.github/workflows/own.yml': 'jobs: {}\n', 'package.json': '{' });

    const { checks, allPassed, passedChecks, totalChecks } = await runDoctor({ verbose: true });

    expect(checks.find(({ name }) => name === 'CI suite')).toEqual({
      name: 'CI suite', passed: false, skipped: true, message: expect.stringMatching(/^Skipped \(.*JSON/),
    });
    expect(allPassed).toBe(true);
    expect(passedChecks).toBe(totalChecks - checks.filter(({ skipped }) => skipped).length);
  });
});

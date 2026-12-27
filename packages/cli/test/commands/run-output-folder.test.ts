/**
 * `vv run` when its output folder cannot be used: the command's exit code and
 * result still come back, without output files. Real commands, outside a git
 * repository unless the test is about a cached result.
 */

import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { RunResult } from '@vibe-validate/core';
import { configTestUser, initTestRepo } from '@vibe-validate/git';
import { ensurePrivateTempDir, mkdirSyncReal, privateTempRootPath } from '@vibe-validate/utils';
import { plantDirectoryLink, useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCommand } from '../../src/commands/run.js';
import { executeCommandAndGetExitCode, setupCommanderTest, setupTempDirTest, type CommanderTestEnv, type TempDirTestEnv } from '../helpers/commander-test-setup.js';
import { parseRunYamlOutput } from '../helpers/run-command-helpers.js';

const FAILING_COMMAND = `node -e "console.log('out'); console.error('Error: broken'); process.exit(3)"`;

let env: CommanderTestEnv;
let temp: TempDirTestEnv;

/** Run the failing command and return its parsed result; its own exit code must come through */
async function runFailingCommand(): Promise<RunResult> {
  runCommand(env.program);
  await executeCommandAndGetExitCode(env.program, ['run', FAILING_COMMAND]);
  // The first exit is the command's. The mocked exit throws, which `run` catches and exits again.
  expect(vi.mocked(process.exit).mock.calls[0]).toEqual([3]);
  return parseRunYamlOutput(vi.mocked(process.stdout.write).mock.calls.map(call => String(call[0])).join(''));
}

function stderrText(): string {
  return vi.mocked(process.stderr.write).mock.calls.map(call => String(call[0])).join('');
}

function expectOneWarningNaming(path: string): void {
  const messages = vi.mocked(console.warn).mock.calls.map(call => String(call[0]));
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(path);
  expect(messages[0]).toContain('to a directory only you can write');
}

beforeEach(() => {
  temp = setupTempDirTest('vv-run-output');
  useTempDirectory(vi, temp.testDir);
  // Stubbed first, so vi.unstubAllEnvs() restores them
  for (const name of ['VV_TEMP_DIR', 'VV_PARENT_CONTEXT']) {
    vi.stubEnv(name, '');
    delete process.env[name];
  }
  env = setupCommanderTest();
});

afterEach(() => {
  env.cleanup();
  vi.unstubAllEnvs();
  temp.cleanup();
});

describe('vv run output folder', { timeout: 10_000 }, () => {
  it('should write its files in the private temp folder', async () => {
    const result = await runFailingCommand();

    const { stdout, stderr, combined } = result.outputFiles ?? {};
    for (const file of [stdout, stderr, combined]) {
      expect(dirname(dirname(String(file)))).toBe(join(privateTempRootPath(), 'runs'));
      expect(lstatSync(String(file)).isFile()).toBe(true);
    }
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(['the root', 'runs'])('should keep the exit code and warn once when %s is a planted link', async level => {
    const path = level === 'runs' ? join(ensurePrivateTempDir(), 'runs') : privateTempRootPath();
    const target = plantDirectoryLink(path, join(temp.testDir, 'link-target'));

    const result = await runFailingCommand();

    expect(result.exitCode).toBe(3);
    expect(result.outputFiles).toBeUndefined();
    expect(readdirSync(target)).toEqual([]);
    expectOneWarningNaming(path);
  });

  it('should keep the exit code and warn once when the temp directory does not exist', async () => {
    useTempDirectory(vi, join(temp.testDir, 'no-such-temp'));

    const result = await runFailingCommand();

    expect(result.outputFiles).toBeUndefined();
    expectOneWarningNaming(privateTempRootPath());
  });

  it('should still show requested output when it could not be saved', async () => {
    plantDirectoryLink(privateTempRootPath(), join(temp.testDir, 'link-target'));

    runCommand(env.program);
    await executeCommandAndGetExitCode(env.program, ['run', '--verbose', FAILING_COMMAND]);

    expect(stderrText()).toContain(' out\n');
    expect(stderrText()).toContain(' Error: broken\n');
    expect(stderrText()).not.toContain('--force');
  });

  it('should say so when a cached result has no saved output to show', async () => {
    plantDirectoryLink(privateTempRootPath(), join(temp.testDir, 'link-target'));
    // Beside the temp files, not around them: they would change the tree hash
    const repo = join(temp.testDir, 'repo');
    mkdirSyncReal(repo);
    process.chdir(repo);
    initTestRepo(repo);
    configTestUser(repo);
    const args = ['run', '--verbose', `node -e "console.log('out')"`];
    runCommand(env.program);

    await executeCommandAndGetExitCode(env.program, args);
    expect(stderrText()).toContain(' out\n');

    vi.mocked(process.stderr.write).mockClear();
    await executeCommandAndGetExitCode(env.program, args);
    // Nothing else: a rerun would have printed the output again
    expect(stderrText()).toBe('No saved output to show for this cached result. Use --force to run the command again.\n');
  });
});

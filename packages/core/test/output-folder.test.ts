/**
 * Tests for where validation output files go, and for what happens when that
 * folder cannot be used: the run warns once and its verdict does not change.
 */

import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ensurePrivateTempDir, mkdirSyncReal, normalizedTmpdir, privateTempRootPath, toForwardSlash } from '@vibe-validate/utils';
import { plantDirectoryLink, useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureDir, getTempDir } from '../src/fs-utils.js';
import type { ValidationResult } from '../src/result-schema.js';
import { runValidation, type ValidationConfig } from '../src/runner.js';

import { findStepResult, SPAWN_TEST_TIMEOUT } from './helpers/runner-helpers.js';

const isWindows = process.platform === 'win32';
const TEMP_ADVICE = 'to a directory only you can write';

let tempRoot: string;
let warn: ReturnType<typeof vi.spyOn>;

/** Unset an environment variable until vi.unstubAllEnvs() */
function unsetEnv(name: string): void {
  vi.stubEnv(name, '');
  delete process.env[name];
}

function nodeStep(name: string, script: string): { name: string; command: string } {
  return { name, command: `node -e ${JSON.stringify(script)}` };
}

/** Two phases, so steps, phases and the run log would each report an unusable folder */
function runWithOutput(outcome: 'passes' | 'fails', overrides: Partial<ValidationConfig> = {}): Promise<ValidationResult> {
  const last = outcome === 'fails' ? "console.error('Error: broken'); process.exit(1)" : "console.log('ok')";
  return runValidation({
    phases: [
      { name: 'First', parallel: false, steps: [nodeStep('Prepare', "console.log('ready')")] },
      { name: 'Second', parallel: true, steps: [nodeStep('Check', last)] },
    ],
    failFast: false,
    needs: new Map(),
    treeHash: 'abc123def456',
    debug: true,
    ...overrides,
  });
}

function warnings(): string[] {
  return warn.mock.calls.map(call => String(call[0]));
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-output-'));
  useTempDirectory(vi, tempRoot);
  unsetEnv('VV_TEMP_DIR');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('getTempDir', () => {
  it('should be a dated folder in the private temp folder', () => {
    const dir = getTempDir('runs');

    expect(dirname(dir)).toBe(join(privateTempRootPath(), 'runs'));
  });

  it('should take an empty VV_TEMP_DIR for one that is not set', () => {
    vi.stubEnv('VV_TEMP_DIR', '');
    expect(dirname(getTempDir('runs'))).toBe(join(privateTempRootPath(), 'runs'));
  });

  it('should use VV_TEMP_DIR as given when set', async () => {
    // A link: the user's own choice is not checked
    const target = plantDirectoryLink(join(tempRoot, 'chosen'), join(tempRoot, 'link-target'));
    vi.stubEnv('VV_TEMP_DIR', join(tempRoot, 'chosen'));

    const dir = getTempDir('runs');
    await ensureDir(dir);

    expect(dirname(dir)).toBe(join(tempRoot, 'chosen', 'vibe-validate', 'runs'));
    expect(readdirSync(target)).toEqual(['vibe-validate']);
  });
});

describe('ensureDir', () => {
  it.skipIf(isWindows)('should create every level of the private temp folder with mode 0700', async () => {
    const dir = join(getTempDir('steps'), 'run-1', 'lint');
    await ensureDir(dir);

    for (let level = dir; level !== tempRoot; level = dirname(level)) {
      expect(lstatSync(level).mode & 0o777).toBe(0o700);
    }
  });

  it('should refuse a link planted at runs and create nothing through it', async () => {
    const target = plantDirectoryLink(join(ensurePrivateTempDir(), 'runs'), join(tempRoot, 'link-target'));

    await expect(ensureDir(getTempDir('runs'))).rejects.toThrow('is a symlink');
    expect(readdirSync(target)).toEqual([]);
  });
});

describe('runValidation output files', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it('should write the run log and step files inside the private temp folder', async () => {
    const result = await runWithOutput('fails');

    expect(readFileSync(String(result.outputFiles?.combined), 'utf8')).toContain('Check - FAILED');
    const stepFile = String(findStepResult(result, 'Check').outputFiles?.combined);
    // One folder per run, which cleanup deletes as a whole
    expect(dirname(String(result.outputFiles?.combined))).toBe(dirname(dirname(stepFile)));
    expect(stepFile).toContain(join(privateTempRootPath(), 'steps'));
    expect(readdirSync(tempRoot)).toEqual([`${privateTempRootPath().slice(tempRoot.length + 1)}`]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('should write no run log without debug, and nothing at all when every step passes', async () => {
    const failed = await runWithOutput('fails', { debug: false });
    const runFolder = dirname(dirname(String(findStepResult(failed, 'Check').outputFiles?.combined)));
    expect(readdirSync(runFolder)).toEqual(['Check']);
    expect(readdirSync(privateTempRootPath())).toEqual(['steps']);

    rmSync(privateTempRootPath(), { recursive: true });
    expect((await runWithOutput('passes', { debug: false })).passed).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it('should write the run log below VV_TEMP_DIR when it is set', async () => {
    vi.stubEnv('VV_TEMP_DIR', join(tempRoot, 'chosen'));
    const result = await runWithOutput('passes');
    expect(result.outputFiles?.combined).toContain(join(tempRoot, 'chosen', 'vibe-validate', 'steps'));
    expect(existsSync(String(result.outputFiles?.combined))).toBe(true);
    expect(existsSync(privateTempRootPath())).toBe(false);
  });

  it.each(['passes', 'fails'] as const)('should keep the verdict and warn once when the folder is a planted link (run %s)', async outcome => {
    const target = plantDirectoryLink(privateTempRootPath(), join(tempRoot, 'link-target'));

    const result = await runWithOutput(outcome);

    expect(result.passed).toBe(outcome === 'passes');
    expect(result.failedStep).toBe(outcome === 'passes' ? undefined : 'Check');
    expect(findStepResult(result, 'Check').exitCode).toBe(outcome === 'passes' ? 0 : 1);
    expect(findStepResult(result, 'Check').outputFiles).toBeUndefined();
    expect(result.outputFiles).toBeUndefined();
    expect(readdirSync(target)).toEqual([]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(privateTempRootPath());
    expect(warnings()[0]).toContain(TEMP_ADVICE);
  });

  it('should keep the verdict and warn once when the temp directory does not exist', async () => {
    useTempDirectory(vi, join(tempRoot, 'no-such-temp'));

    const result = await runWithOutput('passes');

    expect(result.passed).toBe(true);
    expect(existsSync(join(tempRoot, 'no-such-temp'))).toBe(false);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(TEMP_ADVICE);
  });

  it('should keep the verdict when the log folder disappears mid-run', async () => {
    const logDir = join(tempRoot, 'logs');
    mkdirSyncReal(logDir);
    const removeLogs = nodeStep('Remove', `require('fs').rmSync('${toForwardSlash(logDir)}', { recursive: true })`);

    const result = await runWithOutput('passes', {
      phases: [{ name: 'Only', parallel: false, steps: [removeLogs] }],
      logPath: join(logDir, 'run.log'),
    });

    expect(result.passed).toBe(true);
    expect(warnings()).toHaveLength(1);
  });
});

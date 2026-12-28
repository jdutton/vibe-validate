/**
 * What `vv run` stores and how it exits, with real commands in a real repository
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { listNotesRefs } from '@vibe-validate/git';
import { mkdirSyncReal } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCommand } from '../../src/commands/run.js';
import type { RunResult } from '../../src/schemas/run-result-schema.js';
import { executeCommandAndGetExitCode, setupCommanderTest } from '../helpers/commander-test-setup.js';
import { setupLedgerRepo, written, type LedgerRepo } from '../helpers/ledger-repo.js';
import { parseRunYamlOutput } from '../helpers/run-command-helpers.js';

const VALIDATE_DOCUMENT = String.raw`---\npassed: true\nverdict: passed\ntimestamp: 2026-12-01T00:00:00.000Z\nphases: []\n---\n`;

let repo: LedgerRepo;

beforeEach(() => {
  repo = setupLedgerRepo();
  for (const name of ['VV_PARENT_CONTEXT', 'VV_FORCE_EXECUTION']) {
    vi.stubEnv(name, '');
    delete process.env[name];
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  repo.cleanup();
});

/** The exit code `vv run` asked for first: the mocked exit throws, which the command catches and exits again */
async function vvRun(...args: string[]): Promise<{ exitCode: unknown; result?: RunResult; errors: string }> {
  const env = setupCommanderTest();
  runCommand(env.program);
  await executeCommandAndGetExitCode(env.program, ['run', ...args]);
  const stdout = written(process.stdout);
  const outcome = {
    exitCode: vi.mocked(process.exit).mock.calls[0]?.[0],
    ...(stdout ? { result: parseRunYamlOutput(stdout) } : {}),
    errors: vi.mocked(console.error).mock.calls.map((call) => call.map(String).join(' ')).join('\n'),
  };
  env.cleanup();
  return outcome;
}

function storedPasses(): string[] {
  return listNotesRefs('refs/notes/vibe-validate/run');
}

/** Write a script into the repository; returns the command that runs it */
function script(source: string): string {
  writeFileSync(join(repo.dir, 'script.cjs'), source);
  return 'node script.cjs';
}

describe('the pass vv run stores', () => {
  it('is replayed when the command left the tree alone', async () => {
    expect((await vvRun('node check.cjs')).exitCode).toBe(0);
    expect(storedPasses()).toHaveLength(1);
    expect((await vvRun('node check.cjs')).result?.isCachedResult).toBe(true);
  });

  it('is not stored when a file changed during the run, so a revert runs the command again', async () => {
    const command = script(`require('node:fs').writeFileSync('generated.txt', 'new');`);
    expect((await vvRun(command)).exitCode).toBe(0);
    expect(storedPasses()).toEqual([]);
  });

  it('is never the document of a nested validate, whose failure still removes a stored pass', async () => {
    const command = script(`process.stdout.write('${VALIDATE_DOCUMENT}');`);
    const { exitCode, result } = await vvRun(command);
    expect(exitCode).toBe(0);
    expect(result).toMatchObject({ passed: true });
    expect(storedPasses()).toEqual([]);

    const failing = script(`
      if (require('node:fs').existsSync('broken')) {
        process.stdout.write('${VALIDATE_DOCUMENT}'.replace('passed: true', 'passed: false'));
        process.exitCode = 1;
      }`);
    expect((await vvRun(failing)).exitCode).toBe(0);
    expect(storedPasses()).toHaveLength(1);
    repo.breakUnit();
    expect((await vvRun('--force', failing)).exitCode).toBe(1);
    expect(storedPasses()).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('a command that a signal kills', () => {
  it('exits with 128 plus the number of the signal, and removes the stored pass', async () => {
    const command = script(`if (require('node:fs').existsSync('broken')) process.kill(process.pid, 'SIGKILL');`);
    expect((await vvRun(command)).exitCode).toBe(0);
    expect(storedPasses()).toHaveLength(1);

    repo.breakUnit();
    const killed = await vvRun('--force', command);
    expect(killed.exitCode).toBe(137);
    expect(killed.result).toMatchObject({ exitCode: 137, extraction: { summary: expect.stringContaining('SIGKILL') } });
    expect(storedPasses()).toEqual([]);
  });

  it('does not report the pass that a nested command printed before', async () => {
    const command = script(`process.stdout.write('${VALIDATE_DOCUMENT}', () => process.kill(process.pid, 'SIGTERM'));`);
    const { exitCode, result } = await vvRun(command);
    expect(exitCode).toBe(143);
    expect(result).toMatchObject({ command, exitCode: 143 });
    expect(result).not.toHaveProperty('passed');
    expect(result).not.toHaveProperty('verdict');
    expect(result?.extraction?.summary).not.toBe('Success');
  });
});

describe('vv run --cwd', () => {
  it('refuses a folder beside the repository whose name begins the same', async () => {
    const sibling = mkdtempSync(`${repo.dir}-sibling`);
    const { exitCode, errors } = await vvRun('--cwd', join('..', basename(sibling)), 'node -e 0');
    rmSync(sibling, { recursive: true });
    expect(exitCode).toBe(1);
    expect(errors).toContain('must be within git repository');
    expect(storedPasses()).toEqual([]);
  });

  it('takes a folder inside it whose name begins with two dots', async () => {
    mkdirSyncReal(join(repo.dir, '..inside'));
    expect((await vvRun('--cwd', '..inside', 'node -e 0')).exitCode).toBe(0);
  });
});

/** Ctrl-C and SIGTERM while steps run: the steps end, with their children, then the lock is freed and vv exits. */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  createFixture,
  lockPathsOf,
  onePhase,
  phase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  startVv,
  step,
  waitUntil,
  type ConfigBuilder,
  type Fixture,
} from '../helpers/marker-fixture.js';

/** Ignores every polite request to stop, as does its child. Each says its pid in a file name; both end with the directory. */
const STUBBORN_SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {});
if (process.argv[2] !== 'child') require('node:child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
fs.writeFileSync(path.join(__dirname, 'pid-' + process.pid), '');
const end = Date.now() + 300000;
setInterval(() => { if (Date.now() > end || !fs.existsSync(__filename)) process.exit(); }, 200);
`;

const STUBBORN = 'stubborn.cjs';
const fixtures: Fixture[] = [];

/** A fixture whose config is built with the command of a stubborn step. */
function createStubborn(build: (command: string, cmd: Parameters<ConfigBuilder>[0]) => Record<string, unknown>): Fixture {
  const fx = createFixture((cmd) => build(cmd('').replace('mark.cjs', STUBBORN).trim(), cmd), { files: { 'package-lock.json': '{}\n' } });
  writeFileSync(join(fx.markDir, STUBBORN), STUBBORN_SCRIPT);
  fixtures.push(fx);
  return fx;
}

const oneStep = (command: string): Record<string, unknown> => onePhase([step('s', command), step('later', command, { needs: ['s'] })]);

function startedPids({ markDir }: Fixture): number[] {
  return readdirSync(markDir).filter((name) => name.startsWith('pid-')).map((name) => Number(name.slice(4)));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run vv until `processes` stubborn processes are up, then signal it. */
async function interrupt(fx: Fixture, args: string[], signal: NodeJS.Signals, processes = 2): ReturnType<typeof startVv>['finished'] {
  const vv = startVv(fx.dir, args);
  await waitUntil(() => startedPids(fx).length === processes, `${processes} processes to start`);
  vv.signal(signal);
  const run = await vv.finished;
  // Asked at once: they must be gone before vv is
  expect(startedPids(fx).filter(isAlive), run.output).toEqual([]);
  expect(startedPids(fx)).toHaveLength(processes);
  expect(run.stderr).toContain(`🛑 ${signal}: `);
  expect(run.output).not.toMatch(/(PASSED|FAILED|NOT VERIFIED) suite=/);
  expect(readLedgerRecords(fx.dir)).toEqual([]);
  expect(Object.values(lockPathsOf(fx.dir)).filter((path) => existsSync(path))).toEqual([]);
  return run;
}

// Windows has no SIGTERM, and a test cannot press Ctrl-C there: kill() ends vv without telling it
describe.skipIf(process.platform === 'win32')('a signal while steps run', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  afterEach(() => {
    for (const pid of fixtures.splice(0).flatMap(startedPids).filter(isAlive)) process.kill(pid, 'SIGKILL');
    removeFixtures();
  });

  it.each([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const)('validate --yaml stops on %s, prints no document and exits %i', async (signal, exitCode) => {
    const run = await interrupt(createStubborn(oneStep), ['validate', '--yaml'], signal);
    expect(run.exitCode).toBe(exitCode);
    expect(run.stdout).toBe('');
  });

  it('stops every step of a parallel phase', async () => {
    const fx = createStubborn((command) => ({
      validation: { phases: [phase('Checks', [step('a', command), step('b', command)], { parallel: true })] },
    }));
    expect((await interrupt(fx, ['validate'], 'SIGINT', 4)).exitCode).toBe(130);
  });

  it('stops the steps of pre-commit', async () => {
    const fx = createStubborn((command, cmd) => ({ ...oneStep(command), ...preCommitSettings(cmd) }));
    expect((await interrupt(fx, ['pre-commit'], 'SIGINT')).exitCode).toBe(130);
  });

  it('stops the command of vv run, and prints no result', async () => {
    const fx = createStubborn(oneStep);
    const run = await interrupt(fx, ['run', 'node', join(fx.markDir, STUBBORN)], 'SIGTERM');
    expect(run.exitCode).toBe(143);
    expect(run.stdout).toBe('');
  });

  it('stops what a vv inside a step runs', async () => {
    const vv = JSON.stringify(getCliPath('vibe-validate'));
    const fx = createStubborn((command) => oneStep(`node ${vv} run ${command}`));
    expect((await interrupt(fx, ['validate'], 'SIGINT')).exitCode).toBe(130);
  });
});

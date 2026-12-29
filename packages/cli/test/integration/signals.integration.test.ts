/** However vv ends, the steps it leaves unfinished or stops end first, with their children, and then the lock is freed. */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  createFixture,
  lockPathsOf,
  NPM_PROJECT,
  onePhase,
  phase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  startHolding,
  startVv,
  step,
  waitUntil,
  type BackgroundVv,
  type ConfigBuilder,
  type Fixture,
} from '../helpers/marker-fixture.js';

/**
 * Ignores every polite request to stop, as does its child. Each says its pid in a file name; both end with the directory.
 * It prints all the time; its child holds none of its output. Modes: polite (stops when asked, unlike its child),
 * leave (passes once its child runs), fail (starts nothing, and fails once two processes run).
 */
const STUBBORN_SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
const mode = process.argv[2];
const started = () => fs.readdirSync(__dirname).filter((name) => name.startsWith('pid-')).length;
if (mode !== 'polite') for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {});
if (mode !== 'fail') {
  // On Windows only a detached child outlives a node that started it
  if (mode !== 'child') require('node:child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore', detached: process.platform === 'win32' });
  fs.writeFileSync(path.join(__dirname, 'pid-' + process.pid), '');
}
const end = Date.now() + 300000;
setInterval(() => {
  if (Date.now() > end || !fs.existsSync(__filename)) process.exit();
  if (mode !== 'child') console.log('still here');
  if ((mode === 'leave' || mode === 'fail') && started() === 2) process.exit(mode === 'fail' ? 1 : 0);
}, 100);
`;

const STUBBORN = 'stubborn.cjs';
const fixtures: Fixture[] = [];

/** A fixture whose config is built with the command of a stubborn step. */
function createStubborn(build: (command: string, cmd: Parameters<ConfigBuilder>[0]) => Record<string, unknown>): Fixture {
  const fx = createFixture((cmd) => build(cmd('', '').replace('mark.cjs', STUBBORN), cmd), { files: NPM_PROJECT });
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

const inParallel = (...commands: string[]): Record<string, unknown> => ({
  validation: { phases: [phase('Checks', commands.map((command, i) => step(`s${i}`, command)), { parallel: true, failFast: true })] },
});

/** Start vv, and wait until `processes` stubborn processes are up. */
async function startStubborn(fx: Fixture, args: string[], processes = 2): Promise<BackgroundVv> {
  const vv = startVv(fx.dir, args);
  await waitUntil(() => startedPids(fx).length === processes, `${processes} processes to start`);
  return vv;
}

/** Run vv until `processes` stubborn processes are up, then make it end early. */
async function cutShort(fx: Fixture, args: string[], end: (vv: BackgroundVv) => Promise<void> | void, processes = 2): BackgroundVv['finished'] {
  const vv = await startStubborn(fx, args, processes);
  await end(vv);
  const run = await vv.finished;
  // Asked at once: they must be gone before vv is
  expect(startedPids(fx).filter(isAlive), run.output).toEqual([]);
  expect(startedPids(fx)).toHaveLength(processes);
  expectNothingLeft(fx, run.output);
  return run;
}

/** No verdict, no record and no lock. */
function expectNothingLeft(fx: Fixture, output: string): void {
  expect(output).not.toMatch(/(PASSED|FAILED|NOT VERIFIED) suite=/);
  expect(readLedgerRecords(fx.dir)).toEqual([]);
  expect(Object.values(lockPathsOf(fx.dir)).filter((path) => existsSync(path))).toEqual([]);
}

async function interrupt(fx: Fixture, args: string[], signal: NodeJS.Signals, processes?: number): BackgroundVv['finished'] {
  const run = await cutShort(fx, args, (vv) => vv.signal(signal), processes);
  expect(run.stderr).toContain(`🛑 ${signal}: `);
  return run;
}

afterEach(() => {
  for (const pid of fixtures.splice(0).flatMap(startedPids).filter(isAlive)) process.kill(pid, 'SIGKILL');
  removeFixtures();
});

// On Windows kill() ends vv without telling it; Ctrl-C has its own tests below
describe.skipIf(process.platform === 'win32')('a signal while steps run', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]] as const)('validate --yaml stops on %s, prints no document and exits %i', async (signal, exitCode) => {
    const run = await interrupt(createStubborn(oneStep), ['validate', '--yaml'], signal);
    expect(run.exitCode).toBe(exitCode);
    expect(run.stdout).toBe('');
  });

  it('stops every step of a parallel phase', async () => {
    const fx = createStubborn((command) => inParallel(command, command));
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

  it('stops them although nobody reads the output any more, as after Ctrl-C on `| tee`', async () => {
    const run = await cutShort(createStubborn(oneStep), ['validate', '--verbose'], async (vv) => {
      vv.signal('SIGINT');
      await vv.printed('🛑 SIGINT: ');
      vv.closeOutput();
    });
    expect(run.exitCode).toBe(130);
  });

  it('kills them on a second signal', async () => {
    const fx = createStubborn(oneStep);
    const vv = await startStubborn(fx, ['validate']);
    const again = setInterval(() => vv.signal('SIGINT'), 50);
    const run = await vv.finished.finally(() => clearInterval(again));
    expect(run.exitCode).toBe(130);
    await waitUntil(() => !startedPids(fx).some(isAlive), 'the killed processes to go');
  });

  it('leaves alone what a step that passed left running', async () => {
    const fx = createStubborn((command) => onePhase([step('server', `${command} leave`), step('s', command, { needs: ['server'] })]));
    const vv = await startStubborn(fx, ['validate'], 4);
    vv.signal('SIGINT');
    const run = await vv.finished;
    expect(run.exitCode).toBe(130);
    expect(startedPids(fx).filter(isAlive), run.output).toHaveLength(1);
  });
});

describe.runIf(process.platform === 'win32')('Ctrl-C in a Windows console', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  async function pressDuring(fx: Fixture, args: string[], processes?: number): BackgroundVv['finished'] {
    const run = await cutShort(fx, args, (vv) => vv.pressCtrlC(), processes);
    expect(run.stderr).toContain('🛑 SIGINT: ');
    expect(run.exitCode).toBe(130);
    return run;
  }

  it('stops the steps of validate --yaml that ignore it, and prints no document', async () => {
    expect((await pressDuring(createStubborn(oneStep), ['validate', '--yaml'])).stdout).toBe('');
  });

  it('stops every step of a parallel phase', async () => {
    await pressDuring(createStubborn((command) => inParallel(command, command)), ['validate'], 4);
  });

  it('stops the command of vv run', async () => {
    const fx = createStubborn(oneStep);
    await pressDuring(fx, ['run', 'node', join(fx.markDir, STUBBORN)]);
  });

  it('does not count a step that it ended as failed', async () => {
    const fx = createStubborn((_command, cmd) => onePhase([step('a', cmd('a', 'hold')), step('b', cmd('b'))]));
    const vv = await startHolding(fx, 'a', ['validate']);
    await vv.pressCtrlC();
    const run = await vv.finished;
    expect(run.exitCode, run.output).toBe(130);
    expectNothingLeft(fx, run.output);
  });
});

describe('the end of vv without a signal', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('stops the steps when nobody reads the output any more, as with `| head`', async () => {
    const fx = createStubborn((command) => inParallel(command, command));
    expect((await cutShort(fx, ['validate', '--verbose'], (vv) => vv.closeOutput(), 4)).exitCode).toBe(1);
  });

  it('ends a step that fail-fast stops with its children, before it frees the lock', async () => {
    const fx = createStubborn((command) => inParallel(`${command} polite`, `${command} fail`));
    const vv = await startStubborn(fx, ['validate']);
    let aliveWhenFreed: number[] | undefined;
    await waitUntil(() => {
      if (existsSync(lockPathsOf(fx.dir).lock)) return false;
      aliveWhenFreed = startedPids(fx).filter(isAlive);
      return true;
    }, 'the lock to be freed');
    const run = await vv.finished;
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain('FAILED suite=');
    expect(startedPids(fx).filter(isAlive), run.output).toEqual([]);
    expect(aliveWhenFreed).toEqual([]);
  });

  it('leaves alone what a step that passed left running', async () => {
    const fx = createStubborn((command) => onePhase([step('server', `${command} leave`)]));
    const run = await startVv(fx.dir, ['validate']).finished;
    expect(run.exitCode, run.output).toBe(0);
    expect(startedPids(fx).filter(isAlive)).toHaveLength(1);
  });
});

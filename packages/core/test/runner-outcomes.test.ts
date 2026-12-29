/**
 * Runner outcomes (spec 2.7, 2.10): failFast, continueOnError, timeout, needs
 * and a cached-step plan, each pinned against real spawned steps. Timeouts use
 * injected timers, never real waits.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { validateConfig, type ValidationPhase } from '@vibe-validate/config';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validationResultJsonSchema } from '../src/result-schema-export.js';
import { ValidationResultStrictSchema } from '../src/result-schema.js';
import { runValidation, type ValidationConfig } from '../src/runner.js';
import { classifyStepExit, explainStepExit, type StepExitInput } from '../src/step-exit.js';

import {
  SPAWN_TEST_TIMEOUT,
  createManualTimers,
  findStepResult,
  loggedLines,
  makeFailingStep,
  makeLongRunningStep,
  makeMarkerWritingStep,
  makeStepAfterMarker,
  waitForLogLine,
  writeMarkerOnceFailed,
} from './helpers/runner-helpers.js';

type RunResult = Awaited<ReturnType<typeof runValidation>>;

let testDir: string;

/** Run `phases` as the CLI does by default (fail-fast, no needs), on a fixed tree hash */
function runPhases(phases: ValidationPhase[], extra: Partial<ValidationConfig> = {}): Promise<RunResult> {
  return runValidation({
    phases,
    failFast: true,
    needs: new Map(),
    treeHash: 'test-tree-hash-abc123',
    logPath: join(testDir, 'log.txt'),
    ...extra,
  });
}

function marker(name: string): string {
  return join(testDir, name);
}

function expectLogged(name: string, text: string): void {
  expect(loggedLines().some(line => line.includes(name) && line.includes(text))).toBe(true);
}

/** A step vv did not execute carries no command, exit code or pass of its own (2.10) */
function expectNotExecuted(result: RunResult, name: string): void {
  const step = findStepResult(result, name);
  expect(step.command).toBeUndefined();
  expect(step.exitCode).toBeUndefined();
  expect(step.passed).toBeUndefined();
  expect(step.outcome).toBeUndefined();
}

function expectNotRun(result: RunResult, name: string, reason: string): void {
  expect(findStepResult(result, name)).toMatchObject({ provenance: 'not-run', reason });
  expectNotExecuted(result, name);
  expectLogged(name, `NOT RUN (${reason})`);
}

function expectExecuted(result: RunResult, name: string, outcome: string): void {
  expect(findStepResult(result, name)).toMatchObject({ provenance: 'executed', outcome });
}

/** Run one phase on manual timers until its single timeout of `expectedDelay` fires */
async function runUntilTimedOut(phase: ValidationPhase, expectedDelay: number): Promise<RunResult> {
  const clock = createManualTimers();
  const pending = runPhases([phase], { timers: clock.timers });
  await clock.waitForArmed();
  expect(clock.armed).toEqual([expectedDelay]);
  clock.advance(expectedDelay);
  return pending;
}

function expectTimedOut(result: RunResult, name: string): void {
  expectExecuted(result, name, 'timed-out');
  expect(findStepResult(result, name).passed).toBe(false);
  expect(findStepResult(result, name).exitCode).not.toBe(0);
  expect(result.passed).toBe(false);
  expect(result.failedStep).toBe(name);
  expectLogged(name, 'TIMED OUT');
  expect(readFileSync(join(testDir, 'log.txt'), 'utf8')).toContain(`\n${name} - TIMED OUT\n`);
}

/** An advisory failure fails nothing; its summary and printed line still name the cause */
function expectAdvisoryFailure(result: RunResult, name: string, cause: string, line: string): void {
  expect(result.passed).toBe(true);
  expect(result.advisoryFailures).toEqual([name]);
  expectExecuted(result, name, 'failed-advisory');
  expect(findStepResult(result, name).extraction?.summary).toContain(cause);
  expectLogged(name, line);
  expect(readFileSync(join(testDir, 'log.txt'), 'utf8')).toContain(`\n${name} - ADVISORY\n`);
}

/** evals, which needs the failed build, never ran; lint, which needs nothing, passed */
function expectEvalsStoppedByBuild(result: RunResult): void {
  expect(existsSync(marker('evals-ran'))).toBe(false);
  expectNotRun(result, 'evals', 'needs build failed');
  expectExecuted(result, 'lint', 'passed');
}

beforeEach(() => {
  testDir = join(normalizedTmpdir(), `vv-runner-outcomes-${process.pid}-${Date.now()}`);
  mkdirSyncReal(testDir, { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(testDir, { recursive: true, force: true });
});

describe('failFast (2.7)', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it('validation.failFast false: no in-phase kill and later phases run', async () => {
    writeMarkerOnceFailed('Fast', marker('fast-failed'));
    const result = await runPhases([
      { name: 'Checks', parallel: true, steps: [makeStepAfterMarker('Slow', marker('fast-failed'), 'passes'), makeFailingStep('Fast', 0)] },
      { name: 'Later', steps: [makeLongRunningStep('Later', 0)] },
    ], { failFast: false });

    expect(result.passed).toBe(false);
    expect(result.failedStep).toBe('Fast');
    expectExecuted(result, 'Fast', 'failed');
    expectExecuted(result, 'Slow', 'passed');
    expect(findStepResult(result, 'Slow').stoppedByFailFast).toBeUndefined();
    expectExecuted(result, 'Later', 'passed');
  });

  it('phase.failFast overrides validation.failFast: true under a run that leaves it off', async () => {
    const result = await runPhases([
      { name: 'Checks', parallel: true, failFast: true, steps: [makeLongRunningStep('ESLint', 10_000), makeFailingStep('Typecheck', 100)] },
      { name: 'Later', steps: [makeMarkerWritingStep('Later', marker('later-ran'))] },
    ], { failFast: false });

    expect(findStepResult(result, 'ESLint')).toMatchObject({ outcome: 'stopped', stoppedByFailFast: true });
    expect(existsSync(marker('later-ran'))).toBe(false);
    expectNotRun(result, 'Later', 'earlier phase failed');
  });

  it('phase.failFast overrides validation.failFast: false under a fail-fast run', async () => {
    writeMarkerOnceFailed('Fast', marker('fast-failed'));
    const result = await runPhases([
      { name: 'Checks', parallel: true, failFast: false, steps: [makeStepAfterMarker('Slow', marker('fast-failed'), 'passes'), makeFailingStep('Fast', 0)] },
      { name: 'Later', steps: [makeLongRunningStep('Later', 0)] },
    ]);

    expectExecuted(result, 'Slow', 'passed');
    expectExecuted(result, 'Later', 'passed');
  });

  it('steps in phases not reached print NOT RUN (earlier phase failed)', async () => {
    const result = await runPhases([
      { name: 'Build', steps: [makeFailingStep('build', 0)] },
      { name: 'Checks', parallel: true, steps: [makeMarkerWritingStep('lint', marker('lint-ran'))] },
    ]);

    expect(existsSync(marker('lint-ran'))).toBe(false);
    expectNotRun(result, 'lint', 'earlier phase failed');
    expect(result.phases?.map(phase => [phase.name, phase.passed])).toEqual([['Build', false], ['Checks', false]]);
    expect(result.failedStep).toBe('build');
    expect(() => ValidationResultStrictSchema.parse(result)).not.toThrow();
  });

  it('failedStep names the step whose own command failed; siblings STOPPED (killed by vv after <step> failed)', async () => {
    const result = await runPhases([
      { name: 'Checks', parallel: true, steps: [makeLongRunningStep('ESLint', 10_000), makeFailingStep('Typecheck', 300)] },
    ]);

    expect(result.failedStep).toBe('Typecheck');
    expectExecuted(result, 'Typecheck', 'failed');
    expect(findStepResult(result, 'ESLint')).toMatchObject({
      provenance: 'executed',
      outcome: 'stopped',
      stoppedByFailFast: true,
      reason: 'killed by vv after Typecheck failed',
      passed: false,
    });
    expectLogged('ESLint', 'STOPPED (killed by vv after Typecheck failed)');
  });

  it('a fail-fast serial phase marks the steps it never started NOT RUN', async () => {
    const result = await runPhases([
      { name: 'Ordered', steps: [makeFailingStep('first', 0), makeMarkerWritingStep('second', marker('second-ran'))] },
    ]);

    expect(existsSync(marker('second-ran'))).toBe(false);
    expectNotRun(result, 'second', 'fail-fast after first failed');
    expect(result.failedStep).toBe('first');
  });
});

describe('continueOnError (2.7)', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it.each([true, false])('continueOnError failure is failed-advisory and fails neither phase nor run (parallel: %s)', async (parallel) => {
    const result = await runPhases([
      { name: 'Checks', parallel, steps: [{ ...makeFailingStep('Advisory', 0), continueOnError: true }, makeLongRunningStep('Lint', 500)] },
      { name: 'Later', steps: [makeLongRunningStep('Later', 0)] },
    ]);

    expect(result.passed).toBe(true);
    expect(result.failedStep).toBeUndefined();
    expect(result.summary).toBe('Validation passed');
    expect(result.advisoryFailures).toEqual(['Advisory']);
    expect(result.phases?.every(phase => phase.passed)).toBe(true);
    expect(findStepResult(result, 'Advisory')).toMatchObject({ provenance: 'executed', outcome: 'failed-advisory', passed: false });
    expectExecuted(result, 'Lint', 'passed');
    expect(findStepResult(result, 'Lint').stoppedByFailFast).toBeUndefined();
    expectExecuted(result, 'Later', 'passed');
    expect(() => ValidationResultStrictSchema.parse(result)).not.toThrow();
  });

  it('an advisory step fail-fast stopped is not an advisory failure', async () => {
    const result = await runPhases([
      { name: 'Checks', parallel: true, steps: [{ ...makeLongRunningStep('Advisory', 10_000), continueOnError: true }, makeFailingStep('Typecheck', 300)] },
    ]);

    expect(findStepResult(result, 'Advisory')).toMatchObject({ outcome: 'stopped', stoppedByFailFast: true });
    expect(result.failedStep).toBe('Typecheck');
    expect(result.advisoryFailures).toBeUndefined();
  });

  it.each([true, false])('an advisory timeout is failed-advisory in a passing run, and keeps its cause (parallel: %s)', async (parallel) => {
    const result = await runUntilTimedOut(
      { name: 'Checks', parallel, steps: [{ ...makeLongRunningStep('Advisory', 600_000), timeout: 5000, continueOnError: true }] },
      5000,
    );
    expectAdvisoryFailure(result, 'Advisory', 'Timed out after 5000 ms', 'ADVISORY (timed out, continueOnError)');
  });

  // `exec`, so the killed process is the one the runner spawned; Windows reports no signal
  it.skipIf(process.platform === 'win32').each([true, false])('an advisory step killed from outside is failed-advisory in a passing run, and keeps its cause (parallel: %s)', async (parallel) => {
    const command = `exec node -e "process.kill(process.pid, 'SIGKILL')"`;
    const result = await runPhases([{ name: 'Checks', parallel, steps: [{ name: 'Advisory', command, continueOnError: true }] }]);
    expectAdvisoryFailure(result, 'Advisory', 'Terminated by SIGKILL', 'ADVISORY (killed, continueOnError)');
  });
});

describe('needs (2.7, 2.17)', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it('a failed needed step stops dependents: NOT RUN (needs <step> failed), not recorded', async () => {
    const result = await runPhases([
      { name: 'Build', steps: [makeFailingStep('build', 0)] },
      { name: 'Checks', parallel: true, steps: [makeMarkerWritingStep('evals', marker('evals-ran')), makeLongRunningStep('lint', 0)] },
    ], { failFast: false, needs: new Map([['evals', ['build']]]) });

    expectEvalsStoppedByBuild(result);
    expect(result.failedStep).toBe('build');
  });

  it('an earlier failed step of the same serial phase stops its dependent', async () => {
    const result = await runPhases([
      { name: 'Ordered', failFast: false, steps: [makeFailingStep('build', 0), makeMarkerWritingStep('evals', marker('evals-ran')), makeLongRunningStep('lint', 0)] },
    ], { needs: new Map([['evals', ['build']]]) });

    expectEvalsStoppedByBuild(result);
  });

  it('a chain of needs names the step that failed, not the one that never ran', async () => {
    const result = await runPhases([
      { name: 'Ordered', failFast: false, steps: [makeFailingStep('build', 0), makeLongRunningStep('evals', 0), makeLongRunningStep('report', 0)] },
    ], { needs: new Map([['evals', ['build']], ['report', ['evals']]]) });

    expectNotRun(result, 'evals', 'needs build failed');
    expectNotRun(result, 'report', 'needs build failed');
  });
});

describe('timeout (2.7, 3.3 #10)', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it.each([false, true])('step.timeout kills with outcome timed-out (parallel: %s)', async (parallel) => {
    const result = await runUntilTimedOut(
      { name: 'Checks', parallel, timeout: 60_000, steps: [{ ...makeLongRunningStep('hangs', 600_000), timeout: 5000 }] },
      5000,
    );
    expectTimedOut(result, 'hangs');
  });

  it.each([false, true])('phase timeout applies when the step has none (parallel: %s)', async (parallel) => {
    const result = await runUntilTimedOut(
      { name: 'Checks', parallel, timeout: 7000, steps: [makeLongRunningStep('hangs', 600_000)] },
      7000,
    );
    expectTimedOut(result, 'hangs');
  });

  it.each([false, true])('a step without a timeout runs past 300 s (parallel: %s)', async (parallel) => {
    // Loaded through the config schema, so a phase timeout default would apply here
    const { validation } = validateConfig({
      validation: { phases: [{ name: 'Checks', parallel, steps: [makeStepAfterMarker('long', marker('release'), 'passes')] }] },
    });
    const clock = createManualTimers();
    let settled = false;
    const pending = runPhases(validation.phases, { timers: clock.timers }).finally(() => {
      settled = true;
    });

    await waitForLogLine('long');
    clock.advance(301_000);
    await new Promise(resolve => {
      setTimeout(resolve, 300);
    });
    expect(settled).toBe(false);
    expect(clock.armed).toEqual([]);

    writeFileSync(marker('release'), '');
    expectExecuted(await pending, 'long', 'passed');
  });

  it.each([false, true])('ends a step whose command is gone, while a process out of reach holds its output (parallel: %s)', async (parallel) => {
    // Its own group on Unix, and on Windows no parent left to find it by
    const holder = `setTimeout(() => {}, 30000)`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { detached: true, stdio: 'inherit' }).unref()`;
    writeFileSync(marker('starts-holder.cjs'), `const child = ${script.replace('.unref()', '')}; require('fs').writeFileSync(process.argv[2], String(child.pid)); child.unref();`);
    const clock = createManualTimers();
    const started = Date.now();
    const pending = runPhases(
      [{ name: 'Checks', parallel, steps: [{ name: 'leaves', command: `node ${JSON.stringify(marker('starts-holder.cjs'))} ${JSON.stringify(marker('pid'))}`, timeout: 5000 }] }],
      { timers: clock.timers },
    );
    await vi.waitFor(() => expect(readFileSync(marker('pid'), 'utf8')).toMatch(/^\d+$/), { timeout: SPAWN_TEST_TIMEOUT, interval: 10 });
    // The command itself ends
    await new Promise(resolve => {
      setTimeout(resolve, 500);
    });
    clock.advance(5000);
    try {
      expectTimedOut(await pending, 'leaves');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      process.kill(Number(readFileSync(marker('pid'), 'utf8')));
    }
  });

  // Windows ends the process at once: there is no grace for a sibling to fail in
  it.skipIf(process.platform === 'win32')('a sibling failing during the grace does not relabel a timeout as a fail-fast stop', async () => {
    // On SIGTERM, hangs lets the sibling fail, and exits only once that failure is handled
    const script = `const fs = require('fs'); process.on('SIGTERM', () => { fs.writeFileSync('${marker('terminated')}', ''); setInterval(() => { if (fs.existsSync('${marker('sibling-failed')}')) process.exit(1); }, 20); }); fs.writeFileSync('${marker('ready')}', ''); setInterval(() => {}, 1000)`;
    writeMarkerOnceFailed('Sibling', marker('sibling-failed'));
    const clock = createManualTimers();
    const pending = runPhases([{
      name: 'Checks',
      parallel: true,
      steps: [
        { name: 'hangs', command: `node -e ${JSON.stringify(script)}`, timeout: 5000 },
        makeStepAfterMarker('Sibling', marker('terminated'), 'fails'),
      ],
    }], { timers: clock.timers });
    await vi.waitFor(() => expect(existsSync(marker('ready'))).toBe(true), { timeout: SPAWN_TEST_TIMEOUT, interval: 10 });
    clock.advance(5000);
    const result = await pending;

    expectTimedOut(result, 'hangs');
    expect(findStepResult(result, 'hangs').stoppedByFailFast).toBeUndefined();
    expectExecuted(result, 'Sibling', 'failed');
  });
});

describe('Windows kill blame (3.3 #4)', () => {
  const GENERIC_NO_ERRORS = { summary: 'No errors detected', totalErrors: 0, errors: [] };

  // taskkill /T /F ends a Windows process with exit code 1 and no signal
  it.each<[string, Partial<StepExitInput>]>([
    ['stopped by fail-fast', { stoppedBy: 'Typecheck' }],
    ['timed out', { timedOutAfterMs: 5000 }],
    ['killed from outside vv', {}],
  ])('Windows killed step never reads "No errors detected" beside a non-zero exit: %s', (_label, input) => {
    const exit = classifyStepExit({ exitCode: 1, signal: null, stoppedBy: null, hasOutput: true, platform: 'win32', ...input });
    expect(exit.exitCode).not.toBe(0);
    expect(explainStepExit(exit, GENERIC_NO_ERRORS)?.summary).not.toContain('No errors detected');
  });
});

describe('plan (3.1)', { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it.each([true, false])('plan.cached steps print CACHED (run <runId>, <age>) and do not execute (parallel: %s)', async (parallel) => {
    const result = await runPhases([
      {
        name: 'Checks',
        parallel,
        steps: [
          makeMarkerWritingStep('lint', marker('lint-ran')),
          makeLongRunningStep('tests', 0),
          makeMarkerWritingStep('e2e', marker('e2e-ran')),
        ],
      },
    ], { plan: { execute: new Set(['tests']), cached: new Map([['lint', { runId: 'run-4f2a9c', age: '2h' }]]) } });

    expect(existsSync(marker('lint-ran'))).toBe(false);
    expect(findStepResult(result, 'lint')).toMatchObject({ provenance: 'cached', cachedFrom: { runId: 'run-4f2a9c', age: '2h' } });
    expectNotExecuted(result, 'lint');
    expectLogged('lint', 'CACHED (run run-4f2a9c, 2h)');
    expectExecuted(result, 'tests', 'passed');
    // In neither set: not selected, so neither run nor listed
    expect(existsSync(marker('e2e-ran'))).toBe(false);
    expect(result.phases?.[0]?.steps.map(step => step.name)).toEqual(['lint', 'tests']);
    expect(result.passed).toBe(true);
    expect(() => ValidationResultStrictSchema.parse(result)).not.toThrow();
  });

  it('a cached step after a fail-fast failure in a serial phase stays CACHED; an uncached one is NOT RUN', async () => {
    const result = await runPhases([
      { name: 'Ordered', steps: [makeFailingStep('typecheck', 0), makeLongRunningStep('lint', 0), makeLongRunningStep('e2e', 0)] },
    ], { plan: { execute: new Set(['typecheck', 'e2e']), cached: new Map([['lint', { runId: 'run-4f2a9c', age: '2h' }]]) } });

    expect(findStepResult(result, 'lint')).toMatchObject({ provenance: 'cached', cachedFrom: { runId: 'run-4f2a9c', age: '2h' } });
    expectLogged('lint', 'CACHED (run run-4f2a9c, 2h)');
    expectNotRun(result, 'e2e', 'fail-fast after typecheck failed');
    expect(result.failedStep).toBe('typecheck');
  });
});

describe('result schema (2.10)', () => {
  it('accepts the 0.21 result keys, with passed first', () => {
    const document = {
      passed: true,
      verdict: 'passed',
      exitCode: 0,
      suite: 'commit',
      timestamp: '2026-11-13T10:22:05.000Z',
      treeHash: '3f9a2c1',
      runtime: { node: 'v24.21.0', bun: null, platform: 'darwin', arch: 'arm64', libc: 'none', cacheEnv: ['CI', 'NODE_ENV'] },
      runId: '2026-11-13T10-22-05Z-4f2a9c',
      recording: { recorded: 'failures-only', reason: 'tree-changed', changedPaths: ['coverage/lcov.info'] },
      advisoryFailures: ['lint docs'],
      phases: [{
        name: 'Checks',
        passed: true,
        durationSecs: 41.2,
        steps: [
          { name: 'unit tests', provenance: 'cached', durationSecs: 0, cachedFrom: { runId: 'run-1', age: '2h' } },
          { name: 'lint', command: 'eslint .', exitCode: 0, passed: true, provenance: 'executed', outcome: 'passed', durationSecs: 3 },
        ],
      }],
    };
    expect(() => ValidationResultStrictSchema.parse(document)).not.toThrow();
    expect(() => ValidationResultStrictSchema.parse({ ...document, verdict: 'not-verified', exitCode: 3, notVerified: { reason: 'lock-held', detail: 'pid 42' } })).not.toThrow();
    expect(() => ValidationResultStrictSchema.parse({ ...document, exitCode: undefined, checkExitCode: 2, exists: false })).not.toThrow();
    // --check never waits for or meets a lock, so it never answers 3
    expect(() => ValidationResultStrictSchema.parse({ ...document, exitCode: undefined, checkExitCode: 3 })).toThrow();
    expect(() => ValidationResultStrictSchema.parse({ ...document, exitCode: 2 })).toThrow();

    const definition = (validationResultJsonSchema as { definitions: { ValidationResult: { properties: object } } }).definitions.ValidationResult;
    expect(Object.keys(definition.properties)[0]).toBe('passed');
  });
});

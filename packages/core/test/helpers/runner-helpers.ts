/**
 * Shared helpers for the runner tests (runner.test.ts, runner-outcomes.test.ts).
 *
 * Each step helper builds a real `node -e` command, quoted with JSON.stringify so
 * it survives `shell: true` on every platform.
 */

import { writeFileSync } from 'node:fs';

import type { ValidationStep } from '@vibe-validate/config';
import { toForwardSlash } from '@vibe-validate/utils';
import { expect, vi } from 'vitest';

import type { StepResult, ValidationResult } from '../../src/result-schema.js';

/** These tests spawn node and wait on fail-fast kills; a loaded machine needs headroom. */
export const SPAWN_TEST_TIMEOUT = 30_000;

/**
 * A step that prints a realistic amount of output, then runs for `ms` before
 * passing: the shape of a long ESLint run that a fail-fast kill interrupts.
 */
export function makeLongRunningStep(name: string, ms: number): ValidationStep {
  const script = `console.log('Linting 412 files across 9 packages with the project config...'); setTimeout(() => process.exit(0), ${ms})`;
  return { name, command: `node -e ${JSON.stringify(script)}` };
}

/** A step that fails on its own after `ms`, with a recognisable error line. */
export function makeFailingStep(name: string, ms: number, exitCode = 1): ValidationStep {
  const script = `setTimeout(() => { console.error('Error: ${name} found a real problem in src/index.ts'); process.exit(${exitCode}); }, ${ms})`;
  return { name, command: `node -e ${JSON.stringify(script)}` };
}

/**
 * A step still running when another step's failure is handled: it waits for
 * `marker`, which writeMarkerOnceFailed writes only after the runner has
 * handled that failure, then passes (or fails on its own). A fail-fast stop
 * triggered by that failure therefore always lands while it runs.
 */
export function makeStepAfterMarker(name: string, marker: string, outcome: 'passes' | 'fails'): ValidationStep {
  const finish = outcome === 'fails'
    ? `console.error('Error: ${name} found a real problem in src/index.ts'); process.exit(1)`
    : 'process.exit(0)';
  const script = `const fs = require('fs'); console.log('Waiting for the build to settle...'); const t = setInterval(() => { if (fs.existsSync('${toForwardSlash(marker)}')) { clearInterval(t); ${finish}; } }, 20)`;
  return { name, command: `node -e ${JSON.stringify(script)}` };
}

/** A step that writes `marker` and passes: proof that its command ran. */
export function makeMarkerWritingStep(name: string, marker: string): ValidationStep {
  const script = `require('fs').writeFileSync('${toForwardSlash(marker)}', '')`;
  return { name, command: `node -e ${JSON.stringify(script)}` };
}

/**
 * Write `marker` once the runner has logged `stepName` as FAILED. The runner
 * applies fail-fast synchronously right after that log line, and the marker is
 * written on a later turn, so by then any stop has already been recorded.
 */
export function writeMarkerOnceFailed(stepName: string, marker: string): void {
  vi.mocked(console.log).mockImplementation((msg?: unknown) => {
    const line = String(msg);
    if (line.includes(stepName) && line.includes('- FAILED')) {
      setImmediate(() => writeFileSync(marker, ''));
    }
  });
}

/** Lines the runner printed through the (spied) console.log */
export function loggedLines(): string[] {
  return vi.mocked(console.log).mock.calls.map(call => String(call[0]));
}

/** Resolve once the runner has printed a line containing `text` */
export async function waitForLogLine(text: string): Promise<void> {
  await vi.waitFor(() => {
    expect(loggedLines().some(line => line.includes(text))).toBe(true);
  }, { timeout: SPAWN_TEST_TIMEOUT, interval: 10 });
}

export function findStepResult(result: ValidationResult, name: string): StepResult {
  const step = result.phases?.flatMap(p => p.steps).find(s => s.name === name);
  if (!step) throw new Error(`expected a step result for ${name}`);
  return step;
}

/**
 * Timers the test advances by hand, injected as `ValidationConfig.timers`, so
 * a timeout test never waits for real seconds. `armed` lists each delay asked for.
 */
export interface ManualTimers {
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  /** Each delay a timer was armed with, in order */
  armed: number[];
  /** Move the clock forward, firing every timer now due */
  advance(ms: number): void;
  /** Resolve once some timer has been armed */
  waitForArmed(): Promise<void>;
}

export function createManualTimers(): ManualTimers {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { due: number; fn: () => void }>();
  const armed: number[] = [];
  const timers = {
    setTimeout: ((fn: () => void, delay = 0) => {
      const id = nextId++;
      pending.set(id, { due: now + delay, fn });
      armed.push(delay);
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: number) => {
      pending.delete(id);
    }) as unknown as typeof clearTimeout,
  };
  return {
    timers,
    armed,
    advance(ms: number): void {
      now += ms;
      for (const [id, timer] of pending) {
        if (timer.due <= now) {
          pending.delete(id);
          timer.fn();
        }
      }
    },
    async waitForArmed(): Promise<void> {
      await vi.waitFor(() => {
        expect(armed.length).toBeGreaterThan(0);
      }, { timeout: SPAWN_TEST_TIMEOUT, interval: 10 });
    },
  };
}

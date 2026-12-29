/**
 * How many git processes a command starts. Each costs little on Unix and much
 * on Windows, so the numbers are bounds: raise one only for a question worth it.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  createFixture,
  gitIn,
  makeTempDir,
  markerSteps,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  writeFiles,
  type Fixture,
} from '../helpers/marker-fixture.js';

/** Git writes trace2 events since 2.22 */
const TRACE2_SINCE = [2, 22] as const;

function canTrace(): boolean {
  const [major = 0, minor = 0] = gitIn('.', '--version').replace('git version ', '').split('.').map(Number);
  return major > TRACE2_SINCE[0] || (major === TRACE2_SINCE[0] && minor >= TRACE2_SINCE[1]);
}

/** The git commands that vv itself started, in order: git names its own child processes `<parent>/<child>`. */
async function gitCommandsOf(fx: Fixture, args: string[]): Promise<string[]> {
  const traces = makeTempDir('vv-git-trace-');
  const run = await fx.vv(args, { env: { GIT_TRACE2_EVENT: traces, GIT_TRACE2_PARENT_SID: undefined } });
  expect(run.exitCode, run.output).toBe(0);
  const commands = readdirSync(traces)
    .flatMap((file) => readFileSync(join(traces, file), 'utf8').split('\n').filter((line) => line.includes('"event":"start"')))
    .map((line) => JSON.parse(line) as { sid: string; time: string; argv: string[] })
    .filter(({ sid }) => !sid.includes('/'))
    .toSorted((a, b) => a.time.localeCompare(b.time))
    .map(({ argv }) => argv.slice(1).join(' '));
  // Every command hashes the tree; without that the trace says nothing
  expect(commands, run.output).toContain('write-tree');
  return commands;
}

function expectAtMost(commands: string[], bound: { processes: number; hashes: number }): void {
  expect(commands.length, commands.join('\n')).toBeLessThanOrEqual(bound.processes);
  expect(commands.filter((command) => command === 'write-tree').length, commands.join('\n')).toBeLessThanOrEqual(bound.hashes);
}

/** No remote, no submodules, the optional checks off, and one passing step. */
function createCountedFixture(): Fixture {
  return createFixture(markerSteps([{ name: 's' }], {
    extra: {
      hooks: { preCommit: { secretScanning: { enabled: false } } },
      ci: { dependencyLockCheck: { runOn: 'disabled' } },
    },
  }));
}

afterAll(removeFixtures);

describe('git processes per command', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('validate', async (context) => {
    if (!canTrace()) context.skip('git writes no trace2 events before 2.22');
    const fx = createCountedFixture();
    // Without a ledger yet, reading and writing each ask whether there is one
    expectAtMost(await gitCommandsOf(fx, ['validate']), { processes: 20, hashes: 2 });
    expectAtMost(await gitCommandsOf(fx, ['validate']), { processes: 5, hashes: 1 });
    writeFiles(fx.dir, { 'x.txt': 'x\n' });
    expectAtMost(await gitCommandsOf(fx, ['validate']), { processes: 18, hashes: 2 });
  });

  it('pre-commit with a staged file', async (context) => {
    if (!canTrace()) context.skip('git writes no trace2 events before 2.22');
    const fx = createCountedFixture();
    writeFiles(fx.dir, { 'staged.txt': 'staged\n' });
    fx.git('add', 'staged.txt');
    // One write-tree more than validate for the snapshot, and one for the tree git would commit
    expectAtMost(await gitCommandsOf(fx, ['pre-commit']), { processes: 36, hashes: 4 });
    expectAtMost(await gitCommandsOf(fx, ['pre-commit']), { processes: 21, hashes: 3 });
    writeFiles(fx.dir, { 'staged.txt': 'staged again\n' });
    fx.git('add', 'staged.txt');
    expectAtMost(await gitCommandsOf(fx, ['pre-commit']), { processes: 34, hashes: 4 });
  });

  it('run', async (context) => {
    if (!canTrace()) context.skip('git writes no trace2 events before 2.22');
    const fx = createCountedFixture();
    expectAtMost(await gitCommandsOf(fx, ['run', 'node -e 0']), { processes: 10, hashes: 2 });
    expectAtMost(await gitCommandsOf(fx, ['run', 'node -e 0']), { processes: 5, hashes: 1 });
  });
});

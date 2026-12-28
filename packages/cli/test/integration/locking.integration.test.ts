/**
 * Two vv runs that overlap, as real processes: who waits, who answers, and what
 * each may record. The spec 3.3 lock rows live in spec-3-3.integration.test.ts.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  ageLock,
  CONFIG_FILE,
  createFixture,
  createPreCommitFixture,
  expectVerdict,
  gitIn,
  lockPathsOf,
  makeTempDir,
  markerSteps,
  onePhase,
  phase,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  startHolding,
  startVv,
  step,
  stepNamesOf,
  takeMarkerLines,
  writeFiles,
  waitUntil,
  type Fixture,
} from '../helpers/marker-fixture.js';

const WAITING = 'Waiting for running validation';
const HELD_STEP = markerSteps([{ name: 'h', mode: 'hold' }], { preCommit: true });

/** End a vv as a crash would: the lock's own record says which process holds it. */
function killHolder(holderFile: string): void {
  const { pid } = JSON.parse(readFileSync(holderFile, 'utf8')) as { pid: number };
  process.kill(pid, 'SIGKILL');
}

/** Two projects in one repository, `app` and `lib`, whose one step holds, until its own key when `keys` names one; `locking` goes in both configs. */
function createTwoProjects(locking: Record<string, unknown>, keys: Record<string, string> = {}): Fixture {
  const fx = createFixture(null, { files: { 'README.md': 'two projects\n' } });
  for (const name of ['app', 'lib']) {
    const config = onePhase([step(name, fx.cmd(name, 'hold', keys[name]))], { locking });
    writeFiles(fx.dir, { [join(name, CONFIG_FILE)]: yaml.stringify(config) });
  }
  fx.git('add', '-A');
  fx.git('commit', '-q', '-m', 'projects');
  return fx;
}

/** Replace the config (`null`: delete it) while `command` waits for a run whose step `h` holds, then let both finish. */
async function editConfigWhileWaiting(fx: Fixture, command: string, config: Record<string, unknown> | null, args: string[] = []) {
  const first = await startHolding(fx, 'h', ['validate']);
  const second = startVv(fx.dir, [command, ...args]);
  await second.printed(WAITING);
  if (config === null) rmSync(join(fx.dir, CONFIG_FILE));
  else writeFiles(fx.dir, { [CONFIG_FILE]: yaml.stringify(config) });
  fx.flag('release', true);
  const { exitCode, stdout, stderr } = await second.finished;
  return { finished: first.finished, answer: { exitCode, output: stdout + stderr } };
}

afterAll(removeFixtures);

describe.concurrent('two runs that overlap', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each(['validate', 'pre-commit'])('%s waits for a running validate on the same tree, then answers from its record', async (command) => {
    const fx = createPreCommitFixture(HELD_STEP);
    const first = await startHolding(fx, 'h', ['validate']);
    const second = startVv(fx.dir, [command]);
    await second.printed(WAITING);
    await second.printed('Timeout: 300s');
    fx.flag('release', true);

    expect((await first.finished).exitCode).toBe(0);
    const answer = await second.finished;
    expect(answer.exitCode, answer.output).toBe(0);
    expect(takeMarkerLines(fx.markDir)).toEqual([]);
    expectVerdict(answer, 'PASSED', 'default', { executed: 0, cached: 1 });
    expect(answer.output).not.toContain('not recorded');
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['h']]);
  });

  it.each(['validate', 'pre-commit'])('%s runs the steps of a config that was edited while it waited', async (command) => {
    const fx = createPreCommitFixture(HELD_STEP);
    const { finished, answer } = await editConfigWhileWaiting(fx, command, markerSteps([{ name: 'n', mode: 'fail' }], { preCommit: true })(fx.cmd));

    expect(answer.exitCode, answer.output).toBe(1);
    expect(takeMarkerLines(fx.markDir).filter((name) => name !== 'vv-deps')).toEqual(['n']);
    expectVerdict(answer, 'FAILED', 'default', { executed: 1, cached: 0 });
    expect((await finished).exitCode).toBe(0);
    // The first run's pass is not one of the content it left behind
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['n']]);
  });

  it.each([
    ['cannot be used any more', { validation: { phases: 'none' } }, 'Configuration is invalid'],
    ['lost the suite', markerSteps([{ name: 'n' }])((name) => `echo ${name}`), 'unknown suite "quick"'],
    ['is gone', null, 'No configuration found'],
  ])('a config that %s after the wait is reported, and nothing runs', async (_name, config, message) => {
    const fx = createFixture((cmd) => ({
      validation: { suites: { quick: {}, default: { includes: ['quick'] } }, phases: [phase('Checks', [step('h', cmd('h', 'hold'), { suites: ['quick'] })])] },
      hooks: { preCommit: { suite: 'quick' } },
    }));
    const { answer } = await editConfigWhileWaiting(fx, 'validate', config, ['--suite', 'quick']);

    expect(answer.exitCode, answer.output).toBe(1);
    expect(answer.output).toContain(message);
    expect(answer.output).not.toMatch(/(PASSED|FAILED|NOT VERIFIED) suite=/);
    expect(takeMarkerLines(fx.markDir)).toEqual([]);
    expect(existsSync(lockPathsOf(fx.dir).lock)).toBe(false);
  });

  // Windows has no way for a test to press Ctrl-C: kill() ends vv without telling it
  it.skipIf(process.platform === 'win32')('Ctrl-C ends a pre-commit that waits, and leaves the run it waited for alone', async () => {
    const fx = createPreCommitFixture(HELD_STEP);
    const first = await startHolding(fx, 'h', ['validate']);
    const second = startVv(fx.dir, ['pre-commit']);
    await second.printed(WAITING);
    second.signal('SIGINT');
    const interrupted = await second.finished;
    fx.flag('release', true);

    expect(interrupted.exitCode, interrupted.output).toBe(130);
    expect(interrupted.output).not.toMatch(/(PASSED|FAILED|NOT VERIFIED) suite=/);
    expect((await first.finished).exitCode).toBe(0);
    expect(takeMarkerLines(fx.markDir)).toEqual([]);
  });

  it('a covered suite is answered while another run holds the lock, and --check answers at once', async () => {
    const fx = createFixture((cmd) => ({
      validation: {
        suites: { commit: {}, default: { includes: ['commit'] } },
        phases: [phase('Checks', [step('c', cmd('c'), { suites: ['commit'] }), step('h', cmd('h', 'hold'))])],
      },
      hooks: { preCommit: { suite: 'commit' } },
    }));
    expect((await fx.vv(['validate', '--suite', 'commit'])).steps).toEqual(['c']);
    const holder = await startHolding(fx, 'h', ['validate']);

    const covered = await fx.vv(['validate', '--suite', 'commit']);
    const check = await fx.vv(['validate', '--check']);
    fx.flag('release', true);
    await holder.finished;

    expect(covered.exitCode, covered.output).toBe(0);
    expectVerdict(covered, 'PASSED', 'commit', { executed: 0, cached: 1 });
    expect(check.exitCode, check.output).toBe(2);
    expect(covered.output + check.output).not.toContain(WAITING);
  });

  it('--no-wait --yaml prints only the document, which says the lock is held', async () => {
    const fx = createFixture(HELD_STEP);
    const holder = await startHolding(fx, 'h', ['validate']);
    const run = await fx.vv(['validate', '--force', '--no-wait', '--yaml']);
    fx.flag('release', true);
    await holder.finished;

    expect(run.exitCode, run.output).toBe(3);
    expect(run.steps).toEqual([]);
    const document = yaml.parse(run.stdout.replaceAll(/^---$/gm, '')) as Record<string, unknown>;
    expect(document).toMatchObject({ passed: false, verdict: 'not-verified', exitCode: 3, notVerified: { reason: 'lock-held' } });
    expect(document).not.toHaveProperty('runId');
  });

  it.each<[string, (lock: string, holder: string) => void]>([
    ['goes stale', ageLock],
    ['is removed by hand', (lock, holder) => { rmSync(lock, { recursive: true }); rmSync(holder); }],
  ])('a run takes over the lock of a holder that died once it %s', async (_name, free) => {
    const fx = createFixture(HELD_STEP);
    const { lock, holder } = lockPathsOf(fx.dir);
    const first = await startHolding(fx, 'h', ['validate']);
    killHolder(holder);
    // Its step outlives it
    fx.flag('release', true);
    expect((await first.finished).exitCode).not.toBe(0);

    const second = startVv(fx.dir, ['validate']);
    await second.printed(WAITING);
    free(lock, holder);
    const run = await second.finished;

    expect(run.exitCode, run.output).toBe(0);
    expectVerdict(run, 'PASSED', 'default', { executed: 1, cached: 0 });
    expect(run.output).not.toContain('not recorded');
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['h']]);
  });

  it('a run whose stale lock was taken over records no pass, and leaves the lock to its new holder', async () => {
    const projectId = randomUUID();
    const fx = createTwoProjects({ concurrencyScope: 'project', projectId }, { lib: '.lib' });
    const { lock, holder } = lockPathsOf(fx.dir, projectId);
    const app = await startHolding(fx, 'app', ['validate'], { cwd: 'app' });
    ageLock(lock);
    const lib = startVv(fx.dir, ['validate'], { cwd: 'lib' });
    await waitUntil(() => existsSync(join(fx.markDir, 'held.lib')), 'the second run to take over');
    const held = readFileSync(holder, 'utf8');

    fx.flag('release', true);
    const first = await app.finished;
    expect(first.exitCode, first.output).toBe(0);
    expect(first.output).toContain('(passes not recorded: lock lost)');
    expect(readFileSync(holder, 'utf8') === held).toBe(true);
    const third = await fx.vv(['validate', '--no-wait'], { cwd: 'app' });
    expect(third.exitCode, third.output).toBe(3);

    fx.flag('release.lib', true);
    const second = await lib.finished;
    expect(second.exitCode, second.output).toBe(0);
    expect(second.output).not.toContain('not recorded');
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['lib']]);
    expect(existsSync(lock)).toBe(false);
  });

  it('two configs in one worktree do not wait for each other, and both records survive', async () => {
    const fx = createTwoProjects({ enabled: true });
    const app = await startHolding(fx, 'app', ['validate'], { cwd: 'app' });
    const lib = await fx.vv(['validate', '--no-wait'], { cwd: 'lib' });
    fx.flag('release', true);

    expect(lib.exitCode, lib.output).toBe(0);
    expect((await app.finished).exitCode).toBe(0);
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['lib'], ['app']]);
  });

  it('two configs that share a project lock do exclude each other', async () => {
    const fx = createTwoProjects({ concurrencyScope: 'project', projectId: randomUUID() });
    const app = await startHolding(fx, 'app', ['validate'], { cwd: 'app' });
    const lib = await fx.vv(['validate', '--no-wait'], { cwd: 'lib' });
    fx.flag('release', true);
    await app.finished;

    expect(lib.exitCode, lib.output).toBe(3);
    expect(lib.steps).toEqual([]);
  });

  it('linked worktrees do not wait for each other, and both records survive', async () => {
    const fx = createFixture(HELD_STEP);
    const linked = join(makeTempDir('vv-linked-'), 'tree');
    gitIn(fx.dir, 'worktree', 'add', '-q', '--detach', linked);
    const holder = await startHolding(fx, 'h', ['validate']);
    const other = await startVv(linked, ['validate', '--no-wait']).finished;
    fx.flag('release', true);

    expect(other.exitCode, other.output).toBe(0);
    expect((await holder.finished).exitCode).toBe(0);
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['h'], ['h']]);
  });

  it('a step that runs vv validate on its own tree waits out the timeout, then runs without the lock', async () => {
    const inner = ['node', JSON.stringify(getCliPath('vibe-validate')), 'validate --suite inner --wait-timeout 1'].join(' ');
    const fx = createFixture((cmd) => ({
      validation: {
        suites: { inner: { optIn: true }, default: {} },
        phases: [phase('Checks', [step('i', cmd('i'), { suites: ['inner'] }), step('outer', inner)])],
      },
      hooks: { preCommit: { suite: 'default' } },
    }));
    // Verbose shows what the inner run prints
    const run = await fx.vv(['validate', '--verbose']);

    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain(WAITING);
    expect(run.output).toMatch(/passes not recorded: ran without the lock: another run \(pid \d+\) still held it after 1s/);
    expect(run.steps).toEqual(['i']);
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['outer']]);
  });
});

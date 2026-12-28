/**
 * `vv validate` on the ledger, through the spawned CLI in real repositories:
 * what it runs, what it answers from recorded passes, and what it records.
 * The spec 3.3 scenarios live in spec-3-3.integration.test.ts; this file holds
 * the cases they do not reach.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  addSubmodule,
  breakSubmodule,
  createFixture,
  createPreCommitFixture,
  expectVerdict,
  markerSteps,
  NPM_PROJECT,
  onePhase,
  phase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  step,
  stepNamesOf,
  TWO_TIER_SUITES,
  writeFiles,
  type ConfigBuilder,
  type Fixture,
} from '../helpers/marker-fixture.js';

const OLD_NOTE_REF = 'refs/notes/vibe-validate/validate';

/** Steps c1 and c2 are the commit suite; d2 is outside it and needs nothing. */
const tieredConfig: ConfigBuilder = (cmd) => ({
  validation: {
    suites: TWO_TIER_SUITES,
    phases: [
      phase('Checks', [step('c1', cmd('c1'), { suites: ['commit'] }), step('c2', cmd('c2'), { suites: ['commit'] })]),
      phase('Later', [step('d2', cmd('d2'), { needs: [] })]),
    ],
  },
  hooks: { preCommit: { suite: 'commit' } },
});

function parseDocument(stdout: string): Record<string, any> {
  return yaml.parse(stdout.replaceAll(/^---$/gm, '')) as Record<string, any>;
}

/** What 0.20.x would have left on this tree: a note under the old ref, naming a run that passed or failed. */
function writeOldNote(fx: Fixture, tree: string, passed: boolean): void {
  const result = { passed, timestamp: '2026-01-01T00:00:00.000Z', treeHash: tree, summary: 'old', phases: [] };
  const run = { id: 'old', timestamp: result.timestamp, duration: 1, passed, branch: 'main', headCommit: 'abc', uncommittedChanges: false, result };
  fx.git('notes', `--ref=${OLD_NOTE_REF}`, 'add', '-f', '-m', yaml.stringify({ treeHash: tree, runs: [run] }), tree);
}

async function treeOf(fx: Fixture): Promise<string> {
  return parseDocument((await fx.vv(['state'])).stdout).treeHash as string;
}

afterAll(removeFixtures);

describe('vv validate on the ledger', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('runs only the requested suite, then only what it left uncovered, showing the rest as CACHED', async () => {
    const fx = createFixture(tieredConfig);

    const commit = await fx.vv(['validate', '--suite', 'commit']);
    expect(commit.steps, commit.output).toEqual(['c1', 'c2']);
    expectVerdict(commit, 'PASSED', 'commit', { executed: 2, cached: 0 });

    const rest = await fx.vv(['validate']);
    expect(rest.exitCode).toBe(0);
    expect(rest.steps, rest.output).toEqual(['d2']);
    expect(rest.output).toMatch(/c1\s+- CACHED \(run /);
    expect(rest.output).not.toMatch(/d2\s+- CACHED/);
    expectVerdict(rest, 'PASSED', 'default', { executed: 1, cached: 2 });
    // Only what ran is recorded
    expect(readLedgerRecords(fx.dir).map(stepNamesOf)).toEqual([['c1', 'c2'], ['d2']]);

    const full = await fx.vv(['validate']);
    expect(full.steps).toEqual([]);
    expectVerdict(full, 'PASSED', 'default', { executed: 0, cached: 3 });
  });

  it('runs a covered step again when an uncovered one needs it, and never calls it CACHED', async () => {
    const fx = createFixture(markerSteps([{ name: 'b' }, { name: 'o' }, { name: 't', mode: 'toggle', fields: { needs: ['b'] } }]));
    fx.flag('t.fail', true);
    await fx.vv(['validate']);
    fx.flag('t.fail', false);
    const second = await fx.vv(['validate']);
    expect(second.steps, second.output).toEqual(['b', 't']);
    expect(second.output).not.toMatch(/\bb\s+- CACHED/);
    expect(second.output).toMatch(/\bo\s+- CACHED/);
  });

  it('a step fail-fast stopped, and one never reached, run again and are never recorded as passed', async () => {
    const fx = createFixture((cmd) => ({
      validation: {
        phases: [
          phase('Checks', [step('slow', cmd('slow', 'slow')), step('bad', cmd('bad', 'toggle'))], { parallel: true }),
          phase('Later', [step('later', cmd('later'))]),
        ],
      },
    }));
    fx.flag('slow.slow', true);
    fx.flag('bad.fail', true);
    const red = await fx.vv(['validate']);
    expect(red.exitCode).toBe(1);
    expectVerdict(red, 'FAILED', 'default');
    const [record] = readLedgerRecords(fx.dir);
    const outcomes = Object.fromEntries((record.steps as Array<{ name: string; outcome: string }>).map((s) => [s.name, s.outcome]));
    expect(outcomes).toEqual({ slow: 'stopped', bad: 'failed' });

    fx.flag('slow.slow', false);
    fx.flag('bad.fail', false);
    const fixed = await fx.vv(['validate']);
    expect(fixed.exitCode, fixed.output).toBe(0);
    expect(fixed.steps.toSorted((a, b) => a.localeCompare(b))).toEqual(['bad', 'later', 'slow']);
  });

  it('a full hit runs no step and no dependency lock check, for validate and pre-commit', async () => {
    const fx = createPreCommitFixture((cmd) => {
      const { ci, ...settings } = preCommitSettings(cmd) as { ci: { dependencyLockCheck: object } };
      return { ...onePhase([step('p', cmd('p'))]), ...settings, ci: { dependencyLockCheck: { ...ci.dependencyLockCheck, runOn: 'validate' } } };
    });
    const miss = await fx.vv(['pre-commit']);
    expect(miss.exitCode, miss.output).toBe(0);
    expect(miss).toMatchObject({ steps: ['p'], deps: true });
    for (const command of ['pre-commit', 'validate']) {
      const hit = await fx.vv([command]);
      expect(hit.exitCode, hit.output).toBe(0);
      expect(hit).toMatchObject({ steps: [], deps: false });
      expectVerdict(hit, 'PASSED', 'default', { executed: 0, cached: 1 });
    }
    expect(readLedgerRecords(fx.dir)).toHaveLength(1);
  });

  it('a failed dependency lock check fails the run, executes and records nothing, and prints one YAML document', async () => {
    const fx = createFixture(
      (cmd) => ({
        ...onePhase([step('p', cmd('p'))]),
        ci: { dependencyLockCheck: { runOn: 'validate', packageManager: 'npm', command: cmd('vv-deps', 'fail').replaceAll('"', '') } },
      }),
      { files: NPM_PROJECT },
    );
    const run = await fx.vv(['validate', '--yaml']);
    expect(run.exitCode, run.output).toBe(1);
    expect(run).toMatchObject({ steps: [], deps: true });
    expect(parseDocument(run.stdout)).toMatchObject({ passed: false, failedStep: 'Dependency Lock Check' });
    expect(readLedgerRecords(fx.dir)).toEqual([]);

    const skipped = await fx.vv(['validate', '--yaml'], { env: { VV_SKIP_DEPENDENCY_CHECK: '1' } });
    expect(skipped).toMatchObject({ exitCode: 0, steps: ['p'], deps: false });
    expect(parseDocument(skipped.stdout)).toMatchObject({ passed: true, recording: { recorded: 'all' } });
    expect(skipped.stderr).toContain('(dependency lock check skipped)');
  });

  it('the first run on an unborn branch records and the second hits', async () => {
    const fx = createFixture(null, { git: false });
    fx.git('init', '-q', '-b', 'main');
    writeFiles(fx.dir, { 'vibe-validate.config.yaml': yaml.stringify(markerSteps([{ name: 'p' }])(fx.cmd)) });
    const first = await fx.vv(['validate']);
    expect(first.exitCode, first.output).toBe(0);
    expect(first.steps).toEqual(['p']);
    const second = await fx.vv(['validate']);
    expect(second.steps).toEqual([]);
    expectVerdict(second, 'PASSED', 'default', { executed: 0, cached: 1 });
  });

  it('outside a repository it runs every time and says nothing was recorded', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]), { git: false });
    for (let i = 0; i < 2; i++) {
      const run = await fx.vv(['validate']);
      expect(run.exitCode, run.output).toBe(0);
      expect(run.steps).toEqual(['p']);
      expect(run.output).toContain('not recorded: not a git repository');
    }
  });

  it('every command answers for the project from inside one of its submodules', async () => {
    const fx = createPreCommitFixture(markerSteps([{ name: 'p' }], { preCommit: true }));
    const tree = await treeOf(fx);
    addSubmodule(fx, 'lib');
    const inside = { cwd: 'lib' };
    expect(await fx.vv(['validate'], inside)).toMatchObject({ exitCode: 0, steps: ['p'] });
    expect(readLedgerRecords(fx.dir)).toHaveLength(1);
    expect(readLedgerRecords(fx.dir)[0]?.tree).not.toBe(tree);

    for (const args of [['validate'], ['validate', '--no-lock'], ['validate', '--check'], ['pre-commit']]) {
      const run = await fx.vv(args, inside);
      expect(run.exitCode, run.output).toBe(0);
      expectVerdict(run, 'PASSED', 'default', { executed: 0, cached: 1 });
    }
    expect(parseDocument((await fx.vv(['state'], inside)).stdout)).toMatchObject({ exists: true, passed: true });
  });

  it('runs the steps when the tree cannot be hashed, with and without the lock, and --check has no answer', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]));
    writeFileSync(join(fx.dir, '.git', 'index'), 'not an index');
    for (const args of [['validate'], ['validate', '--no-lock']]) {
      const run = await fx.vv(args);
      expect(run.exitCode, run.output).toBe(0);
      expect(run.steps).toEqual(['p']);
      expectVerdict(run, 'PASSED', 'default', { executed: 1, cached: 0 });
      expect(run.output).toContain('not recorded: the tree could not be hashed: ');
    }
    const check = await fx.vv(['validate', '--check', '--yaml']);
    expect(check.exitCode, check.output).toBe(2);
    expect(parseDocument(check.stdout)).toMatchObject({ passed: false, verdict: 'not-verified', checkExitCode: 2 });
  });

  it('names a broken submodule as what is wrong, not a missing repository', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]));
    addSubmodule(fx, 'lib');
    breakSubmodule(fx, 'lib');
    const run = await fx.vv(['validate']);
    expect(run.exitCode, run.output).toBe(0);
    // Git 2.54 names what lib/.git points to, git 2.56 lib/.git itself
    expect(run.output).toMatch(/\(not recorded: the tree could not be hashed: .*lib\//);
    const state = await fx.vv(['state']);
    expect(state.exitCode, state.output).toBe(1);
    expect(state.output).toMatch(/Failed to read validation state[\s\S]*lib\//);
  });

  it('a step that changes the tree costs its siblings their passes, not their failures', async () => {
    const steps = [{ name: 'ok' }, { name: 'bad', mode: 'toggle' }, { name: 'rewrite', mode: 'touch' }];
    const fx = createFixture((cmd) => ({
      validation: { failFast: false, phases: [phase('Checks', steps.map(({ name, mode }) => step(name, cmd(name, mode))))] },
    }), { files: { 'README.md': 'before\n' } });
    fx.flag('bad.fail', true);

    const run = await fx.vv(['validate']);
    expect(run.exitCode, run.output).toBe(1);
    expect(run.steps).toEqual(['ok', 'bad', 'rewrite']);
    expect(run.output).toContain('(not recorded: the tree changed during the run: README.md)');
    const records = readLedgerRecords(fx.dir);
    expect(records.map(stepNamesOf)).toEqual([['bad']]);
    expect(records[0].steps[0].outcome).toBe('failed');
  });

  it('a vv run in another repository, started by a step, records there as usual', async () => {
    const inner = createFixture(markerSteps([{ name: 'inner' }]));
    const script = `const { status } = require('node:child_process').spawnSync(process.execPath, ${JSON.stringify([getCliPath('vibe-validate'), 'validate'])}, { cwd: ${JSON.stringify(inner.dir)}, stdio: 'inherit' });
process.exit(status ?? 1);
`;
    const outer = createFixture(() => onePhase([step('outer', 'node inner.cjs')]), { files: { 'inner.cjs': script } });

    const run = await outer.vv(['validate']);
    expect(run.exitCode, run.output).toBe(0);
    expect(readLedgerRecords(outer.dir).map(stepNamesOf)).toEqual([['outer']]);
    expect(readLedgerRecords(inner.dir).map(stepNamesOf)).toEqual([['inner']]);
    expectVerdict(await inner.vv(['validate']), 'PASSED', 'default', { executed: 0, cached: 1 });
  });

  it('vv run stores no pass for a nested vv: its answer depends on more than the tree', async () => {
    const vv = `node ${JSON.stringify(getCliPath('vibe-validate'))}`;
    const fx = createPreCommitFixture(markerSteps([{ name: 'p' }], { preCommit: true }), {
      'package.json': JSON.stringify({ name: 'nested', scripts: { validate: `${vv} validate` } }),
    });
    for (const command of [`${vv} validate`, `${vv} validate --check`, `${vv} pre-commit`, `${vv} state`, `${vv} sync-check`, 'npm run validate']) {
      const run = await fx.vv(['run', command]);
      expect(run.exitCode, run.output).toBe(0);
      expect(fx.git('for-each-ref', 'refs/notes/vibe-validate/run'), command).toBe('');
    }
    // An ordinary command is stored
    await fx.vv(['run', 'node --version']);
    expect(fx.git('for-each-ref', 'refs/notes/vibe-validate/run')).not.toBe('');
  });

  it('--force runs every step of the suite on a covered tree and records the run', async () => {
    const fx = createFixture(tieredConfig);
    await fx.vv(['validate', '--suite', 'commit']);
    const forced = await fx.vv(['validate', '--suite', 'commit', '--force']);
    expect(forced.steps).toEqual(['c1', 'c2']);
    expectVerdict(forced, 'PASSED', 'commit', { executed: 2, cached: 0 });
    expect(readLedgerRecords(fx.dir).map((record) => record.request.flags)).toEqual([[], ['--force']]);
  });

  it('--retry-failed on a covered tree says there is nothing to retry', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]));
    await fx.vv(['validate', '--retry-failed']);
    const retry = await fx.vv(['validate', '--retry-failed']);
    expect(retry.steps).toEqual([]);
    expect(retry.output).toContain('(nothing to retry)');
  });

  it('records a run from a subdirectory of a project whose config is below the top level', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]), { configPath: join('app', 'vibe-validate.config.yaml'), files: { 'app/src/a.txt': 'a\n' } });
    expect((await fx.vv(['validate'], { cwd: join('app', 'src') })).steps).toEqual(['p']);
    expect((await fx.vv(['validate'], { cwd: 'app' })).steps).toEqual([]);
  });

  it('an old 0.20 note answers nothing, passed or failed', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]));
    const tree = await treeOf(fx);
    for (const passed of [true, false]) {
      writeOldNote(fx, tree, passed);
      expect((await fx.vv(['validate', '--check'])).exitCode, `passed: ${passed}`).toBe(2);
      expect(parseDocument((await fx.vv(['state'])).stdout), `passed: ${passed}`).toEqual({ exists: false, treeHash: tree });
    }

    const run = await fx.vv(['validate']);
    expect(run.steps).toEqual(['p']);
    expect((await fx.vv(['validate', '--check'])).exitCode).toBe(0);
    expect(parseDocument((await fx.vv(['state'])).stdout)).toMatchObject({ exists: true, passed: true, treeHash: tree });
  });
});

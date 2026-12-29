/**
 * `vv pre-commit` and suites, through the spawned CLI in real repositories:
 * which suite runs, what it says about the steps outside it, and that a covered
 * tree answers at once without skipping a gate. Spec 3.3 #5 is in
 * spec-3-3.integration.test.ts.
 */

import { afterAll, describe, expect, it } from 'vitest';

import {
  addSubmodule,
  breakSubmodule,
  createPreCommitFixture,
  expectVerdict,
  phase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  startHolding,
  step,
  TWO_TIER_SUITES,
  writeFiles,
  type ConfigBuilder,
} from '../helpers/marker-fixture.js';

/** `c` is the commit suite; `d`, in a later phase, runs only in the default one. `hook` adds pre-commit settings. */
function tiers(modes: { c?: string; d?: string } = {}, hook: (cmd: Parameters<ConfigBuilder>[0]) => Record<string, unknown> = () => ({})): ConfigBuilder {
  return (cmd) => {
    const settings = preCommitSettings(cmd, 'commit') as { hooks: { preCommit: object } };
    return {
      validation: {
        suites: TWO_TIER_SUITES,
        phases: [phase('Checks', [step('c', cmd('c', modes.c), { suites: ['commit'] })]), phase('Later', [step('d', cmd('d', modes.d), { needs: [] })])],
      },
      ...settings,
      hooks: { preCommit: { ...settings.hooks.preCommit, ...hook(cmd) } },
    };
  };
}

/** A secret scan that is a marker step, so that it shows in what ran. */
function scanWith(mode: string): (cmd: Parameters<ConfigBuilder>[0]) => Record<string, unknown> {
  return (cmd) => ({ secretScanning: { enabled: true, scanCommand: cmd('scan', mode).replaceAll('"', '') } });
}

const SAFE = 'Safe to commit.';
const OUTSIDE = '1 step outside suite commit was not part of this check';

afterAll(removeFixtures);

describe.concurrent('vv pre-commit and suites', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('runs the suite the config names, says what it left out, and --suite overrides it', async () => {
    const fx = createPreCommitFixture(tiers());

    const configured = await fx.vv(['pre-commit']);
    expect(configured.exitCode, configured.output).toBe(0);
    expect(configured).toMatchObject({ steps: ['c'], deps: true });
    expectVerdict(configured, 'PASSED', 'commit', { executed: 1, cached: 0 });
    expect(configured.stdout).toContain(OUTSIDE);
    expect(configured.stdout).toContain(SAFE);

    const covered = await fx.vv(['pre-commit']);
    expect(covered.exitCode, covered.output).toBe(0);
    expect(covered).toMatchObject({ steps: [], deps: false });
    expect(covered.stdout).toContain(OUTSIDE);
    expect(readLedgerRecords(fx.dir)).toHaveLength(1);

    const everything = await fx.vv(['pre-commit', '--suite', 'default']);
    expect(everything.exitCode, everything.output).toBe(0);
    expect(everything.steps).toEqual(['d']);
    expectVerdict(everything, 'PASSED', 'default', { executed: 1, cached: 1 });
    expect(everything.output).not.toContain('not part of this check');
    expect(everything.stdout).toContain(SAFE);
  });

  it('says on validate how many steps the suite left out, whether they ran or were recorded', async () => {
    const fx = createPreCommitFixture(tiers());
    const outside = '1 step outside suite commit was not part of this run';

    const executed = await fx.vv(['validate', '--suite', 'commit']);
    expect(executed, executed.output).toMatchObject({ exitCode: 0, steps: ['c'] });
    expect(executed.stdout).toContain(outside);

    const recorded = await fx.vv(['validate', '--suite', 'commit', '--yaml']);
    expect(recorded, recorded.output).toMatchObject({ exitCode: 0, steps: [] });
    expect(recorded.stdout).not.toContain(outside);
    expect(recorded.output).toContain(outside);

    const everything = await fx.vv(['validate']);
    expect(everything, everything.output).toMatchObject({ exitCode: 0, steps: ['d'] });
    expect(everything.output).not.toContain('outside suite');
  });

  it('does not call a commit safe that another suite, or files the commit leaves out, passed for', async () => {
    const fx = createPreCommitFixture((cmd) => ({
      ...tiers()(cmd),
      validation: {
        suites: { ...TWO_TIER_SUITES, docs: { optIn: true } },
        phases: [phase('Checks', [step('c', cmd('c'), { suites: ['commit'] }), step('links', cmd('links'), { suites: ['docs'] }), step('d', cmd('d'))])],
      },
    }), { 'a.txt': 'a\n', 'b.txt': 'b\n' });

    const docs = await fx.vv(['pre-commit', '--suite', 'docs']);
    expect(docs, docs.output).toMatchObject({ exitCode: 0, steps: ['links'] });
    expect(docs.stdout).toMatch(/A commit also needs suite commit: \S+ validate --suite commit$/m);
    expect(docs.stdout).not.toContain(SAFE);

    writeFiles(fx.dir, { 'a.txt': 'changed\n', 'b.txt': 'changed\n', 'new.txt': 'new\n' });
    fx.git('add', 'b.txt');
    const unstaged = await fx.vv(['pre-commit']);
    expect(unstaged, unstaged.output).toMatchObject({ exitCode: 0, steps: ['c'] });
    expect(unstaged.stdout).toMatch(/The checks tested changes that are not staged, so the commit will not contain them: a\.txt$/m);
    expect(unstaged.stdout).toMatch(/could see untracked files, but the commit will not contain them\. Add them if it needs them: new\.txt$/m);
    expect(unstaged.stdout).not.toContain(SAFE);
  });

  it('does not call a commit safe that leaves out hidden edits, or changes in a submodule', async () => {
    const fx = createPreCommitFixture(tiers(), { 'a.txt': 'a\n' });
    addSubmodule(fx, 'lib');
    writeFiles(fx.dir, { 'lib/new.txt': 'new\n' });
    const submodule = await fx.vv(['pre-commit']);
    expect(submodule, submodule.output).toMatchObject({ exitCode: 0, steps: ['c'] });
    expect(submodule.stdout).toMatch(/The checks saw changes in submodules that the commit will not contain: lib$/m);
    expect(submodule.stdout).not.toContain(SAFE);

    fx.git('update-index', '--assume-unchanged', 'a.txt');
    writeFiles(fx.dir, { 'a.txt': 'hidden\n' });
    fx.git('-C', 'lib', 'clean', '-fdq');
    const hidden = await fx.vv(['pre-commit']);
    expect(hidden, hidden.output).toMatchObject({ exitCode: 0, steps: ['c'] });
    expect(hidden.stdout).toContain('The commit differs from what was checked');
    expect(hidden.stdout).not.toContain(SAFE);

    // The checks passed, so git failing to compare must not fail the commit
    fx.git('config', 'submodule.lib.ignore', 'all');
    breakSubmodule(fx, 'lib');
    const broken = await fx.vv(['pre-commit']);
    expect(broken, broken.output).toMatchObject({ exitCode: 0 });
    expect(broken.stdout).toContain('The commit could not be compared with what was checked');
    expect(broken.stdout).not.toContain(SAFE);
  });

  it('runs a failed commit step again every time, and advises commands for the commit suite', async () => {
    const fx = createPreCommitFixture(tiers({ c: 'toggle' }));
    fx.flag('c.fail', true);
    for (let i = 0; i < 2; i++) {
      const red = await fx.vv(['pre-commit']);
      expect(red.exitCode, red.output).toBe(1);
      expect(red.steps).toEqual(['c']);
      expectVerdict(red, 'FAILED', 'commit');
      expect(red.stderr).toContain('Pre-commit checks failed (suite commit)');
      expect(red.stderr).toMatch(/View error details:.* state --suite commit$/m);
    }
    fx.flag('c.fail', false);
    expect(await fx.vv(['pre-commit'])).toMatchObject({ exitCode: 0, steps: ['c'] });
  });

  it('answers a covered commit suite while another run holds the lock', async () => {
    const fx = createPreCommitFixture(tiers({ d: 'hold' }));
    await fx.vv(['validate', '--suite', 'commit']);
    const holder = await startHolding(fx, 'd', ['validate']);
    const run = await fx.vv(['pre-commit']);
    fx.flag('release', true);
    await holder.finished;

    expect(run.exitCode, run.output).toBe(0);
    expect(run).toMatchObject({ steps: [], deps: false });
    expectVerdict(run, 'PASSED', 'commit', { executed: 0, cached: 1 });
    expect(run.output).not.toContain('Waiting for running validation');
  });

  it('every gate still refuses the commit on a covered tree', async () => {
    const fx = createPreCommitFixture(
      tiers({}, (cmd) => ({ ...scanWith('toggle')(cmd), baseBranchSync: 'block' })),
      { 'a.txt': 'committed\n' },
    );
    fx.git('remote', 'add', 'origin', fx.dir);
    fx.git('branch', 'feature');
    await fx.vv(['validate', '--suite', 'commit']);
    expect(await fx.vv(['pre-commit'])).toMatchObject({ exitCode: 0, steps: ['scan'] });

    fx.flag('scan.fail', true);
    const leaked = await fx.vv(['pre-commit']);
    expect(leaked, leaked.output).toMatchObject({ exitCode: 1, steps: ['scan'] });

    // The same tree, one commit behind origin/main; the guard comes before the scan
    fx.git('commit', '-q', '--allow-empty', '-m', 'ahead');
    fx.git('symbolic-ref', 'HEAD', 'refs/heads/feature');
    const behind = await fx.vv(['pre-commit']);
    expect(behind, behind.output).toMatchObject({ exitCode: 1, steps: [] });
    expect(behind.stderr).toContain('Branch is behind origin/main');

    // Half staged, with the working tree back to the covered content; checked before the guard
    writeFiles(fx.dir, { 'a.txt': 'staged\n' });
    fx.git('add', 'a.txt');
    writeFiles(fx.dir, { 'a.txt': 'committed\n' });
    expect((await fx.vv(['validate', '--check', '--suite', 'commit'])).exitCode).toBe(0);
    const half = await fx.vv(['pre-commit']);
    expect(half, half.output).toMatchObject({ exitCode: 1, steps: [] });
    expect(half.stderr).toContain('Partially staged files detected');
    writeFiles(fx.dir, { 'b $(c).txt': 'staged\n' });
    fx.git('add', 'b $(c).txt');
    writeFiles(fx.dir, { 'b $(c).txt': 'not staged\n' });
    expect((await fx.vv(['pre-commit'])).stderr).toContain("git add -- a.txt 'b $(c).txt'\n");

    for (const refused of [leaked, behind, half]) expect(refused.output).not.toContain('Running validation');
  });

  it('validates the tree a gate left behind, not the covered one it started with', async () => {
    const fx = createPreCommitFixture(tiers({}, scanWith('touch')), { 'README.md': 'original\n' });
    await fx.vv(['validate', '--suite', 'commit']);
    const run = await fx.vv(['pre-commit']);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.steps).toEqual(['scan', 'c']);
    expect(run.stdout).toMatch(/The checks tested changes that are not staged, so the commit will not contain them: README\.md$/m);
    expect(run.stdout).not.toContain(SAFE);
    expect(new Set(readLedgerRecords(fx.dir).map(({ tree }) => tree as string)).size).toBe(2);
  });

  it('records no pass when a commit step changes the tree, and does not block the commit', async () => {
    const fx = createPreCommitFixture(tiers({ c: 'touch' }), { 'README.md': 'original\n' });
    const run = await fx.vv(['pre-commit']);
    expect(run.exitCode, run.output).toBe(0);
    expectVerdict(run, 'PASSED', 'commit', { executed: 1, cached: 0 });
    expect(run.output).toContain('(not recorded: the tree changed during the run: README.md)');
    expect(run.stdout).toContain('Files changed during the run, so what is staged is not what passed. Stage them and run again: README.md');
    expect(run.stdout).not.toContain(SAFE);
    expect(readLedgerRecords(fx.dir)).toEqual([]);
  });
});

/**
 * The ledger holds verdicts, not files such as `dist/`, which git ignores. A
 * step that runs must therefore find the build output of the content it is
 * judged on, whatever tree or worktree was built last.
 */

import { join, relative } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  createFixture,
  createPreCommitFixture,
  expectVerdict,
  makeTempDir,
  phase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  SCENARIO_TIMEOUT_MS,
  step,
  stepNamesOf,
  writeFiles,
  type Fixture,
} from '../helpers/marker-fixture.js';

const FILES = {
  '.gitignore': 'dist/\n',
  'src.txt': 'bad\n',
  'build.cjs': "const fs = require('node:fs'); fs.mkdirSync('dist', { recursive: true }); fs.copyFileSync('src.txt', 'dist/out.txt');\n",
  'test.cjs': "process.exit(require('node:fs').readFileSync('dist/out.txt', 'utf8').includes('good') ? 0 : 1);\n",
};

const ALL = ['lint', 'build', 'test'];

/** `lint`, then `build` writes dist/, then `test` reads it. `fields` are added to the steps of that name. */
function createBuiltFixture(fields: Partial<Record<'lint' | 'build' | 'test', Record<string, unknown>>> = {}, validation: Record<string, unknown> = {}): Fixture {
  return createPreCommitFixture((cmd) => ({
    validation: {
      ...validation,
      phases: [
        phase('Build', [
          step('lint', cmd('lint', 'toggle'), fields.lint),
          step('build', `${cmd('build', 'toggle')} && node build.cjs`, fields.build),
        ]),
        phase('Test', [step('test', `${cmd('test', 'toggle')} && node test.cjs`, fields.test)]),
      ],
    },
    ...preCommitSettings(cmd, validation.suites ? 'commit' : undefined),
  }), FILES);
}

/** `commit` selects the test but not the build it reads, and `compile` only the build. */
function createSuitesFixture(build: Record<string, unknown> = {}): Fixture {
  return createBuiltFixture(
    { lint: { suites: ['commit'] }, build: { suites: ['compile'], ...build }, test: { suites: ['commit'] } },
    { suites: { commit: {}, compile: {}, default: { includes: ['commit', 'compile'] } } },
  );
}

/** Run on the content that fails, then on content that passes, and leave the first one in place again. */
async function buildAnotherTree(fx: Fixture, command: string): Promise<void> {
  expect(await fx.vv([command])).toMatchObject({ exitCode: 1, steps: ['lint', 'build', 'test'] });
  writeFiles(fx.dir, { 'src.txt': 'good\n' });
  fx.git('add', '-A');
  expect(await fx.vv([command])).toMatchObject({ exitCode: 0, steps: ['lint', 'build', 'test'] });
  writeFiles(fx.dir, { 'src.txt': 'bad\n' });
  fx.git('add', '-A');
}

const COMMIT = ['validate', '--suite', 'commit'];

/** The commit suite passes on build output of other content, and its passes count for itself. */
async function passCommitOnOldBuild(fx: Fixture): Promise<void> {
  writeFiles(fx.dir, { 'dist/out.txt': 'good\n' });
  const first = await fx.vv(COMMIT);
  expect(first, first.output).toMatchObject({ exitCode: 0, steps: ['lint', 'test'] });
  expect(await fx.vv(COMMIT)).toMatchObject({ exitCode: 0, steps: [] });
}

async function expectAllRunAndFail(fx: Fixture): Promise<void> {
  const run = await fx.vv(['validate']);
  expect(run, run.output).toMatchObject({ exitCode: 1, steps: ALL });
}

async function expectPassThenCached(fx: Fixture): Promise<void> {
  writeFiles(fx.dir, { 'src.txt': 'good\n' });
  expect(await fx.vv(['validate'])).toMatchObject({ exitCode: 0, steps: ALL });
  expect(await fx.vv(['validate'])).toMatchObject({ exitCode: 0, steps: [] });
}

afterAll(removeFixtures);

describe.concurrent('build output of another tree', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each([
    ['pre-commit', ['pre-commit']],
    ['validate', ['validate']],
    ['validate --retry-failed', ['validate', '--retry-failed']],
  ])('%s builds again before a step that does not say what it needs', async (_name, args) => {
    const fx = createBuiltFixture();
    await buildAnotherTree(fx, args[0]);

    const back = await fx.vv(args);
    expect(back, back.output).toMatchObject({ exitCode: 1, steps: ['lint', 'build', 'test'] });
    expect(back.output).not.toContain('Safe to commit.');
    expect(back.output).toContain('run again, because a later step may read their output: lint, build (to keep what is not needed cached, declare needs on: build, test)');
    expect((await fx.vv(['validate', '--check'])).exitCode).toBe(1);
    const failing = readLedgerRecords(fx.dir).filter(({ steps }) => steps.some(({ outcome }: { outcome: string }) => outcome === 'failed'));
    expect(failing).toHaveLength(2);
  });

  it('a new worktree at the same tree builds before it tests', async () => {
    const fx = createBuiltFixture();
    writeFiles(fx.dir, { 'src.txt': 'good\n' });
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'good');
    fx.flag('test.fail', true);
    expect((await fx.vv(['validate'])).exitCode).toBe(1);
    fx.flag('test.fail', false);

    const worktree = join(makeTempDir('vv-worktree-'), 'wt');
    fx.git('worktree', 'add', '-q', worktree, '-b', 'other');
    const run = await fx.vv(['validate'], { cwd: relative(fx.dir, worktree) });
    expect(run, run.output).toMatchObject({ exitCode: 0, steps: ['lint', 'build', 'test'] });
  });

  it.each([
    ['needs: [build] runs the build again, and nothing else', { build: { needs: [] }, test: { needs: ['build'] } }, ['build', 'test'], 1],
    ['needs: [] runs alone', { test: { needs: [] } }, ['test'], 0],
    ['a needed step that does not say what it needs brings the steps before it', { test: { needs: ['build'] } }, ALL, 1],
  ])('%s', async (_name, fields, steps, exitCode) => {
    const fx = createBuiltFixture(fields);
    await buildAnotherTree(fx, 'validate');
    const back = await fx.vv(['validate']);
    expect(back, back.output).toMatchObject({ exitCode, steps });
    expectVerdict(back, exitCode === 0 ? 'PASSED' : 'FAILED', 'default', { executed: steps.length, cached: 3 - steps.length });
  });

  it('a pass after a failed build does not count once the build works', async () => {
    const fx = createBuiltFixture({}, { failFast: false });
    await buildAnotherTree(fx, 'validate');
    writeFiles(fx.dir, { 'src.txt': 'bad again\n' });
    fx.flag('build.fail', true);
    const broken = await fx.vv(['validate']);
    expect(broken, broken.output).toMatchObject({ exitCode: 1, steps: ALL });
    expect(broken.output).toContain('(passes not recorded, because an earlier step did not pass: test)');
    const recorded = readLedgerRecords(fx.dir).find(({ steps }) => steps.some((entry: { name: string; outcome: string }) => entry.name === 'build' && entry.outcome === 'failed'));
    expect(stepNamesOf(recorded)).toEqual(['lint', 'build']);

    fx.flag('build.fail', false);
    await expectAllRunAndFail(fx);
  });

  it('does not run a step after the build it needs failed, also without failFast', async () => {
    const fx = createBuiltFixture({ test: { needs: ['build'] } }, { failFast: false });
    fx.flag('build.fail', true);
    const run = await fx.vv(['validate']);
    expect(run, run.output).toMatchObject({ exitCode: 1, steps: ['lint', 'build'] });
    expect(run.output).toContain('NOT RUN (needs build failed)');
  });

  it('a pass from a suite without the build counts only there', async () => {
    const fx = createSuitesFixture();
    await buildAnotherTree(fx, 'validate');
    writeFiles(fx.dir, { 'src.txt': 'bad again\n' });
    await passCommitOnOldBuild(fx);
    await expectAllRunAndFail(fx);
  });

  it('nor does it count elsewhere when the build passed in a suite of its own', async () => {
    const fx = createSuitesFixture();
    await passCommitOnOldBuild(fx);
    expect(await fx.vv(['validate', '--suite', 'compile'])).toMatchObject({ exitCode: 0, steps: ['build'] });

    const check = await fx.vv(['validate', '--check']);
    expect(check.exitCode, check.output).toBe(2);
    expect(check.output).toContain('passed only in a run without build: test');
    expect(await fx.vv(COMMIT)).toMatchObject({ exitCode: 0, steps: [] });
    await expectAllRunAndFail(fx);
  });

  it('nor when the suite left out a build that may fail', async () => {
    const fx = createSuitesFixture({ continueOnError: true });
    await passCommitOnOldBuild(fx);
    await expectAllRunAndFail(fx);
    await expectPassThenCached(fx);
  });

  it('a build step that is itself a validate builds, also when its suite has passed before', async () => {
    const fx = createFixture((cmd) => ({
      validation: {
        suites: { compile: { optIn: true }, default: {} },
        phases: [
          phase('Compile', [step('compile', `${cmd('compile')} && node build.cjs`, { suites: ['compile'] })]),
          phase('Build', [step('build', `node ${JSON.stringify(getCliPath('vibe-validate'))} validate --suite compile --no-lock`)]),
          phase('Test', [step('test', `${cmd('test')} && node test.cjs`)]),
        ],
      },
      hooks: { preCommit: { suite: 'default' } },
    }), { files: FILES });
    const compile = ['validate', '--suite', 'compile'];
    expect((await fx.vv(compile)).exitCode).toBe(0);
    writeFiles(fx.dir, { 'dist/out.txt': 'good\n' });

    const run = await fx.vv(['validate']);
    expect(run, run.output).toMatchObject({ exitCode: 1, steps: ['compile', 'test'] });
    expect(await fx.vv(compile)).toMatchObject({ exitCode: 0, steps: [] });
  });

  it('a step that may fail does not keep later steps from being cached', async () => {
    const fx = createBuiltFixture({ lint: { continueOnError: true } }, { failFast: false });
    fx.flag('lint.fail', true);
    await expectPassThenCached(fx);
  });

  it.each([
    ['none when they say what they need', { build: { needs: [] }, test: { needs: ['build'] } }, ['lint']],
    ['those that do not say what they need', { test: { needs: [] } }, ['lint', 'build']],
    ['those that need one of these', { test: { needs: ['build'] } }, ALL],
    ['all when none says what it needs', {}, ALL],
  ])('of the steps after one that failed run again: %s', async (_name, fields, steps) => {
    const fx = createBuiltFixture(fields, { failFast: false });
    writeFiles(fx.dir, { 'src.txt': 'good\n' });
    expect(await fx.vv(['validate'])).toMatchObject({ exitCode: 0, steps: ALL });
    fx.flag('lint.fail', true);
    expect(await fx.vv(['validate', '--force'])).toMatchObject({ exitCode: 1, steps: ALL });
    fx.flag('lint.fail', false);

    const run = await fx.vv(['validate']);
    expect(run, run.output).toMatchObject({ exitCode: 0, steps });
    expect(run.output.includes('run again, because they may read the output of a step without a pass: build')).toBe(steps.length > 1);
    expectVerdict(run, 'PASSED', 'default', { executed: steps.length, cached: 3 - steps.length });
    expect(await fx.vv(['validate'])).toMatchObject({ exitCode: 0, steps: [] });
  });
});

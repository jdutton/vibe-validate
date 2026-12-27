/**
 * Spec 3.3 acceptance scenarios for vv 0.21 (suites and the ledger), written red-first.
 *
 * Each scenario runs its CLI sequence ONCE in a `beforeAll` (outside any `it.fails`), so a
 * setup error (missing dist, broken fixture, spawn failure) fails the suite instead of passing
 * as an expected failure. The tests then only assert on the captured results:
 *
 * - `control:` a plain `it` pinning today's (pre-0.21) behaviour for the scenario: its exit
 *   code where that stays stable until the flipping task, otherwise the absence of the
 *   fragment the spec requires.
 * - `spec:` an `it.fails` asserting the spec's behaviour.
 *
 * The task named in each describe flips the pair: it deletes the control and turns the
 * `it.fails` into a plain `it` in the same commit. A task that makes a pair change earlier
 * flips it instead. Items #4, #8 and #10 belong to Task 10 and are not here.
 *
 * Steps are a marker script outside the repository that appends the step name to a log,
 * so "what executed" is read from side effects rather than from display text.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { executeGitCommand } from '@vibe-validate/git';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { cliBinPath, getCliPath } from '../helpers/cli-execution-helpers.js';
import { executeCommandWithSeparateStreams } from '../helpers/test-command-runner.js';

const LEDGER_REF = 'refs/vibe-validate/ledger';
const CONFIG_FILE = 'vibe-validate.config.yaml';
const RUN_TIMEOUT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 90_000;
const DEPS_MARKER = 'vv-deps';

const TREE_CHANGED = 'not recorded: the tree changed during the run';
const SUBMODULE_UNKNOWN = 'not recorded: submodule state unknown';
const RAN_UNLOCKED = 'passes not recorded: ran without the lock';
const WRITE_FAILED = 'not recorded: write-failed';
const RECORDED_FAILURE = 'recorded failure in run';

/**
 * Marker script. Modes: pass, fail, toggle (fails while <name>.fail exists), slow (sleeps 5 s
 * while <name>.slow exists), sleep <ms>, kill (SIGKILLs itself while <name>.kill exists),
 * touch (rewrites the tracked README.md), hold (first invocation only: waits for `release`).
 */
const MARKER_SCRIPT = String.raw`const fs = require('node:fs');
const path = require('node:path');
const [name, mode = 'pass', arg] = process.argv.slice(2);
const has = (suffix) => fs.existsSync(path.join(__dirname, name + '.' + suffix));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const fail = () => { console.error('Error: ' + name + ' failed (spec 3.3 fixture)'); process.exit(1); };
fs.appendFileSync(path.join(__dirname, 'runs.log'), name + '\n');
if (mode === 'fail') fail();
if (mode === 'toggle' && has('fail')) fail();
if (mode === 'slow' && has('slow')) sleep(5000);
if (mode === 'sleep') sleep(Number(arg));
if (mode === 'kill' && has('kill')) process.kill(process.pid, 'SIGKILL');
if (mode === 'touch') fs.writeFileSync('README.md', 'changed ' + Date.now() + '\n');
if (mode === 'hold') {
  const held = path.join(__dirname, 'held');
  if (!fs.existsSync(held)) {
    fs.writeFileSync(held, '');
    const end = Date.now() + 30000;
    while (Date.now() < end && !fs.existsSync(path.join(__dirname, 'release'))) sleep(100);
  }
}
`;

/** Environment keys removed from every spawned vv so the host (CI, a git hook, npm) cannot steer it. */
const SCRUBBED_ENV = [
  'CI',
  'npm_config_suite',
  'NODE_OPTIONS',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
];

type Cmd = (name: string, mode?: string, arg?: string) => string;
type ConfigBuilder = (cmd: Cmd) => Record<string, unknown>;

interface VvRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  /** Step names the marker logged during this invocation, in order (dependency check excluded). */
  steps: string[];
  /** Whether the dependency lock check command ran during this invocation. */
  deps: boolean;
}

interface VvOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** A preload script that fakes the runtime the vv process reports (via NODE_OPTIONS --require). */
  preload?: string;
}

interface Fixture {
  dir: string;
  markDir: string;
  cmd: Cmd;
  vv(args: string[], options?: VvOptions): Promise<VvRun>;
  flag(name: string, on: boolean): void;
  git(...args: string[]): string;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(normalizedTmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitIn(dir: string, ...args: string[]): string {
  return executeGitCommand(['-C', dir, ...args], { suppressStderr: true, scrubGitEnv: true }).stdout;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(dir, relPath);
    mkdirSyncReal(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function initRepo(dir: string, files: Record<string, string>): void {
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.email', 'spec@example.com');
  gitIn(dir, 'config', 'user.name', 'Spec');
  writeFiles(dir, files);
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'init');
}

function vvEnv(options: VvOptions): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('VV_')) env[key] = undefined;
  }
  for (const key of SCRUBBED_ENV) env[key] = undefined;
  if (options.preload) env.NODE_OPTIONS = `--require ${JSON.stringify(options.preload)}`;
  return { ...env, ...options.env };
}

function takeMarkerLines(markDir: string): string[] {
  const logPath = join(markDir, 'runs.log');
  if (!existsSync(logPath)) return [];
  const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  rmSync(logPath, { force: true });
  return lines;
}

async function spawnVv(fixtureDir: string, args: string[], options: VvOptions = {}) {
  return executeCommandWithSeparateStreams(getCliPath('vibe-validate'), args, {
    cwd: options.cwd ? join(fixtureDir, options.cwd) : fixtureDir,
    env: vvEnv(options),
    timeout: RUN_TIMEOUT_MS,
  });
}

/**
 * Create a fixture: a marker directory, and (unless `git: false`) a git repository whose
 * committed config is built by `build`. `extraFiles` are committed beside it.
 */
function createFixture(
  build: ConfigBuilder | null,
  opts: { files?: Record<string, string>; git?: boolean; configPath?: string } = {},
): Fixture {
  const dir = makeTempDir('vv-spec33-');
  const markDir = makeTempDir('vv-spec33-mark-');
  writeFileSync(join(markDir, 'mark.cjs'), MARKER_SCRIPT);
  const markScript = JSON.stringify(join(markDir, 'mark.cjs'));
  const cmd: Cmd = (name, mode = 'pass', arg) => ['node', markScript, name, mode, arg].filter(Boolean).join(' ');
  const files = { ...opts.files };
  if (build) files[opts.configPath ?? CONFIG_FILE] = yaml.stringify(build(cmd));
  if (opts.git === false) {
    writeFiles(dir, files);
  } else {
    initRepo(dir, files);
  }
  return {
    dir,
    markDir,
    cmd,
    git: (...args) => gitIn(dir, ...args),
    flag(name, on) {
      const flagPath = join(markDir, name);
      if (on) writeFileSync(flagPath, '');
      else rmSync(flagPath, { force: true });
    },
    async vv(args, options = {}) {
      const result = await spawnVv(dir, args, options);
      const lines = takeMarkerLines(markDir);
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        output: result.stdout + result.stderr,
        steps: lines.filter((line) => line !== DEPS_MARKER),
        deps: lines.includes(DEPS_MARKER),
      };
    },
  };
}

function step(name: string, command: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, command, ...extra };
}

function phase(name: string, steps: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  return { name, ...extra, steps };
}

/** A single-phase config, valid on main. */
function onePhase(steps: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  return { validation: { phases: [phase('Checks', steps)] }, ...extra };
}

/** Pre-commit settings that keep the hook offline and make the dependency lock check observable. */
function preCommitSettings(cmd: Cmd, suite?: string): Record<string, unknown> {
  return {
    hooks: {
      preCommit: {
        ...(suite ? { suite } : {}),
        baseBranchSync: 'off',
        trackingBranchSync: 'off',
        secretScanning: { enabled: false },
      },
    },
    // vv runs this command without a shell, so the script path is passed unquoted.
    ci: { dependencyLockCheck: { packageManager: 'npm', command: cmd(DEPS_MARKER).replaceAll('"', '') } },
  };
}

/** A fixture for `vv pre-commit`: the dependency lock check needs a lock file to reach its command. */
function createPreCommitFixture(build: ConfigBuilder, files: Record<string, string> = {}): Fixture {
  return createFixture(build, { files: { 'package-lock.json': '{}\n', ...files } });
}

/** Two tiers: steps tagged `commit`, the rest untagged (default includes commit). */
const TWO_TIER_SUITES = { commit: {}, default: { includes: ['commit'] } };

interface StepSpec {
  name: string;
  mode?: string;
  arg?: string;
  fields?: Record<string, unknown>;
}

/** A single-phase config of marker steps; `extra` adds top-level keys, `preCommit` adds the hook settings. */
function markerSteps(specs: StepSpec[], opts: { extra?: Record<string, unknown>; preCommit?: boolean } = {}): ConfigBuilder {
  return (cmd) => ({
    ...onePhase(
      specs.map((spec) => step(spec.name, cmd(spec.name, spec.mode, spec.arg), spec.fields)),
      opts.extra,
    ),
    ...(opts.preCommit ? preCommitSettings(cmd) : {}),
  });
}

const VERDICT_LINE = /(PASSED|FAILED) suite=(\S+) tree=\S+ node=\S+ \((\d+) executed, (\d+) cached\)/g;

function findVerdict(output: string, verdict: string, suite: string): RegExpMatchArray | undefined {
  return [...output.matchAll(VERDICT_LINE)].find((match) => match[1] === verdict && match[2] === suite);
}

function expectVerdict(
  run: VvRun,
  verdict: 'PASSED' | 'FAILED',
  suite: string,
  counts?: { executed: number; cached: number },
): void {
  const match = findVerdict(run.output, verdict, suite);
  expect(match, `expected a "${verdict} suite=${suite}" verdict line in:\n${run.output}`).toBeDefined();
  if (counts && match) {
    expect({ executed: Number(match[3]), cached: Number(match[4]) }).toEqual(counts);
  }
}

function expectNoVerdictLine(run: VvRun): void {
  expect(run.output).not.toMatch(/(PASSED|FAILED) suite=/);
}

/** Every record in every ledger note, newest line last. Empty when the ledger ref does not exist. */
function readLedgerRecords(dir: string): Array<Record<string, any>> {
  const listing = executeGitCommand(['-C', dir, 'ls-tree', '-r', '--name-only', LEDGER_REF], {
    ignoreErrors: true,
    suppressStderr: true,
    scrubGitEnv: true,
  });
  if (!listing.success) return [];
  const records: Array<Record<string, any>> = [];
  for (const notePath of listing.stdout.split('\n').filter(Boolean)) {
    const note = gitIn(dir, 'cat-file', '-p', `${LEDGER_REF}:${notePath}`);
    for (const line of note.split('\n').filter(Boolean)) records.push(JSON.parse(line));
  }
  return records;
}

function stepNamesOf(record: Record<string, any> | undefined): string[] {
  return ((record?.steps as Array<{ name: string }> | undefined) ?? []).map((entry) => entry.name);
}

async function waitForMarker(markDir: string, name: string): Promise<void> {
  const logPath = join(markDir, 'runs.log');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(logPath) && readFileSync(logPath, 'utf-8').split('\n').includes(name)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`step ${name} never started (fixture or holder failed)`);
}

/** Run once failing (flag on), clear the flag, run again on the same tree. */
async function actRedThenFixed(mode: 'toggle' | 'slow' | 'kill', flagSuffix: string, stepExtra = {}) {
  const fx = createFixture(markerSteps([{ name: 's', mode, fields: stepExtra }]));
  fx.flag(`s.${flagSuffix}`, true);
  const first = await fx.vv(['validate']);
  fx.flag(`s.${flagSuffix}`, false);
  const second = await fx.vv(['validate']);
  return { first, second };
}

/** Write a preload that makes the vv process report another runtime. */
function writeRuntimePreload(fx: Fixture, fileName: string, body: string): string {
  const preloadPath = join(fx.markDir, fileName);
  writeFileSync(preloadPath, body);
  return preloadPath;
}

function addEmbeddedRepo(fx: Fixture, relPath: string): void {
  const embedded = join(fx.dir, relPath);
  mkdirSyncReal(embedded, { recursive: true });
  initRepo(embedded, { 'inner.txt': 'inner\n' });
}

/** Outer repo A with submodule b, which has its own submodule c (b/c), all initialized. */
function createNestedSubmoduleFixture(): Fixture {
  const leaf = makeTempDir('vv-spec33-leaf-');
  initRepo(leaf, { 'c.txt': 'c\n' });
  const middle = makeTempDir('vv-spec33-mid-');
  initRepo(middle, { 'b.txt': 'b\n' });
  gitIn(middle, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', leaf, 'c');
  gitIn(middle, 'commit', '-q', '-m', 'add c');
  const fx = createFixture(markerSteps([{ name: 'p' }]));
  fx.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', middle, 'b');
  fx.git('-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive', '-q');
  fx.git('commit', '-q', '-m', 'add b');
  return fx;
}

/** Files a CI-generating project carries: pnpm as package manager and a workflow whose validate line has no --suite. */
const CI_PROJECT_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'spec33', packageManager: 'pnpm@9.15.0', scripts: { validate: 'vv validate' } }),
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  [join('.github', 'workflows', 'validate.yml')]:
    'on: push\njobs:\n  v:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm validate\n',
};

/** 3.3 #6 with 0.21 keys: ci.suite full selects an opt-in suite. */
function createCiSuiteFixture(): Fixture {
  return createFixture(
    (cmd) => ({
      validation: {
        suites: { default: {}, full: { includes: ['default'], optIn: true } },
        phases: [phase('Checks', [step('lint', cmd('lint')), step('audit', cmd('audit'), { suites: ['full'] })])],
      },
      hooks: { preCommit: { suite: 'default' } },
      ci: { suite: 'full', disableWorkflowCheck: true },
    }),
    { files: CI_PROJECT_FILES },
  );
}

/**
 * 3.3 #6 control: the same project with a config main accepts, set up so every doctor check passes
 * (an origin remote, the hook check off, the lock check on pre-commit only).
 */
function createMainValidCiFixture(): Fixture {
  const fx = createFixture(
    markerSteps([{ name: 'lint' }], {
      extra: {
        ci: { disableWorkflowCheck: true, dependencyLockCheck: { runOn: 'pre-commit' } },
        hooks: { preCommit: { enabled: false } },
      },
    }),
    { files: CI_PROJECT_FILES },
  );
  fx.git('remote', 'add', 'origin', fx.dir);
  return fx;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// Scenarios are independent (own repository, own marker directory, own lock), so they run concurrently.
describe.concurrent('spec 3.3 acceptance scenarios (red-first)', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    expect(existsSync(cliBinPath), `CLI not built at ${cliBinPath}: run pnpm build`).toBe(true);
    const fx = createFixture(markerSteps([{ name: 'probe' }]));
    expect(readFileSync(join(fx.dir, CONFIG_FILE), 'utf-8')).toContain('probe');
    const version = await fx.vv(['--version']);
    expect(version.exitCode, version.output).toBe(0);
    expect(existsSync(join(fx.markDir, 'mark.cjs'))).toBe(true);
  }, SCENARIO_TIMEOUT_MS);

  // 3.3 #1 keyed on (tree, suite). Flips: 14a-1 (execution and record), T16 (--check), T12 (CI=1).
  describe('3.3 #1 keyed on (tree, suite)', () => {
    let spec: { commitRun: VvRun; check: VvRun; defaultRun: VvRun; records: Array<Record<string, any>> };
    let ciSpec: VvRun;
    let analog: { ciRun: VvRun; check: VvRun; localRun: VvRun };

    beforeAll(async () => {
      const fx = createFixture((cmd) => ({
        validation: {
          suites: TWO_TIER_SUITES,
          phases: [phase('Checks', [step('c1', cmd('c1'), { suites: ['commit'] }), step('d1', cmd('d1'))])],
        },
        hooks: { preCommit: { suite: 'commit' } },
      }));
      const commitRun = await fx.vv(['validate', '--suite', 'commit']);
      const check = await fx.vv(['validate', '--check']);
      const defaultRun = await fx.vv(['validate']);
      spec = { commitRun, check, defaultRun, records: readLedgerRecords(fx.dir) };

      // Recipe 1 shape: the CI-only step is tagged `full`, which is opt-in.
      const recipe = createFixture((cmd) => ({
        validation: {
          suites: { default: {}, full: { includes: ['default'], optIn: true } },
          phases: [phase('Checks', [step('lint', cmd('lint')), step('unit', cmd('unit')), step('audit', cmd('audit'), { suites: ['full'] })])],
        },
        hooks: { preCommit: { suite: 'default' } },
      }));
      ciSpec = await recipe.vv(['validate'], { env: { CI: '1' } });

      // main's analog: runScope splits what runs by CI, but the pass is keyed on the tree alone.
      const runScope = createFixture((cmd) =>
        onePhase([
          step('c1', cmd('c1')),
          step('l1', cmd('l1'), { runScope: 'local' }),
          step('x1', cmd('x1'), { runScope: 'ci' }),
        ]),
      );
      const ciRun = await runScope.vv(['validate'], { env: { CI: '1' } });
      const analogCheck = await runScope.vv(['validate', '--check']);
      const localRun = await runScope.vv(['validate']);
      analog = { ciRun, check: analogCheck, localRun };
    }, SCENARIO_TIMEOUT_MS);

    it('control (14a-1): a pass of a subset answers the full set on the same tree', () => {
      expect(analog.ciRun.steps).not.toContain('l1');
      expect(analog.localRun.exitCode).toBe(0);
      expect(analog.localRun.steps).toEqual([]);
      expectNoVerdictLine(analog.localRun);
    });

    it.fails('spec (14a-1): after a commit pass, vv validate executes the non-commit steps; the commit record has none', () => {
      expect(spec.commitRun.exitCode).toBe(0);
      expect(spec.commitRun.steps).toEqual(['c1']);
      expect(spec.defaultRun.exitCode).toBe(0);
      expect(spec.defaultRun.steps).toContain('d1');
      expectVerdict(spec.defaultRun, 'PASSED', 'default');
      const commitRecord = spec.records.find((record) => record.request?.suite === 'commit');
      expect(commitRecord).toBeDefined();
      expect(stepNamesOf(commitRecord)).not.toContain('d1');
    });

    it('control (T16): --check after a subset pass never exits 3 (0 from legacy notes; 2 once 14a-1 stops writing them)', () => {
      expect([0, 2]).toContain(analog.check.exitCode);
    });

    it.fails('spec (T16): --check after a commit pass exits 3', () => {
      expect(spec.check.exitCode).toBe(3);
    });

    it('control (T12): CI=1 selects the runScope: ci step', () => {
      expect(analog.ciRun.exitCode).toBe(0);
      expect(analog.ciRun.steps).toContain('x1');
    });

    it.fails('spec (T12): CI=1 selects nothing extra', () => {
      expect(ciSpec.exitCode).toBe(0);
      expect([...ciSpec.steps].sort((a, b) => a.localeCompare(b))).toEqual(['lint', 'unit']);
      expectVerdict(ciSpec, 'PASSED', 'default');
    });
  });

  // 3.3 #2 exit equals the event table. Flips per row: 14a-1, 14a-2, 14a-3, 14b, T15, T16.
  describe('3.3 #2 exit equals the event table', () => {
    describe('executed and cached rows (14a-1)', () => {
      let miss: VvRun;
      let hit: VvRun;

      beforeAll(async () => {
        const fx = createFixture(markerSteps([{ name: 'p' }]));
        miss = await fx.vv(['validate']);
        hit = await fx.vv(['validate']);
      }, SCENARIO_TIMEOUT_MS);

      it('control: an executed pass exits 0 with no verdict line', () => {
        expect(miss.exitCode).toBe(0);
        expect(miss.steps).toEqual(['p']);
        expectNoVerdictLine(miss);
      });

      it.fails('spec: an executed pass prints PASSED suite=default (1 executed, 0 cached)', () => {
        expect(miss.exitCode).toBe(0);
        expectVerdict(miss, 'PASSED', 'default', { executed: 1, cached: 0 });
      });

      it('control: a cached pass exits 0, executes nothing, prints no verdict line', () => {
        expect(hit.exitCode).toBe(0);
        expect(hit.steps).toEqual([]);
        expectNoVerdictLine(hit);
      });

      it.fails('spec: a cached pass prints PASSED suite=default (0 executed, 1 cached)', () => {
        expect(hit.exitCode).toBe(0);
        expect(hit.steps).toEqual([]);
        expectVerdict(hit, 'PASSED', 'default', { executed: 0, cached: 1 });
      });
    });

    describe('mixed row: --retry-failed (14a-3)', () => {
      let retry: VvRun;

      beforeAll(async () => {
        const fx = createFixture(markerSteps([{ name: 'f', mode: 'toggle' }, { name: 'p' }]));
        fx.flag('f.fail', true);
        await fx.vv(['validate']);
        fx.flag('f.fail', false);
        retry = await fx.vv(['validate', '--retry-failed']);
      }, SCENARIO_TIMEOUT_MS);

      it('control: --retry-failed re-executes the passing step too', () => {
        expect(retry.exitCode).toBe(0);
        expect(retry.steps).toContain('p');
        expectNoVerdictLine(retry);
      });

      it.fails('spec: --retry-failed executes only the failed step and caches the rest (1 executed, 1 cached)', () => {
        expect(retry.exitCode).toBe(0);
        expect(retry.steps).toEqual(['f']);
        expectVerdict(retry, 'PASSED', 'default', { executed: 1, cached: 1 });
      });
    });

    describe('--check codes (T16)', () => {
      let neverRan: VvRun;
      let hit: VvRun;
      let red: VvRun;
      let outside: VvRun;

      beforeAll(async () => {
        const passing = createFixture(markerSteps([{ name: 'p' }]));
        neverRan = await passing.vv(['validate', '--check']);
        await passing.vv(['validate']);
        hit = await passing.vv(['validate', '--check', '--yaml']);
        const failing = createFixture(markerSteps([{ name: 'bad', mode: 'fail' }]));
        await failing.vv(['validate']);
        red = await failing.vv(['validate', '--check']);
        const noRepo = createFixture(markerSteps([{ name: 'p' }]), { git: false });
        outside = await noRepo.vv(['validate', '--check']);
      }, SCENARIO_TIMEOUT_MS);

      it('control: an uncovered tree exits 2', () => {
        expect(neverRan.exitCode).toBe(2);
      });

      it.fails('spec: an uncovered tree exits 3', () => {
        expect(neverRan.exitCode).toBe(3);
      });

      it('control: a hit carries no checkExitCode (exit 0 from legacy notes; 2 once 14a-1 stops writing them)', () => {
        expect([0, 2]).toContain(hit.exitCode);
        expect(hit.stdout).not.toContain('checkExitCode');
      });

      it.fails('spec: a hit exits 0 and --yaml carries checkExitCode: 0', () => {
        expect(hit.exitCode).toBe(0);
        expect(hit.stdout).toContain('checkExitCode: 0');
      });

      it('control: a recorded failure is replayed without "recorded failure in run" (1; 2 once 14a-1 stops legacy notes)', () => {
        expect([1, 2]).toContain(red.exitCode);
        expect(red.output).not.toContain(RECORDED_FAILURE);
      });

      it.fails('spec: a recorded failure exits 1 and says "recorded failure in run X, nothing executed"', () => {
        expect(red.exitCode).toBe(1);
        expect(red.output).toContain(RECORDED_FAILURE);
      });

      it('control: outside a repository exits 2', () => {
        expect(outside.exitCode).toBe(2);
      });

      it.fails('spec: outside a repository exits 1', () => {
        expect(outside.exitCode).toBe(1);
      });
    });

    describe('lock rows: --no-wait held, unlocked after the wait (14b)', () => {
      let noWait: VvRun;
      let afterWait: VvRun;

      beforeAll(async () => {
        const fx = createFixture(markerSteps([{ name: 'h', mode: 'hold' }]));
        const holder = spawnVv(fx.dir, ['validate']);
        await waitForMarker(fx.markDir, 'h');
        takeMarkerLines(fx.markDir);
        noWait = await fx.vv(['validate', '--no-wait']);
        afterWait = await fx.vv(['validate', '--wait-timeout', '1']);
        fx.flag('release', true);
        await holder;
      }, SCENARIO_TIMEOUT_MS);

      it('control: --no-wait with the lock held exits 0 and executes nothing', () => {
        expect(noWait.exitCode).toBe(0);
        expect(noWait.steps).toEqual([]);
      });

      it.fails('spec: --no-wait with the lock held exits 3, executes nothing, prints NOT VERIFIED and the stderr document', () => {
        expect(noWait.exitCode).toBe(3);
        expect(noWait.steps).toEqual([]);
        expect(noWait.output).toContain('NOT VERIFIED');
        expect(noWait.output).toContain('another run holds the lock');
        expect(noWait.stderr).toMatch(/^---$/m);
        expect(noWait.stderr).toContain('verdict: not-verified');
      });

      it('control: proceeding unlocked after the wait exits 0 without a recording notice', () => {
        expect(afterWait.exitCode).toBe(0);
        expect(afterWait.steps).toEqual(['h']);
        expect(afterWait.output).not.toContain(RAN_UNLOCKED);
      });

      it.fails('spec: proceeding unlocked after the wait exits 0 with "passes not recorded: ran without the lock"', () => {
        expect(afterWait.exitCode).toBe(0);
        expect(afterWait.output).toContain(RAN_UNLOCKED);
      });

      it.todo('lock lost mid-run: steps run to completion, their passes are withheld, and the exit follows the executed steps (14b: needs a compromise seam)');
    });

    describe('tree changed rows (validate: 14a-2, pre-commit: T15)', () => {
      let afterPass: VvRun;
      let preCommit: VvRun;
      let withFailure: VvRun;

      beforeAll(async () => {
        const touching = createPreCommitFixture(markerSteps([{ name: 'w', mode: 'touch' }], { preCommit: true }), {
          'README.md': 'original\n',
        });
        afterPass = await touching.vv(['validate']);
        preCommit = await touching.vv(['pre-commit']);
        const failing = createFixture(markerSteps([{ name: 'w', mode: 'touch' }, { name: 'bad', mode: 'fail' }]), {
          files: { 'README.md': 'original\n' },
        });
        withFailure = await failing.vv(['validate']);
      }, SCENARIO_TIMEOUT_MS);

      it('control (14a-2): tree changed after a pass: validate exits 0 without the spec notice', () => {
        expect(afterPass.exitCode).toBe(0);
        expect(afterPass.output).not.toContain(TREE_CHANGED);
      });

      it.fails('spec (14a-2): tree changed after a pass: validate exits 0 with "not recorded: the tree changed during the run"', () => {
        expect(afterPass.exitCode).toBe(0);
        expect(afterPass.output).toContain(TREE_CHANGED);
      });

      it('control (T15): tree changed after a pass: pre-commit exits 0 without the spec notice', () => {
        expect(preCommit.exitCode).toBe(0);
        expect(preCommit.output).not.toContain(TREE_CHANGED);
      });

      it.fails('spec (T15): tree changed after a pass: pre-commit exits 0 with "not recorded: the tree changed during the run"', () => {
        expect(preCommit.exitCode).toBe(0);
        expect(preCommit.output).toContain(TREE_CHANGED);
      });

      it('control (14a-2): tree changed with a failure exits 1 without the spec notice', () => {
        expect(withFailure.exitCode).toBe(1);
        expect(withFailure.output).not.toContain(TREE_CHANGED);
      });

      it.fails('spec (14a-2): tree changed with a failure exits 1 with "not recorded: the tree changed during the run"', () => {
        expect(withFailure.exitCode).toBe(1);
        expect(withFailure.output).toContain(TREE_CHANGED);
      });
    });

    describe('write failed row (14a-2)', () => {
      let run: VvRun;

      beforeAll(async () => {
        const fx = createFixture(markerSteps([{ name: 'p' }]));
        writeFiles(fx.dir, { [join('.git', 'refs', 'vibe-validate', 'ledger.lock')]: '' });
        run = await fx.vv(['validate']);
      }, SCENARIO_TIMEOUT_MS);

      it('control: a held ledger ref lock goes unnoticed (exit 0)', () => {
        expect(run.exitCode).toBe(0);
        expect(run.output).not.toContain('write-failed');
      });

      it.fails('spec: a held ledger ref lock gives the executed verdict with "not recorded: write-failed"', () => {
        expect(run.exitCode).toBe(0);
        expect(run.output).toContain(WRITE_FAILED);
      });
    });

    describe('config error row (14a-1)', () => {
      let run: VvRun;

      beforeAll(async () => {
        const fx = createFixture(markerSteps([{ name: 'p' }], { extra: { bogusKey: 1 } }));
        run = await fx.vv(['validate', '--yaml']);
      }, SCENARIO_TIMEOUT_MS);

      // main already conforms, so this is a regression pin rather than an expected failure.
      it('pin: a configuration error exits 1, executes nothing and prints no result document', () => {
        expect(run.exitCode).toBe(1);
        expect(run.steps).toEqual([]);
        expect(run.stdout).not.toContain('passed:');
      });
    });
  });

  // 3.3 #3 a red is never replayed, timed-out and killed included. Flips: 14a-1.
  describe('3.3 #3 a red is never replayed', () => {
    let failed: { first: VvRun; second: VvRun };
    let timedOut: { first: VvRun; second: VvRun };
    let killed: { first: VvRun; second: VvRun };

    beforeAll(async () => {
      failed = await actRedThenFixed('toggle', 'fail');
      timedOut = await actRedThenFixed('slow', 'slow', { timeout: 1500 });
      killed = await actRedThenFixed('kill', 'kill');
    }, SCENARIO_TIMEOUT_MS);

    it('control: a failure is replayed (exit 1, nothing executed)', () => {
      expect(failed.second.exitCode).toBe(1);
      expect(failed.second.steps).toEqual([]);
    });

    it.fails('spec: after a failure the same tree executes again', () => {
      expect(failed.first.exitCode).toBe(1);
      expect(failed.second.exitCode).toBe(0);
      expect(failed.second.steps).toEqual(['s']);
    });

    it('control: the second run of a timeout scenario executes nothing (main ignores the timeout or replays it)', () => {
      expect(timedOut.second.steps).toEqual([]);
    });

    it.fails('spec: after a timeout the same tree executes again', () => {
      expect(timedOut.first.exitCode).toBe(1);
      expect(timedOut.second.exitCode).toBe(0);
      expect(timedOut.second.steps).toEqual(['s']);
    });

    it('control: a killed step is replayed (exit 1, nothing executed)', () => {
      expect(killed.second.exitCode).toBe(1);
      expect(killed.second.steps).toEqual([]);
    });

    it.fails('spec: after a kill the same tree executes again', () => {
      expect(killed.first.exitCode).toBe(1);
      expect(killed.second.exitCode).toBe(0);
      expect(killed.second.steps).toEqual(['s']);
    });
  });

  // 3.3 #5 the hook never blocks on a step it does not run. Flips: T15.
  describe('3.3 #5 the hook never blocks on a step it does not run', () => {
    let caseOne: { validate: VvRun; preCommit: VvRun };
    let caseOneSingleTier: { validate: VvRun; preCommit: VvRun };
    let caseTwo: { validate: VvRun; preCommit: VvRun };
    let caseTwoSingleTier: { validate: VvRun; preCommit: VvRun };

    beforeAll(async () => {
      caseOne = await actValidateThenStagedPreCommit(true);
      caseOneSingleTier = await actValidateThenStagedPreCommit(false);
      caseTwo = await actStoppedCommitStep(true);
      caseTwoSingleTier = await actStoppedCommitStep(false);
    }, SCENARIO_TIMEOUT_MS * 2);

    it('control: single-tier form, pre-commit on the red tree exits 1', () => {
      expect(caseOneSingleTier.validate.exitCode).toBe(1);
      expect(caseOneSingleTier.preCommit.exitCode).toBe(1);
    });

    it.fails('spec: a non-commit failure in a later phase: pre-commit exits 0, executes no step, runs no dependency lock check', () => {
      expect(caseOne.validate.exitCode).toBe(1);
      expect(caseOne.validate.steps).toEqual(['c1', 'd1']);
      expect(caseOne.preCommit.exitCode).toBe(0);
      expect(caseOne.preCommit.steps).toEqual([]);
      expect(caseOne.preCommit.deps).toBe(false);
    });

    it('control: single-tier form of Recipe 3, pre-commit on the red tree exits 1', () => {
      expect(caseTwoSingleTier.validate.exitCode).toBe(1);
      expect(caseTwoSingleTier.preCommit.exitCode).toBe(1);
    });

    it.fails('spec: Recipe 3, failing step beside commit steps: pre-commit executes exactly the STOPPED commit step and its needs', () => {
      expect(caseTwo.validate.exitCode).toBe(1);
      expect(caseTwo.validate.output).toContain('STOPPED');
      expect(caseTwo.preCommit.exitCode).toBe(0);
      expect([...caseTwo.preCommit.steps].sort((a, b) => a.localeCompare(b))).toEqual(['b', 'c1']);
    });
  });

  // 3.3 #6 generated commands deliver --suite; doctor names a workflow without it; `vv validate ci`.
  // Flips: T12 (positional), T18 (generate-workflow, doctor).
  describe('3.3 #6 --suite reaches vv', () => {
    let positional: VvRun;
    let generated: VvRun;
    let doctor: VvRun;
    let mainGenerated: VvRun;
    let mainDoctor: VvRun;

    beforeAll(async () => {
      const passing = createFixture(markerSteps([{ name: 'p' }]));
      positional = await passing.vv(['validate', 'ci']);
      const fx = createCiSuiteFixture();
      generated = await fx.vv(['generate-workflow', '--dry-run']);
      doctor = await fx.vv(['doctor']);
      const mainValid = createMainValidCiFixture();
      mainGenerated = await mainValid.vv(['generate-workflow', '--dry-run']);
      mainDoctor = await mainValid.vv(['doctor']);
    }, SCENARIO_TIMEOUT_MS);

    it('control (T12): `vv validate ci` ignores the positional and runs (exit 0)', () => {
      expect(positional.exitCode).toBe(0);
      expect(positional.steps).toEqual(['p']);
    });

    it.fails('spec (T12): `vv validate ci` exits 1 with the --suite hint and executes nothing', () => {
      expect(positional.exitCode).toBe(1);
      expect(positional.steps).toEqual([]);
      expect(positional.output).toContain("unexpected argument 'ci'");
      expect(positional.output).toContain('--suite is read only before --');
    });

    it('control (T18): the generated workflow runs `pnpm validate` with no --suite', () => {
      expect(mainGenerated.exitCode, mainGenerated.output).toBe(0);
      expect(mainGenerated.stdout).toContain('run: pnpm validate\n');
      expect(mainGenerated.output).not.toContain('--suite');
    });

    it.fails('spec (T18): the generated pnpm command is `pnpm validate --suite full`', () => {
      expect(generated.stdout).toContain('pnpm validate --suite full');
      expect(generated.exitCode).toBe(0);
    });

    it('control (T18): doctor passes every check and says nothing about a validate line without --suite', () => {
      expect(mainDoctor.exitCode, mainDoctor.output).toBe(0);
      expect(mainDoctor.output).toContain('All checks passed');
      expect(mainDoctor.output).not.toContain('--suite');
    });

    it.fails('spec (T18): doctor names the workflow whose validate line has no --suite, even with disableWorkflowCheck', () => {
      expect(doctor.output).toContain('validate.yml');
      expect(doctor.output).toContain('--suite');
    });
  });

  // 3.3 #7 executed vs cached per step in text and YAML, NOT RUN included; vv state per suite.
  // Flips: the per-step half lands with the 14a-1 workflow (whichever of 14a-1/T16 makes it pass);
  // the per-suite `vv state` half is T16.
  describe('3.3 #7 provenance per step; vv state per suite', () => {
    let missYaml: VvRun;
    let hitText: VvRun;
    let hitYaml: VvRun;
    let notRunYaml: VvRun;
    let state: VvRun;
    let mainState: VvRun;

    beforeAll(async () => {
      const fx = createFixture(markerSteps([{ name: 'p' }]));
      missYaml = await fx.vv(['validate', '--yaml']);
      hitText = await fx.vv(['validate']);
      hitYaml = await fx.vv(['validate', '--yaml']);
      mainState = await fx.vv(['state']);
      const twoPhase = createFixture((cmd) => ({
        validation: { phases: [phase('First', [step('bad', cmd('bad', 'fail'))]), phase('Second', [step('later', cmd('later'))])] },
      }));
      notRunYaml = await twoPhase.vv(['validate', '--yaml']);
      const suites = createFixture((cmd) => ({
        validation: {
          suites: TWO_TIER_SUITES,
          phases: [phase('Checks', [step('c1', cmd('c1'), { suites: ['commit'] }), step('d1', cmd('d1'))])],
        },
        hooks: { preCommit: { suite: 'commit' } },
      }));
      await suites.vv(['validate', '--suite', 'commit']);
      state = await suites.vv(['state']);
    }, SCENARIO_TIMEOUT_MS);

    // The runner (Task 10) already tells executed and not-run steps apart; the cached half waits for 14a-1
    it('control (14a-1): executed and not-run steps carry a provenance, but a hit shows no CACHED line', () => {
      expect(missYaml.stdout).toContain('provenance: executed');
      expect(notRunYaml.stdout).toContain('provenance: not-run');
      expect(notRunYaml.output).toContain('NOT RUN (earlier phase failed)');
      expect(hitText.output).not.toContain('CACHED (run ');
      expect(hitYaml.stdout).not.toContain('provenance: cached');
    });

    it.fails('spec (14a-1): executed, cached and not-run steps are told apart in text and YAML', () => {
      expect(missYaml.stdout).toContain('provenance: executed');
      expectVerdict(hitText, 'PASSED', 'default');
      expect(hitText.output).toContain('CACHED (run ');
      expect(hitYaml.stdout).toContain('provenance: cached');
      expect(notRunYaml.stdout).toContain('provenance: not-run');
      expect(notRunYaml.output).toContain('NOT RUN (earlier phase failed)');
    });

    // `treeHash:` is in main's state output both with a legacy note and once 14a-1 stops writing
    // them (`exists: false`); `passed: true` is not, so it is not pinned.
    it('control (T16): after a pass, vv state reports the tree with no per-suite coverage line', () => {
      expect(mainState.exitCode, mainState.output).toBe(0);
      expect(mainState.output).toMatch(/^treeHash: [0-9a-f]{40}$/m);
      expect(mainState.output).not.toContain('default: covered');
      expect(mainState.output).not.toContain('default: uncovered');
    });

    it.fails('spec (T16): vv state prints one coverage line per declared suite', () => {
      expect(state.exitCode).toBe(0);
      expect(state.output).toContain('commit: covered (run ');
      expect(state.output).toMatch(/default: uncovered/);
    });
  });

  // 3.3 #9 CLI half: a continueOnError failure passes as failed-advisory and the next run hits.
  // Flips: 14a-1 (Task 10 owns the runner half).
  describe('3.3 #9 advisory failure passes and the next run hits', () => {
    let first: VvRun;
    let second: VvRun;

    beforeAll(async () => {
      const fx = createFixture((cmd) =>
        onePhase([step('adv', cmd('adv', 'fail'), { continueOnError: true }), step('p', cmd('p'))]),
      );
      first = await fx.vv(['validate']);
      second = await fx.vv(['validate']);
    }, SCENARIO_TIMEOUT_MS);

    it('control: no advisory verdict, and the second run executes nothing (main replays the red)', () => {
      expect(first.output).not.toContain('advisory failure');
      expect(second.steps).toEqual([]);
    });

    it.fails('spec: PASSED (1 advisory failure), then a hit (0 executed, 2 cached)', () => {
      expect(first.exitCode).toBe(0);
      expectVerdict(first, 'PASSED', 'default');
      expect(first.output).toContain('(1 advisory failure)');
      expect(second.exitCode).toBe(0);
      expect(second.steps).toEqual([]);
      expectVerdict(second, 'PASSED', 'default', { executed: 0, cached: 2 });
    });
  });

  // 3.3 #11 a Node change and a bun version change report runtime-mismatch, never flaky. Flips: 14a-3.
  describe('3.3 #11 runtime change is runtime-mismatch, never flaky', () => {
    let otherNode: VvRun;
    let withBun: VvRun;

    beforeAll(async () => {
      const fx = createFixture(markerSteps([{ name: 'f', mode: 'toggle' }, { name: 'p' }]));
      const nodePreload = writeRuntimePreload(fx, 'node-v99.cjs', "Object.defineProperty(process, 'version', { value: 'v99.0.0' });\n");
      const bunPreload = writeRuntimePreload(fx, 'bun.cjs', "process.versions.bun = '1.3.9';\n");
      fx.flag('f.fail', true);
      await fx.vv(['validate']);
      fx.flag('f.fail', false);
      otherNode = await fx.vv(['validate'], { preload: nodePreload });
      withBun = await fx.vv(['validate'], { preload: bunPreload });
    }, SCENARIO_TIMEOUT_MS);

    it('control: another runtime is not reported as runtime-mismatch', () => {
      expect(otherNode.output).not.toContain('runtime-mismatch');
      expect(withBun.output).not.toContain('runtime-mismatch');
    });

    it.fails('spec: a Node change and a bun change each miss with runtime-mismatch; a now-passing step is not flaky', () => {
      expect(otherNode.exitCode).toBe(0);
      expect(otherNode.steps).toContain('f');
      expect(otherNode.output).toContain('runtime-mismatch');
      expect(otherNode.output).not.toMatch(/flaky/i);
      expect(withBun.exitCode).toBe(0);
      expect(withBun.steps.length).toBeGreaterThan(0);
      expect(withBun.output).toContain('runtime-mismatch');
    });
  });

  // 3.3 #12 vv state after a red shows the extraction, failedStep and checkExitCode: 1. Flips: T16.
  describe('3.3 #12 vv state after a red', () => {
    let state: VvRun;

    beforeAll(async () => {
      const fx = createFixture(markerSteps([{ name: 'bad', mode: 'fail' }]));
      await fx.vv(['validate']);
      state = await fx.vv(['state']);
    }, SCENARIO_TIMEOUT_MS);

    it('control: vv state reports without checkExitCode', () => {
      expect(state.exitCode).toBe(0);
      expect(state.output).not.toContain('checkExitCode');
    });

    it.fails('spec: vv state shows the extraction, failedStep and checkExitCode: 1', () => {
      expect(state.exitCode).toBe(0);
      expect(state.output).toContain('failedStep: bad');
      expect(state.output).toContain('checkExitCode: 1');
      expect(state.output).toContain('extraction');
    });
  });

  // 3.3 #13 CI migration: env { CI: "1" } on a step with the default cacheEnv. Flips: 14a-3.
  describe('3.3 #13 CI migration', () => {
    let unset: { validate: VvRun; preCommit: VvRun };
    let ciSet: { validate: VvRun; preCommit: VvRun };

    beforeAll(async () => {
      unset = await actValidateThenPreCommit({});
      ciSet = await actValidateThenPreCommit({ CI: '1' });
    }, SCENARIO_TIMEOUT_MS);

    it('control: after CI=1 vv validate, pre-commit reports no runtime-mismatch', () => {
      expect(ciSet.preCommit.exitCode).toBe(0);
      expect(ciSet.preCommit.output).not.toContain('runtime-mismatch (cacheEnv)');
    });

    it.fails('spec: validate with CI unset covers pre-commit; CI=1 vv validate makes pre-commit miss with runtime-mismatch (cacheEnv)', () => {
      expect(unset.validate.exitCode).toBe(0);
      expect(unset.preCommit.exitCode).toBe(0);
      expect(unset.preCommit.steps).toEqual([]);
      expect(ciSet.preCommit.exitCode).toBe(0);
      expect(ciSet.preCommit.steps).toEqual(['s']);
      expect(ciSet.preCommit.output).toContain('runtime-mismatch (cacheEnv)');
    });
  });

  // 3.3 #14 fingerprint working directory across config directories on one tree. Flips: 14a-3.
  describe('3.3 #14 fingerprint working directory', () => {
    let sameDir: { first: VvRun; second: VvRun };
    let otherDir: { first: VvRun; second: VvRun };

    beforeAll(async () => {
      // Config `.` with `cwd: a`, then config `a` with no cwd: both run in <top>/a.
      sameDir = await actTwoConfigDirs(
        { [CONFIG_FILE]: { cwd: 'a' }, [join('a', CONFIG_FILE)]: {} },
        ['.', 'a'],
      );
      // Config `a` with `cwd: b` runs <top>/b; config `a/b` with no cwd runs <top>/a/b.
      otherDir = await actTwoConfigDirs(
        { [join('a', CONFIG_FILE)]: { cwd: 'b' }, [join('a', 'b', CONFIG_FILE)]: {} },
        ['a', join('a', 'b')],
      );
    }, SCENARIO_TIMEOUT_MS);

    it('control: a step in another effective directory is answered by the tree pass', () => {
      expect(otherDir.first.steps).toEqual(['s']);
      expect(otherDir.second.steps).toEqual([]);
    });

    it.fails('spec: the same effective directory hits; a different one misses', () => {
      expect(sameDir.first.steps).toEqual(['s']);
      expect(sameDir.second.exitCode).toBe(0);
      expect(sameDir.second.steps).toEqual([]);
      expectVerdict(sameDir.second, 'PASSED', 'default', { executed: 0, cached: 1 });
      expect(otherDir.second.exitCode).toBe(0);
      expect(otherDir.second.steps).toEqual(['s']);
    });
  });

  // 3.3 #15 submodule map. Flips: 14a-2 (CLI half), T18 (doctor half). T3 flipped the
  // nested-edit control.
  describe('3.3 #15 submodule map', () => {
    const embeddedPath = 'embedded-repo-spec33';
    let embedded: { first: VvRun; second: VvRun; doctor: VvRun };
    let nested: { first: VvRun; second: VvRun };

    beforeAll(async () => {
      const fx = createFixture(markerSteps([{ name: 'p' }]));
      addEmbeddedRepo(fx, embeddedPath);
      embedded = {
        first: await fx.vv(['validate']),
        second: await fx.vv(['validate']),
        doctor: await fx.vv(['doctor']),
      };
      const outer = createNestedSubmoduleFixture();
      const first = await outer.vv(['validate']);
      writeFileSync(join(outer.dir, 'b', 'c', 'c.txt'), 'edited inside the nested submodule\n');
      nested = { first, second: await outer.vv(['validate']) };
    }, SCENARIO_TIMEOUT_MS);

    it('control (14a-2): an unmapped gitlink passes with no submodule notice', () => {
      expect(embedded.first.exitCode).toBe(0);
      expect(embedded.first.output).not.toContain(SUBMODULE_UNKNOWN);
    });

    it.fails('spec (14a-2): an unmapped gitlink records no pass; the next request misses with submodule-state-unknown', () => {
      expect(embedded.first.exitCode).toBe(0);
      expect(embedded.first.output).toContain(SUBMODULE_UNKNOWN);
      expect(embedded.second.steps).toEqual(['p']);
      expect(embedded.second.output).toContain('submodule-state-unknown');
    });

    // T3 put nested submodules in the map, so the edit now misses and the step
    // executes again; main hit here. The spec half still waits on 14a-2's verdict line.
    it('control (T3): an edit inside a nested submodule after a pass executes the step again', () => {
      expect(nested.first.steps).toEqual(['p']);
      expect(nested.second.steps).toEqual(['p']);
    });

    it.fails('spec (14a-2): an edit inside a nested submodule after a pass misses', () => {
      expect(nested.second.exitCode).toBe(0);
      expect(nested.second.steps).toEqual(['p']);
      expectVerdict(nested.second, 'PASSED', 'default');
    });

    it('control (T18): doctor does not list the unmapped gitlink', () => {
      expect(embedded.doctor.output).not.toContain(embeddedPath);
    });

    it.fails('spec (T18): doctor lists the unmapped gitlink by path', () => {
      expect(embedded.doctor.output).toContain(embeddedPath);
      expect(embedded.doctor.output).toMatch(/submodule/i);
    });
  });
});

/** 3.3 #5 case one: a non-commit step in a later phase fails; the change is staged; pre-commit runs. */
async function actValidateThenStagedPreCommit(withSuites: boolean) {
  const fx = createPreCommitFixture((cmd) => ({
    validation: {
      ...(withSuites ? { suites: TWO_TIER_SUITES } : {}),
      phases: [
        phase('Build', [step('c1', cmd('c1'), withSuites ? { suites: ['commit'] } : {})]),
        phase('Later', [step('d1', cmd('d1', 'fail'))]),
      ],
    },
    ...preCommitSettings(cmd, withSuites ? 'commit' : undefined),
  }));
  writeFiles(fx.dir, { 'change.txt': 'a change\n' });
  const validate = await fx.vv(['validate']);
  fx.git('add', 'change.txt');
  const preCommit = await fx.vv(['pre-commit']);
  return { validate, preCommit };
}

/** 3.3 #5 case two: Recipe 3 shape; a fast failure in Checks stops a slow commit step beside it. */
async function actStoppedCommitStep(withSuites: boolean) {
  const commitTag = withSuites ? { suites: ['commit'] } : {};
  const fx = createPreCommitFixture((cmd) => ({
    validation: {
      ...(withSuites ? { suites: TWO_TIER_SUITES } : {}),
      phases: [
        phase('Build', [step('b', cmd('b'), commitTag)]),
        phase(
          'Checks',
          [
            step('c1', cmd('c1', 'sleep', '3000'), withSuites ? { ...commitTag, needs: ['b'] } : {}),
            step('x', cmd('x', 'fail')),
          ],
          { parallel: true },
        ),
      ],
    },
    ...preCommitSettings(cmd, withSuites ? 'commit' : undefined),
  }));
  const validate = await fx.vv(['validate']);
  const preCommit = await fx.vv(['pre-commit']);
  return { validate, preCommit };
}

/** 3.3 #13: a step with env { CI: "1" }; `vv validate` under `env`, then `vv pre-commit` with CI unset. */
async function actValidateThenPreCommit(env: Record<string, string>) {
  const fx = createPreCommitFixture((cmd) => ({
    ...onePhase([step('s', cmd('s'), { env: { CI: '1' } })]),
    ...preCommitSettings(cmd),
  }));
  const validate = await fx.vv(['validate'], { env });
  const preCommit = await fx.vv(['pre-commit']);
  return { validate, preCommit };
}

/**
 * 3.3 #14: commit one config per entry of `configs` (path -> extra step fields) running the same
 * step, then `vv validate` from each directory in `runFrom`, in order.
 */
async function actTwoConfigDirs(configs: Record<string, Record<string, unknown>>, runFrom: [string, string]) {
  const fx = createFixture(null, { files: { [join('a', 'b', '.keep')]: '', [join('b', '.keep')]: '' } });
  const files: Record<string, string> = {};
  for (const [configPath, extra] of Object.entries(configs)) {
    files[configPath] = yaml.stringify(onePhase([step('s', fx.cmd('s'), extra)]));
  }
  writeFiles(fx.dir, files);
  fx.git('add', '-A');
  fx.git('commit', '-q', '-m', 'configs');
  const first = await fx.vv(['validate'], { cwd: runFrom[0] });
  const second = await fx.vv(['validate'], { cwd: runFrom[1] });
  return { first, second };
}

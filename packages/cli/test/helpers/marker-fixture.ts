/**
 * Real repositories driven through the spawned CLI. Each step is a marker script
 * outside the repository that appends its name to a log, so "what executed" is
 * read from side effects rather than from display text.
 */

import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { executeGitCommand, stripGitEnv } from '@vibe-validate/git';
import { mkdirSyncReal, normalizedTmpdir, normalizePath } from '@vibe-validate/utils';
import { directoryTemplate } from '@vibe-validate/utils/test-helpers';
import { afterAll, expect, vi } from 'vitest';
import yaml from 'yaml';

import { getLockDirectory, lockNameFor } from '../../src/utils/pid-lock.js';

import { getCliPath } from './cli-execution-helpers.js';
import { executeCommandWithSeparateStreams, executeProgram, type CommandResultDetailed } from './test-command-runner.js';

const LEDGER_REF = 'refs/vibe-validate/ledger';
export const CONFIG_FILE = 'vibe-validate.config.yaml';
const RUN_TIMEOUT_MS = 60_000;
export const SCENARIO_TIMEOUT_MS = 90_000;
const DEPS_MARKER = 'vv-deps';
/** Longer than any scenario, so that only the scenario's own timeout can end a step that holds, or its vv. */
const HOLD_LIMIT_MS = 4 * SCENARIO_TIMEOUT_MS;

/**
 * Marker script. Modes: pass, fail, toggle (fails while <name>.fail exists), slow (sleeps 5 s
 * while <name>.slow exists), sleep <ms>, kill (SIGKILLs itself while <name>.kill exists),
 * touch (rewrites the tracked README.md), hold [key] (first invocation only: writes `held<key>`, then
 * waits for `release<key>`, or for this directory to go).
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
  const held = path.join(__dirname, 'held' + (arg || ''));
  if (!fs.existsSync(held)) {
    fs.writeFileSync(held, '');
    const end = Date.now() + ${HOLD_LIMIT_MS};
    while (Date.now() < end && fs.existsSync(held) && !fs.existsSync(path.join(__dirname, 'release' + (arg || '')))) sleep(100);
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
export type ConfigBuilder = (cmd: Cmd) => Record<string, unknown>;

export interface VvRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  output: string;
  /** Step names the marker logged during this invocation, in order (dependency check excluded). */
  steps: string[];
  /** Whether the dependency lock check command ran during this invocation. */
  deps: boolean;
}

export interface VvOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** A preload script that fakes the runtime the vv process reports (via NODE_OPTIONS --require). */
  preload?: string;
  /** Called with everything vv has printed so far, each time it prints more. */
  onOutput?: (output: string) => void;
  /** Called with the vv process once it is started. */
  onSpawn?: (child: ChildProcess) => void;
  timeout?: number;
}

export interface Fixture {
  dir: string;
  markDir: string;
  cmd: Cmd;
  vv(args: string[], options?: VvOptions): Promise<VvRun>;
  flag(name: string, on: boolean): void;
  git(...args: string[]): string;
}

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(normalizedTmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function gitIn(dir: string, ...args: string[]): string {
  return executeGitCommand(['-C', dir, ...args], { suppressStderr: true, scrubGitEnv: true }).stdout;
}

/**
 * Git without blocking, for a command whose hook runs vv: vitest gives up on a worker that answers nothing
 * for a minute, and tests in a row that never wait add up.
 */
export async function runGit(dir: string, args: string[], env: Record<string, string> = {}): Promise<CommandResultDetailed> {
  const kept = stripGitEnv(process.env);
  const removed = Object.keys(process.env).filter((key) => !(key in kept)).map((key) => [key, undefined]);
  return executeProgram('git', ['-C', dir, ...args], { env: { ...Object.fromEntries(removed), ...env }, timeout: SCENARIO_TIMEOUT_MS });
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(dir, relPath);
    mkdirSyncReal(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Point a submodule at no repository. Git hides its `.git` file on Windows, which refuses to overwrite a hidden one. */
export function breakSubmodule(fx: Fixture, path: string): void {
  const gitFile = join(fx.dir, path, '.git');
  rmSync(gitFile);
  writeFileSync(gitFile, 'gitdir: nowhere\n');
}

/** An empty repository on `main` with a user. */
export const copyEmptyRepo = directoryTemplate(afterAll, (dir) => {
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.email', 'spec@example.com');
  gitIn(dir, 'config', 'user.name', 'Spec');
});

export function initRepo(dir: string, files: Record<string, string>): void {
  copyEmptyRepo(dir);
  writeFiles(dir, files);
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'init');
}

export function repoTemplate(files: Record<string, string>): (dir: string) => void {
  return directoryTemplate(afterAll, (dir) => initRepo(dir, files));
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

export function takeMarkerLines(markDir: string): string[] {
  const logPath = join(markDir, 'runs.log');
  if (!existsSync(logPath)) return [];
  const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  rmSync(logPath, { force: true });
  return lines;
}

export async function spawnVv(fixtureDir: string, args: string[], options: VvOptions = {}): ReturnType<typeof executeCommandWithSeparateStreams> {
  let output = '';
  const collect = (chunk: unknown): void => {
    output += String(chunk);
    options.onOutput?.(output);
  };
  return executeCommandWithSeparateStreams(getCliPath('vibe-validate'), args, {
    cwd: options.cwd ? join(fixtureDir, options.cwd) : fixtureDir,
    env: vvEnv(options),
    timeout: options.timeout ?? RUN_TIMEOUT_MS,
    onSpawn: (child) => {
      options.onSpawn?.(child);
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
    },
  });
}

/** A vv that runs while the test does something else. */
export interface BackgroundVv {
  finished: ReturnType<typeof spawnVv>;
  /** Wait until it has printed `text`. */
  printed(text: string): Promise<void>;
  signal(name: NodeJS.Signals): void;
  /** Windows only: press Ctrl-C in the console of vv, which every process there hears. */
  pressCtrlC(): Promise<void>;
  /** Stop reading what it prints, as `| head` does: its next write fails. */
  closeOutput(): void;
}

/** Node cannot press a key in another console, so PowerShell makes the Windows calls that do. */
async function pressCtrlCInConsoleOf(pid: number | undefined): Promise<void> {
  const press = `
$api = Add-Type -PassThru -Namespace Native -Name Console -MemberDefinition '
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint group);'
[void]$api::FreeConsole()
if (-not $api::AttachConsole(${String(pid)})) { exit 2 }
[void]$api::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
if (-not $api::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }`;
  const encoded = Buffer.from(press, 'utf16le').toString('base64');
  const run = await executeProgram('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
  expect(run.exitCode, `pressing Ctrl-C: ${run.stderr}`).toBe(0);
}

export function startVv(fixtureDir: string, args: string[], options: VvOptions = {}): BackgroundVv {
  let output = '';
  let vv: ChildProcess | undefined;
  const finished = spawnVv(fixtureDir, args, { ...options, onOutput: (soFar) => { output = soFar; }, onSpawn: (child) => { vv = child; } });
  return {
    finished,
    printed: (text) => waitUntil(() => output.includes(text), `vv ${args.join(' ')} to print "${text}"`),
    signal: (name) => { vv?.kill(name); },
    pressCtrlC: () => pressCtrlCInConsoleOf(vv?.pid),
    closeOutput: () => {
      vv?.stdout?.destroy();
      vv?.stderr?.destroy();
    },
  };
}

/** The lock of the config in `dir`, or of a project id, and the file that says who holds it. */
export function lockPathsOf(dir: string, projectId?: string): { lock: string; holder: string } {
  const name = projectId === undefined ? lockNameFor('directory', normalizePath(dir)) : lockNameFor('project', projectId);
  const file = join(getLockDirectory(), name);
  return { lock: `${file}.lock`, holder: `${file}.meta.json` };
}

/** Make a lock look as if its holder had not refreshed it for two minutes. */
export function ageLock(lock: string): void {
  const then = new Date(Date.now() - 120_000);
  utimesSync(lock, then, then);
}

export async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  await vi.waitFor(() => expect(condition(), `waited for ${what}`).toBe(true), { timeout: RUN_TIMEOUT_MS, interval: 50 });
}

/** Start a vv whose step `name` is in `hold` mode, and wait until that step runs: vv then holds its lock. */
export async function startHolding(fx: Pick<Fixture, 'dir' | 'markDir'>, name: string, args: string[], options?: VvOptions): Promise<BackgroundVv> {
  const holder = startVv(fx.dir, args, { timeout: HOLD_LIMIT_MS, ...options });
  await waitUntil(() => existsSync(join(fx.markDir, 'held')), `step ${name} to start`);
  takeMarkerLines(fx.markDir);
  return holder;
}

/**
 * Create a fixture: a marker directory, and (unless `git: false`) a git repository whose
 * committed config is built by `build`. `extraFiles` are committed beside it.
 */
export function createFixture(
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

export function step(name: string, command: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, command, ...extra };
}

export function phase(name: string, steps: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, ...extra, steps };
}

/** A single-phase config, valid on main. */
export function onePhase(steps: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { validation: { phases: [phase('Checks', steps)] }, ...extra };
}

/** Pre-commit settings that keep the hook offline and make the dependency lock check observable. */
export function preCommitSettings(cmd: Cmd, suite?: string): Record<string, unknown> {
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

/** What the dependency lock check needs to reach its command. */
export const NPM_PROJECT = { 'package.json': '{}\n', 'package-lock.json': '{}\n' };

/** A fixture for `vv pre-commit`, whose dependency lock check runs its command. */
export function createPreCommitFixture(build: ConfigBuilder, files: Record<string, string> = {}): Fixture {
  return createFixture(build, { files: { ...NPM_PROJECT, ...files } });
}

/** Two tiers: steps tagged `commit`, the rest untagged (default includes commit). */
export const TWO_TIER_SUITES = { commit: {}, default: { includes: ['commit'] } };

/** One step in each tier: `c1` in the commit suite, `d1` only in the default one. */
export const twoTierSteps: ConfigBuilder = (cmd) => ({
  validation: {
    suites: TWO_TIER_SUITES,
    phases: [phase('Checks', [step('c1', cmd('c1'), { suites: ['commit'] }), step('d1', cmd('d1'))])],
  },
  hooks: { preCommit: { suite: 'commit' } },
});

interface StepSpec {
  name: string;
  mode?: string;
  arg?: string;
  fields?: Record<string, unknown>;
}

/** A single-phase config of marker steps; `extra` adds top-level keys, `preCommit` adds the hook settings. */
export function markerSteps(specs: StepSpec[], opts: { extra?: Record<string, unknown>; preCommit?: boolean } = {}): ConfigBuilder {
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

export function expectVerdict(
  run: Pick<VvRun, 'output'>,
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

/** Every record in every ledger note, newest line last. Empty when the ledger ref does not exist. */
export function readLedgerRecords(dir: string): Array<Record<string, any>> {
  // Every line of every note, in one git; the settings would put numbers before them.
  // Not the empty pattern: a git built with the regex library of macOS refuses it.
  const { stdout } = executeGitCommand(
    ['-C', dir, '-c', 'grep.lineNumber=false', '-c', 'grep.column=false', 'grep', '--no-color', '-h', '-e', '.', LEDGER_REF],
    { ignoreErrors: true, suppressStderr: true, scrubGitEnv: true },
  );
  return stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
}

export function stepNamesOf(record: Record<string, any> | undefined): string[] {
  return ((record?.steps as Array<{ name: string }> | undefined) ?? []).map((entry) => entry.name);
}

/** An embedded repository with no .gitmodules entry, so the submodule map is unknown. */
export function addEmbeddedRepo(fx: Pick<Fixture, 'dir'>, relPath: string): void {
  const embedded = join(fx.dir, relPath);
  mkdirSyncReal(embedded, { recursive: true });
  initRepo(embedded, { 'inner.txt': 'inner\n' });
}

/** A registered submodule with one file, committed. */
export function addSubmodule(fx: Pick<Fixture, 'dir'>, relPath: string): void {
  const library = makeTempDir('vv-spec33-lib-');
  initRepo(library, { 'lib.txt': 'lib\n' });
  gitIn(fx.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, relPath);
  gitIn(fx.dir, 'commit', '-q', '-m', 'add submodule');
}

/** Remove every directory the fixtures created; call it in `afterAll`. */
export function removeFixtures(): void {
  // Marker directories first: without them a step that still holds ends, and lets go of the others
  for (const dir of tempDirs.toReversed()) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}

/**
 * vv inside a real `git commit` hook, where two questions have different answers.
 *
 * What is committed: git says, through the variables it gives the hook. What the
 * checks test: the repository around the config. The two differ when the config
 * sits above the repository being committed: a submodule, a repository inside
 * the project, or a linked worktree inside the main one.
 *
 * With `GIT_DIR` and no `GIT_WORK_TREE`, as in the hooks of a linked worktree,
 * git takes the current directory for the top level, unless `core.worktree` says
 * otherwise, as it does for a submodule.
 */

import { appendFileSync, chmodSync, existsSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { executeGitCommand, type GitExecutionResult } from '@vibe-validate/git';
import { mkdirSyncReal, toForwardSlash } from '@vibe-validate/utils';
import { afterAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import { addSubmodule, CONFIG_FILE, expectVerdict, gitIn, initRepo, makeTempDir, onePhase, preCommitSettings, readLedgerRecords, removeFixtures, SCENARIO_TIMEOUT_MS, spawnVv, step } from '../helpers/marker-fixture.js';

/** Fails unless shared.txt at the top level is good. */
const CHECK_SHARED = `const { readFileSync } = require('node:fs');
const { join } = require('node:path');
if (!readFileSync(join(process.argv[2], 'shared.txt'), 'utf8').includes('good')) { console.error('Error: shared.txt is broken'); process.exit(1); }
`;

interface HookCase {
  command: string;
  /** The folder of the config, which the hook changes to. */
  folder: string;
  where: 'main worktree' | 'linked worktree' | 'separate git directory';
  exportsWorkTree?: boolean;
}

/** Hook settings and one step that checks shared.txt, for a config `up` from the top level. */
function sharedConfig(up: string, preCommit: Record<string, unknown> = {}, dependencyLockCheck: Record<string, unknown> = { runOn: 'disabled' }): string {
  const settings = preCommitSettings(() => '').hooks as { preCommit: Record<string, unknown> };
  const hooks = { preCommit: { ...settings.preCommit, ...preCommit } };
  return yaml.stringify(onePhase([step('shared', `node check.cjs ${up}`)], { hooks, ci: { dependencyLockCheck } }));
}

/** Make vv the pre-commit hook of `repo`, from a script in `scratch`. */
function installHook(repo: string, scratch: string, folder: string, command: string, exports: string[] = []): void {
  const hook = join(scratch, 'pre-commit');
  writeFileSync(hook, [
    '#!/bin/sh',
    // The run that started this test must not steer the one inside the hook
    'unset CI VV_FORCE_EXECUTION VV_PARENT_CONTEXT VV_CONTEXT',
    ...exports,
    `cd "${folder}" && node "${toForwardSlash(getCliPath('vibe-validate'))}" ${command}`,
    '',
  ].join('\n'));
  chmodSync(hook, 0o755);
  gitIn(repo, 'config', 'core.hooksPath', toForwardSlash(scratch));
}

/** A repository whose pre-commit hook runs vv from `folder`; returns the worktree to commit in. */
function createHookedRepo({ command, folder, where, exportsWorkTree }: HookCase): string {
  const dir = makeTempDir('vv-hook-');
  const scratch = makeTempDir('vv-hook-scratch-');
  if (where === 'separate git directory') gitIn(dir, 'init', '-q', '-b', 'main', `--separate-git-dir=${join(scratch, 'store')}`);

  initRepo(dir, {
    'shared.txt': 'good\n',
    [join(folder, 'check.cjs')]: CHECK_SHARED,
    [join(folder, 'source.txt')]: 'one\n',
    [join(folder, CONFIG_FILE)]: sharedConfig(folder === '.' ? '.' : '..'),
  });

  installHook(dir, scratch, folder, command, exportsWorkTree ? ['GIT_WORK_TREE="$(git rev-parse --show-toplevel)"', 'export GIT_WORK_TREE'] : []);

  if (where !== 'linked worktree') return dir;
  const linked = join(scratch, 'linked');
  gitIn(dir, 'worktree', 'add', '-q', '-b', 'other', linked);
  return linked;
}

/** A superproject with the config, and its submodule `lib`, whose hook runs vv from `folder`. */
function createSubmoduleHook(folder: string, command: string, preCommit: Record<string, unknown> = {}): { superproject: string; submodule: string } {
  const superproject = makeTempDir('vv-hook-');
  initRepo(superproject, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, [CONFIG_FILE]: sharedConfig('.', preCommit), '.gitignore': 'node_modules\n' });
  addSubmodule({ dir: superproject }, 'lib');
  const submodule = join(superproject, 'lib');
  gitIn(submodule, 'config', 'user.email', 'spec@example.com');
  gitIn(submodule, 'config', 'user.name', 'Spec');
  installHook(submodule, makeTempDir('vv-hook-scratch-'), folder, command);
  return { superproject, submodule };
}

/** A repository of its own at `inner`, which the project around it ignores. */
function createInnerRepo(project: string): string {
  const inner = join(project, 'inner');
  mkdirSyncReal(inner);
  initRepo(inner, { 'shared.txt': 'inner\n', 'source.txt': 'one\n' });
  return inner;
}

function stageInSuperproject(superproject: string): void {
  writeFileSync(join(superproject, 'other.txt'), 'staged in the superproject\n');
  gitIn(superproject, 'add', 'other.txt');
}

function halfStage(repo: string, file: string): void {
  writeFileSync(join(repo, file), 'staged\n');
  gitIn(repo, 'add', file);
  writeFileSync(join(repo, file), 'not staged\n');
}

/** Commit what is staged, or with `-a` what is tracked, through the hook. */
function commitAsIs(repo: string, ...options: string[]): GitExecutionResult {
  return executeGitCommand(['-C', repo, 'commit', ...options, '-m', 'try'], { ignoreErrors: true, scrubGitEnv: true, timeout: SCENARIO_TIMEOUT_MS });
}

function expectHalfStagedRefusal(refused: GitExecutionResult, repo: string, file: string): void {
  expect(outputOf(refused)).toContain('Partially staged files detected');
  expect(outputOf(refused)).toContain(`- ${file}`);
  expect(gitIn(repo, 'log', '-1', '--format=%s')).not.toBe('try');
}

/** A command `name` in `dir` that runs `script`, for Unix and Windows. */
function fakeCommand(dir: string, name: string, script: string): void {
  mkdirSyncReal(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/usr/bin/env node\n${script}`);
  chmodSync(join(dir, name), 0o755);
  writeFileSync(join(dir, `${name}.cmd`), `@node "%~dp0${name}" %*\r\n`);
}

/** Stage everything and commit through the hook. */
function commit(worktree: string, message: string, gitArgs: string[] = [], env: NodeJS.ProcessEnv = {}): GitExecutionResult {
  gitIn(worktree, 'add', '-A');
  return executeGitCommand(['-C', worktree, ...gitArgs, 'commit', '-m', message], { ignoreErrors: true, scrubGitEnv: true, timeout: SCENARIO_TIMEOUT_MS, env });
}

function outputOf({ stdout, stderr }: GitExecutionResult): string {
  return `${stdout}\n${stderr}`;
}

afterAll(removeFixtures);

describe('vv in a git commit hook', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each<HookCase>([
    { command: 'validate', where: 'linked worktree', folder: 'app' },
    { command: 'pre-commit', where: 'linked worktree', folder: 'app' },
    { command: 'pre-commit', where: 'linked worktree', folder: 'app', exportsWorkTree: true },
    { command: 'pre-commit', where: 'linked worktree', folder: '.' },
    { command: 'pre-commit', where: 'main worktree', folder: 'app' },
    { command: 'pre-commit', where: 'separate git directory', folder: 'app' },
  ])('$command in a $where, from $folder (GIT_WORK_TREE exported: $exportsWorkTree): lets a good commit in and keeps broken code out', (hookCase) => {
    const worktree = createHookedRepo(hookCase);

    writeFileSync(join(worktree, hookCase.folder, 'source.txt'), 'two\n');
    const good = commit(worktree, 'good');
    expect(good.exitCode, outputOf(good)).toBe(0);
    // Named by the whole tree, not by the folder the hook ran in
    expect(readLedgerRecords(worktree).map(({ tree }) => tree)).toEqual([gitIn(worktree, 'rev-parse', 'HEAD^{tree}')]);

    writeFileSync(join(worktree, 'shared.txt'), 'broken\n');
    gitIn(worktree, 'add', '-A');
    const index = gitIn(worktree, 'ls-files', '--stage');
    const broken = commit(worktree, 'broken');
    expect(outputOf(broken)).toContain('FAILED suite=default');
    expect(broken.exitCode).not.toBe(0);
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('good');
    // The blocked commit left what was staged as it was
    expect(gitIn(worktree, 'ls-files', '--stage')).toBe(index);
  });

  it.each(['validate', 'pre-commit'])('%s in a submodule, with the config in the superproject: judges the superproject', (command) => {
    const { superproject, submodule } = createSubmoduleHook('.', command);

    writeFileSync(join(submodule, 'lib.txt'), 'two\n');
    const good = commit(submodule, 'good');
    expect(good.exitCode, outputOf(good)).toBe(0);
    expect(readLedgerRecords(superproject)).toHaveLength(1);
    expect(readLedgerRecords(submodule)).toEqual([]);

    // Nothing in the submodule tells this commit from the last one
    writeFileSync(join(superproject, 'shared.txt'), 'broken\n');
    const broken = executeGitCommand(['-C', submodule, 'commit', '--allow-empty', '-m', 'broken'], { ignoreErrors: true, scrubGitEnv: true, timeout: SCENARIO_TIMEOUT_MS });
    expect(outputOf(broken)).toContain('FAILED suite=default');
    expect(gitIn(submodule, 'log', '-1', '--format=%s')).toBe('good');
  });
});

/** Not a secret: the word the fake scanners below look for. */
const PLANTED = 'obviously-fake-secret';

describe('what is committed, when the config is above the repository being committed', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  describe.each([false, true])('something staged in the superproject: %s', (superprojectStaged) => {
    it.each([['.', 'the submodule'], ['..', 'the superproject']])('a half-staged file in the submodule blocks the commit, with vv started in %s (%s)', (folder) => {
      const { superproject, submodule } = createSubmoduleHook(folder, 'pre-commit');
      if (superprojectStaged) stageInSuperproject(superproject);
      halfStage(submodule, 'lib.txt');
      expectHalfStagedRefusal(commitAsIs(submodule), submodule, 'lib.txt');
    });

    it.each([
      ['secretlint, by the staged files it is given', 'autodetect'],
      ['a scan command that asks git', 'node scan.cjs'],
    ])('a secret staged in the submodule is found by %s', (_name, scanCommand) => {
      const { superproject, submodule } = createSubmoduleHook('.', 'pre-commit', { secretScanning: { enabled: true, scanCommand } });
      const scanFiles = `const { readFileSync, statSync } = require('node:fs');
const holds = (file) => statSync(file).isFile() && readFileSync(file, 'utf8').includes('${PLANTED}');
if (files.some(holds)) { console.error('found it'); process.exit(1); }
`;
      fakeCommand(join(superproject, 'node_modules', '.bin'), 'secretlint', `const files = process.argv.slice(2);\n${scanFiles}`);
      writeFileSync(join(superproject, '.secretlintrc.json'), '{}');
      writeFileSync(join(superproject, 'scan.cjs'), `const staged = require('node:child_process').execFileSync('git', ['diff', '--cached'], { encoding: 'utf8' });
if (staged.includes('${PLANTED}')) { console.error('found it'); process.exit(1); }
`);
      if (superprojectStaged) stageInSuperproject(superproject);
      writeFileSync(join(submodule, 'lib.txt'), `${PLANTED}\n`);
      gitIn(submodule, 'add', 'lib.txt');

      const refused = commitAsIs(submodule);
      expect(outputOf(refused)).toContain('Secret scanning detected potential secrets');
      expect(gitIn(submodule, 'log', '-1', '--format=%s')).not.toBe('try');
    });
  });

  it('a repository inside the project: commits a good `commit -a`, refuses a half-staged file', () => {
    const project = makeTempDir('vv-hook-');
    initRepo(project, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, [CONFIG_FILE]: sharedConfig('.'), '.gitignore': 'inner\n' });
    const inner = createInnerRepo(project);
    installHook(inner, makeTempDir('vv-hook-scratch-'), '.', 'pre-commit');

    writeFileSync(join(inner, 'source.txt'), 'two\n');
    const good = commitAsIs(inner, '-a');
    expect(good.exitCode, outputOf(good)).toBe(0);
    expect(readLedgerRecords(project)).toHaveLength(1);

    gitIn(inner, 'commit', '--no-verify', '--amend', '-q', '-m', 'good');
    halfStage(inner, 'source.txt');
    expectHalfStagedRefusal(commitAsIs(inner), inner, 'source.txt');
  });

  it('a linked worktree inside the main one, which alone has the config: refuses a half-staged file', () => {
    const main = makeTempDir('vv-hook-');
    initRepo(main, { 'shared.txt': 'good\n', '.gitignore': `linked\n${CONFIG_FILE}\n`, 'check.cjs': CHECK_SHARED });
    writeFileSync(join(main, CONFIG_FILE), sharedConfig('.'));
    const linked = join(main, 'linked');
    gitIn(main, 'worktree', 'add', '-q', '-b', 'other', linked);
    installHook(main, makeTempDir('vv-hook-scratch-'), '.', 'pre-commit');
    halfStage(linked, 'shared.txt');
    expectHalfStagedRefusal(commitAsIs(linked), linked, 'shared.txt');
  });
});

describe('the dependency lock check in a hook', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('works on other repositories, as a package manager does for a git dependency', () => {
    const repo = makeTempDir('vv-hook-');
    initRepo(repo, {
      'check.cjs': CHECK_SHARED,
      'shared.txt': 'good\n',
      'package-lock.json': '{}\n',
      // Names only: the values are nobody's business in a log
      'deps.cjs': `const set = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter((name) => process.env[name] !== undefined);
if (set.length > 0) { console.error('the install sees ' + set.join(', ')); process.exit(1); }
console.error('the install ran');
require('node:fs').writeFileSync(require('node:path').join(__dirname, '.git', 'installed'), '');
`,
      [CONFIG_FILE]: sharedConfig('.', {}, { packageManager: 'npm', command: 'node deps.cjs' }),
    });
    installHook(repo, makeTempDir('vv-hook-scratch-'), '.', 'pre-commit');
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    const good = commit(repo, 'good');
    expect(good.exitCode, outputOf(good)).toBe(0);
    expect(existsSync(join(repo, '.git', 'installed'))).toBe(true);
    // The variables are back for what follows it
    expect(readLedgerRecords(repo).map(({ tree }) => tree)).toEqual([gitIn(repo, 'rev-parse', 'HEAD^{tree}')]);
  });
});

// Not a token: assembled here so that no scanner finds one in this file
const FAKE_TOKEN = `token = ghp_${'wWPw5k4aXcaT4fNP0UcnZwJUVFk6'}${'LO0pINUx'}\n`;

/** A repository with its config in `folder`, and this repository's own secretlint. */
function createScannedRepo(folder: string): string {
  const repo = makeTempDir('vv-hook-');
  initRepo(repo, {
    'shared.txt': 'good\n',
    '.gitignore': 'node_modules\n',
    [join(folder, 'check.cjs')]: CHECK_SHARED,
    [join(folder, CONFIG_FILE)]: sharedConfig(folder === '.' ? '.' : '..', { secretScanning: { enabled: true } }),
    [join(folder, '.secretlintrc.json')]: '{"rules":[{"id":"@secretlint/secretlint-rule-preset-recommend"}]}',
  });
  symlinkSync(fileURLToPath(new URL('../../../../node_modules', import.meta.url)), join(repo, folder, 'node_modules'), 'junction');
  return repo;
}

/** Run pre-commit, which must refuse because a scanner found something. */
async function preCommitFindingSecrets(repo: string): Promise<Awaited<ReturnType<typeof spawnVv>>> {
  const run = await spawnVv(repo, ['pre-commit']);
  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).toContain('Secret scanning detected potential secrets');
  return run;
}

describe('secretlint on staged files', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each(['plain.txt', '!x', 'a{b,c}', '-x', 'a\u00A0b.txt', 'logo.svg', 'cafe\u0301(1).txt'])('finds a token in a file named %j', async (name) => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, 'clean.txt'), 'clean\n');
    writeFileSync(join(repo, name), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    const run = await preCommitFindingSecrets(repo);
    expect(run.output).toContain('GitHub');
  });

  it('finds a token in a file renamed on disk only in case', async () => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, 'Foo(1).ts'), 'clean\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '--no-verify', '-q', '-m', 'add');
    renameSync(join(repo, 'Foo(1).ts'), join(repo, 'foo(1).ts'));
    writeFileSync(join(repo, 'foo(1).ts'), FAKE_TOKEN);
    writeFileSync(join(repo, 'clean.txt'), 'clean\n');
    gitIn(repo, 'add', '-A');
    await preCommitFindingSecrets(repo);
  });

  it('leaves a binary file to secretlint, which skips it', async () => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, 'image.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0xff]), Buffer.from(FAKE_TOKEN)]));
    gitIn(repo, 'add', '-A');
    const run = await spawnVv(repo, ['pre-commit']);
    expect(run.exitCode, run.output).toBe(0);
  });

  it('lets a leaked file be removed from the repository while it stays on disk', async () => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, '.env'), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '--no-verify', '-q', '-m', 'leak');
    gitIn(repo, 'rm', '-q', '--cached', '.env');
    const alone = await spawnVv(repo, ['pre-commit']);
    expect(alone.exitCode, alone.output).toBe(0);
    expect(alone.output).not.toContain('No secrets detected');

    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env\n');
    gitIn(repo, 'add', '-A');
    const ignored = await spawnVv(repo, ['pre-commit']);
    expect(ignored.exitCode, ignored.output).toBe(0);
    expect(ignored.output).toContain('No secrets detected (secretlint');
  });

  it('leaves a file outside the project to gitleaks, when that runs too', async () => {
    const repo = createScannedRepo('app');
    const tools = makeTempDir('vv-tools-');
    // Like the real one, it diffs the folder it is given, and nothing above it
    fakeCommand(tools, 'gitleaks', `const source = process.argv.includes('--source') ? process.argv[process.argv.indexOf('--source') + 1] : '.';
const staged = require('node:child_process').execFileSync('git', ['-C', source, 'diff', '--staged', '.'], { encoding: 'utf8' });
if (staged.includes('ghp_')) { console.error('found it'); process.exit(1); }
`);
    const env = { PATH: `${tools}${delimiter}${process.env.PATH ?? ''}` };
    writeFileSync(join(repo, 'app', '.gitleaksignore'), '');
    writeFileSync(join(repo, 'outside.txt'), 'clean\n');
    gitIn(repo, 'add', '-A');
    const clean = await spawnVv(repo, ['pre-commit'], { cwd: 'app', env });
    expect(clean.exitCode, clean.output).toBe(0);
    expect(clean.output).toContain('No secrets detected (gitleaks, secretlint');

    writeFileSync(join(repo, 'outside.txt'), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    const leaked = await spawnVv(repo, ['pre-commit'], { cwd: 'app', env });
    expect(leaked.exitCode, leaked.output).toBe(1);
    expect(leaked.output).toContain('Tool: gitleaks');
  });

  it.skipIf(process.platform === 'win32')('never passes a token in a file named with a backslash', async () => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, 'clean.txt'), 'clean\n');
    writeFileSync(join(repo, String.raw`x\y.txt`), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    const run = await spawnVv(repo, ['pre-commit']);
    expect(run.exitCode, run.output).toBe(1);
    expect(run.output).toContain('Tool: secretlint');
  });

  it('refuses a commit with a file outside the project, and says why', async () => {
    const repo = createScannedRepo('app');
    writeFileSync(join(repo, 'outside.txt'), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    const run = await spawnVv(repo, ['pre-commit'], { cwd: 'app' });
    expect(run.exitCode, run.output).toBe(1);
    expect(run.output).toContain('../outside.txt');
    expect(run.output).toContain('scanCommand');
    expect(run.output).not.toContain('Running validation');
  });
});

describe('variables that name a repository, set by hand', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('relative ones, without a change of directory: validate covers the repository they name, inside another one', async () => {
    const outer = makeTempDir('vv-hook-');
    initRepo(outer, { '.gitignore': 'inner\n' });
    const inner = join(outer, 'inner');
    mkdirSyncReal(inner);
    initRepo(inner, { 'shared.txt': 'good\n', 'app/check.cjs': CHECK_SHARED, [`app/${CONFIG_FILE}`]: sharedConfig('..') });
    const env = { GIT_DIR: '../.git', GIT_WORK_TREE: '..' };

    expectVerdict(await spawnVv(inner, ['validate'], { cwd: 'app', env }), 'PASSED', 'default', { executed: 1, cached: 0 });
    expectVerdict(await spawnVv(inner, ['validate'], { cwd: 'app', env }), 'PASSED', 'default', { executed: 0, cached: 1 });
    writeFileSync(join(inner, 'shared.txt'), 'broken\n');
    expectVerdict(await spawnVv(inner, ['validate'], { cwd: 'app', env }), 'FAILED', 'default', { executed: 1, cached: 0 });
  });

  it.each([
    ['run', ['run', 'git', 'branch']],
    ['snapshot', ['snapshot']],
    ['history show', ['history', 'show']],
  ])('%s covers the whole working tree from a subfolder, with GIT_DIR alone', async (_name, args) => {
    const repo = makeTempDir('vv-hook-');
    initRepo(repo, { 'shared.txt': 'good\n', 'app/source.txt': 'source\n' });
    const treeSeenBy = async (env: Record<string, string>): Promise<string | undefined> => {
      const { stdout, stderr } = await spawnVv(repo, args, { cwd: 'app', env });
      return /\b[0-9a-f]{40}\b/.exec(stdout + stderr)?.[0];
    };
    const expected = await treeSeenBy({});
    expect(expected).toBeDefined();
    expect(await treeSeenBy({ GIT_DIR: join(repo, '.git') })).toBe(expected);
  });

  it('cleanup works on the repository GIT_DIR names, not the one around it', async () => {
    const tools = makeTempDir('vv-hook-gh-');
    fakeCommand(tools, 'gh', "console.log('[]');\n");
    const [named, around] = ['named', 'around'].map((name) => {
      const dir = makeTempDir(`vv-hook-${name}-`);
      initRepo(dir, { 'file.txt': `${name}\n` });
      gitIn(dir, 'branch', 'merged');
      gitIn(dir, 'remote', 'add', 'origin', 'https://github.invalid/none/none.git');
      return dir;
    }) as [string, string];

    const env = { GIT_DIR: join(named, '.git'), PATH: `${tools}${delimiter}${process.env.PATH ?? ''}` };
    const { exitCode, stderr } = await spawnVv(around, ['cleanup'], { env });
    expect(exitCode, stderr).toBe(0);
    expect(gitIn(around, 'branch', '--list', 'merged')).toContain('merged');
    expect(gitIn(named, 'branch', '--list', 'merged')).toBe('');
  });
});

/**
 * Commit with `git -c safe.directory=*` in someone else's repository: the lookup without git's variables is
 * refused. Without this machine's git config, which may trust every directory, as GitHub's runners do.
 */
function commitUnfound(worktree: string, message: string): GitExecutionResult {
  const noConfig = join(makeTempDir('vv-hook-config-'), 'gitconfig');
  writeFileSync(noConfig, '');
  return commit(worktree, message, ['-c', 'safe.directory=*'], {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: noConfig,
  });
}

describe('vv in a hook whose working tree cannot be looked up', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('validate runs the steps every time, records nothing and says why', () => {
    const worktree = createHookedRepo({ command: 'validate', where: 'linked worktree', folder: 'app' });
    const why = /suite=default .*\(not recorded: the tree could not be hashed: .*dubious ownership.*\)$/m;

    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const good = commitUnfound(worktree, 'good');
    expect(good.exitCode, outputOf(good)).toBe(0);
    expect(outputOf(good)).toMatch(why);
    expect(readLedgerRecords(worktree)).toEqual([]);

    writeFileSync(join(worktree, 'shared.txt'), 'broken\n');
    const broken = commitUnfound(worktree, 'broken');
    expect(outputOf(broken)).toContain('FAILED suite=default');
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('good');
  });

  it('validate --check has no answer', () => {
    const worktree = createHookedRepo({ command: 'validate --check; echo "check exited $?" >&2; false #', where: 'linked worktree', folder: 'app' });
    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const output = outputOf(commitUnfound(worktree, 'any'));
    expect(output).toMatch(/^NOT VERIFIED .*the tree could not be hashed/m);
    expect(output).toContain('check exited 2');
  });

  it('pre-commit refuses the commit: it cannot tell whether files are half staged', () => {
    const worktree = createHookedRepo({ command: 'pre-commit', where: 'linked worktree', folder: 'app' });
    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const refused = commitUnfound(worktree, 'refused');
    expect(outputOf(refused)).toContain('Could not check for partially staged files');
    expect(refused.exitCode).not.toBe(0);
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('init');
  });
});

describe('vv pre-commit from a subfolder, with relative paths in git\'s variables', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.each([
    ['GIT_DIR', { GIT_DIR: '../.git' }],
    ['GIT_DIR and GIT_INDEX_FILE', { GIT_DIR: '../.git', GIT_INDEX_FILE: '../.git/index' }],
    ['GIT_DIR and GIT_WORK_TREE', { GIT_DIR: '../.git', GIT_WORK_TREE: '..' }],
    ['GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE', { GIT_DIR: '../.git', GIT_WORK_TREE: '..', GIT_INDEX_FILE: '.git/index' }],
  ])('%s: a half-staged file blocks the commit', async (_name, env) => {
    const dir = makeTempDir('vv-hook-');
    initRepo(dir, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, 'app/source.txt': 'one\n', [CONFIG_FILE]: sharedConfig('.') });
    writeFileSync(join(dir, 'app', 'source.txt'), 'staged\n');
    gitIn(dir, 'add', '-A');
    appendFileSync(join(dir, 'app', 'source.txt'), 'not staged\n');

    const run = await spawnVv(dir, ['pre-commit'], { cwd: 'app', env });
    expect(run.output).toContain('Partially staged files detected');
    expect(run.output).toContain('app/source.txt');
    expect(run.exitCode).toBe(1);
  });
});

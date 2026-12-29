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

import { chmodSync, existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mkdirSyncReal, toForwardSlash } from '@vibe-validate/utils';
import { directoryTemplate } from '@vibe-validate/utils/test-helpers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import {
  addSubmodule,
  CONFIG_FILE,
  expectVerdict,
  gitIn,
  initRepo,
  makeTempDir,
  NPM_PROJECT,
  onePhase,
  preCommitSettings,
  readLedgerRecords,
  removeFixtures,
  repoTemplate,
  runGit,
  SCENARIO_TIMEOUT_MS,
  spawnVv,
  step,
  writeFiles,
} from '../helpers/marker-fixture.js';

type GitRun = Awaited<ReturnType<typeof runGit>>;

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

/** A repository with its config, and the check it runs, in `folder`. */
const hookedRepoIn = (folder: string): ((dir: string) => void) => repoTemplate({
  'shared.txt': 'good\n',
  [join(folder, 'check.cjs')]: CHECK_SHARED,
  [join(folder, 'source.txt')]: 'one\n',
  [join(folder, CONFIG_FILE)]: sharedConfig(folder === '.' ? '.' : '..'),
});
const HOOKED_REPOS: Record<string, (dir: string) => void> = { '.': hookedRepoIn('.'), app: hookedRepoIn('app') };

/** A repository whose pre-commit hook runs vv from `folder`; returns the worktree to commit in. */
function createHookedRepo({ command, folder, where, exportsWorkTree }: HookCase): string {
  const dir = makeTempDir('vv-hook-');
  const scratch = makeTempDir('vv-hook-scratch-');
  HOOKED_REPOS[folder]?.(dir);
  // Moves the git directory there
  if (where === 'separate git directory') gitIn(dir, 'init', '-q', `--separate-git-dir=${join(scratch, 'store')}`);
  installHook(dir, scratch, folder, command, exportsWorkTree ? ['GIT_WORK_TREE="$(git rev-parse --show-toplevel)"', 'export GIT_WORK_TREE'] : []);

  if (where !== 'linked worktree') return dir;
  const linked = join(scratch, 'linked');
  gitIn(dir, 'worktree', 'add', '-q', '-b', 'other', linked);
  return linked;
}

const copySuperproject = directoryTemplate(afterAll, (dir) => {
  initRepo(dir, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, [CONFIG_FILE]: sharedConfig('.'), '.gitignore': 'node_modules\n' });
  addSubmodule({ dir }, 'lib');
  gitIn(join(dir, 'lib'), 'config', 'user.email', 'spec@example.com');
  gitIn(join(dir, 'lib'), 'config', 'user.name', 'Spec');
});

/** A superproject with the config, and its submodule `lib`, whose hook runs vv from `folder`. */
function createSubmoduleHook(folder: string, command: string, preCommit?: Record<string, unknown>): { superproject: string; submodule: string } {
  const superproject = makeTempDir('vv-hook-');
  copySuperproject(superproject);
  if (preCommit) writeFileSync(join(superproject, CONFIG_FILE), sharedConfig('.', preCommit));
  const submodule = join(superproject, 'lib');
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
async function commitAsIs(repo: string, ...options: string[]): Promise<GitRun> {
  return runGit(repo, ['commit', ...options, '-m', 'try']);
}

function expectHalfStagedRefusal(refused: GitRun, repo: string, file: string): void {
  expect(refused.output).toContain('Partially staged files detected');
  expect(refused.output).toContain(`- ${file}`);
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
async function commit(worktree: string, message: string, gitArgs: string[] = [], env: Record<string, string> = {}): Promise<GitRun> {
  gitIn(worktree, 'add', '-A');
  return runGit(worktree, [...gitArgs, 'commit', '-m', message], env);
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
  ])('$command in a $where, from $folder (GIT_WORK_TREE exported: $exportsWorkTree): lets a good commit in and keeps broken code out', async (hookCase) => {
    const worktree = createHookedRepo(hookCase);

    writeFileSync(join(worktree, hookCase.folder, 'source.txt'), 'two\n');
    const good = await commit(worktree, 'good');
    expect(good.exitCode, good.output).toBe(0);
    // Named by the whole tree, not by the folder the hook ran in
    expect(readLedgerRecords(worktree).map(({ tree }) => tree)).toEqual([gitIn(worktree, 'rev-parse', 'HEAD^{tree}')]);

    writeFileSync(join(worktree, 'shared.txt'), 'broken\n');
    gitIn(worktree, 'add', '-A');
    const index = gitIn(worktree, 'ls-files', '--stage');
    const broken = await commit(worktree, 'broken');
    expect(broken.output).toContain('FAILED suite=default');
    expect(broken.exitCode).not.toBe(0);
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('good');
    // The blocked commit left what was staged as it was
    expect(gitIn(worktree, 'ls-files', '--stage')).toBe(index);
  });

  it.each(['validate', 'pre-commit'])('%s in a submodule, with the config in the superproject: judges the superproject', async (command) => {
    const { superproject, submodule } = createSubmoduleHook('.', command);

    writeFileSync(join(submodule, 'lib.txt'), 'two\n');
    const good = await commit(submodule, 'good');
    expect(good.exitCode, good.output).toBe(0);
    expect(readLedgerRecords(superproject)).toHaveLength(1);
    expect(readLedgerRecords(submodule)).toEqual([]);

    // Nothing in the submodule tells this commit from the last one
    writeFileSync(join(superproject, 'shared.txt'), 'broken\n');
    const broken = await runGit(submodule, ['commit', '--allow-empty', '-m', 'broken']);
    expect(broken.output).toContain('FAILED suite=default');
    expect(gitIn(submodule, 'log', '-1', '--format=%s')).toBe('good');
  });
});

/** Not a secret: the word the fake scanners below look for. */
const PLANTED = 'obviously-fake-secret';

describe('what is committed, when the config is above the repository being committed', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  describe.each([false, true])('something staged in the superproject: %s', (superprojectStaged) => {
    it.each([['.', 'the submodule'], ['..', 'the superproject']])('a half-staged file in the submodule blocks the commit, with vv started in %s (%s)', async (folder) => {
      const { superproject, submodule } = createSubmoduleHook(folder, 'pre-commit');
      if (superprojectStaged) stageInSuperproject(superproject);
      halfStage(submodule, 'lib.txt');
      expectHalfStagedRefusal(await commitAsIs(submodule), submodule, 'lib.txt');
    });

    it.each([
      ['secretlint, by the staged files it is given', 'autodetect'],
      ['a scan command that asks git', 'node scan.cjs'],
    ])('a secret staged in the submodule is found by %s', async (_name, scanCommand) => {
      const { superproject, submodule } = createSubmoduleHook('.', 'pre-commit', { secretScanning: { enabled: true, scanCommand } });
      const scanFiles = `const { readFileSync, statSync } = require('node:fs');
const holds = (file) => statSync(file).isFile() && readFileSync(file, 'utf8').includes('${PLANTED}');
if (files.some(holds)) { console.error('found it'); process.exit(1); }
`;
      writeFiles(join(superproject, 'node_modules', 'secretlint'), {
        'package.json': JSON.stringify({ name: 'secretlint', version: '0.0.0', bin: './cli.js' }),
        'cli.js': `const files = process.argv.slice(2).filter((argument) => !argument.startsWith('--'));\n${scanFiles}`,
      });
      writeFileSync(join(superproject, '.secretlintrc.json'), '{}');
      writeFileSync(join(superproject, 'scan.cjs'), `const staged = require('node:child_process').execFileSync('git', ['diff', '--cached'], { encoding: 'utf8' });
if (staged.includes('${PLANTED}')) { console.error('found it'); process.exit(1); }
`);
      if (superprojectStaged) stageInSuperproject(superproject);
      writeFileSync(join(submodule, 'lib.txt'), `${PLANTED}\n`);
      gitIn(submodule, 'add', 'lib.txt');

      const refused = await commitAsIs(submodule);
      expect(refused.output).toContain('Secret scanning did not pass');
      expect(refused.output).toContain('found it');
      expect(gitIn(submodule, 'log', '-1', '--format=%s')).not.toBe('try');
    });
  });

  it('a repository inside the project: commits a good `commit -a`, refuses a half-staged file', async () => {
    const project = makeTempDir('vv-hook-');
    initRepo(project, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, [CONFIG_FILE]: sharedConfig('.'), '.gitignore': 'inner\n' });
    const inner = createInnerRepo(project);
    installHook(inner, makeTempDir('vv-hook-scratch-'), '.', 'pre-commit');

    writeFileSync(join(inner, 'source.txt'), 'two\n');
    const good = await commitAsIs(inner, '-a');
    expect(good.exitCode, good.output).toBe(0);
    expect(readLedgerRecords(project)).toHaveLength(1);

    gitIn(inner, 'commit', '--no-verify', '--amend', '-q', '-m', 'good');
    halfStage(inner, 'source.txt');
    expectHalfStagedRefusal(await commitAsIs(inner), inner, 'source.txt');
  });

  it('a linked worktree inside the main one, which alone has the config: refuses a half-staged file', async () => {
    const main = makeTempDir('vv-hook-');
    initRepo(main, { 'shared.txt': 'good\n', '.gitignore': `linked\n${CONFIG_FILE}\n`, 'check.cjs': CHECK_SHARED });
    writeFileSync(join(main, CONFIG_FILE), sharedConfig('.'));
    const linked = join(main, 'linked');
    gitIn(main, 'worktree', 'add', '-q', '-b', 'other', linked);
    installHook(main, makeTempDir('vv-hook-scratch-'), '.', 'pre-commit');
    halfStage(linked, 'shared.txt');
    expectHalfStagedRefusal(await commitAsIs(linked), linked, 'shared.txt');
  });
});

describe('the dependency lock check in a hook', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('works on other repositories, as a package manager does for a git dependency', async () => {
    const repo = makeTempDir('vv-hook-');
    initRepo(repo, {
      'check.cjs': CHECK_SHARED,
      'shared.txt': 'good\n',
      ...NPM_PROJECT,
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
    const good = await commit(repo, 'good');
    expect(good.exitCode, good.output).toBe(0);
    expect(existsSync(join(repo, '.git', 'installed'))).toBe(true);
    // The variables are back for what follows it
    expect(readLedgerRecords(repo).map(({ tree }) => tree)).toEqual([gitIn(repo, 'rev-parse', 'HEAD^{tree}')]);
  });
});

// Not a token: assembled here so that no scanner finds one in this file
const FAKE_TOKEN = `token = ghp_${'wWPw5k4aXcaT4fNP0UcnZwJUVFk6'}${'LO0pINUx'}\n`;

const scannedRepoIn = (folder: string): ((dir: string) => void) => repoTemplate({
  'shared.txt': 'good\n',
  '.gitignore': 'node_modules\n',
  [join(folder, 'check.cjs')]: CHECK_SHARED,
  [join(folder, CONFIG_FILE)]: sharedConfig(folder === '.' ? '.' : '..', { secretScanning: { enabled: true } }),
  [join(folder, '.secretlintrc.json')]: '{"rules":[{"id":"@secretlint/secretlint-rule-preset-recommend"}]}',
});
const SCANNED_REPOS = { '.': scannedRepoIn('.'), app: scannedRepoIn('app') };

/** A repository with its config in `folder`, and this repository's own secretlint. */
function createScannedRepo(folder: '.' | 'app'): string {
  const repo = makeTempDir('vv-hook-');
  SCANNED_REPOS[folder](repo);
  symlinkSync(fileURLToPath(new URL('../../../../node_modules', import.meta.url)), join(repo, folder, 'node_modules'), 'junction');
  return repo;
}

/** Make a fake gitleaks; returns the PATH that finds it. Like the real one, it diffs the folder it is given, and nothing above it. */
function installFakeGitleaks(): string {
  const tools = makeTempDir('vv-tools-');
  fakeCommand(tools, 'gitleaks', `if (process.argv.includes('--version')) process.exit(0);
const source = process.argv.includes('--source') ? process.argv[process.argv.indexOf('--source') + 1] : '.';
const staged = require('node:child_process').execFileSync('git', ['-C', source, 'diff', '--staged', '.'], { encoding: 'utf8' });
if (staged.includes('ghp_')) { console.error('found it'); process.exit(1); }
`);
  return `${tools}${delimiter}${process.env.PATH ?? ''}`;
}

/** Run pre-commit, which must refuse because a scanner found something. */
async function preCommitFindingSecrets(repo: string): Promise<Awaited<ReturnType<typeof spawnVv>>> {
  const run = await spawnVv(repo, ['pre-commit']);
  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).toContain('Secret scanning did not pass');
  expect(run.output).toContain('GITHUB_TOKEN');
  return run;
}

describe('secretlint on staged files', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  // Which names cannot be arguments is in secret-scanning.test.ts, one by one
  it.each([
    ['passed as arguments', ['plain.txt', 'logo.svg']],
    ['that cannot be arguments', ['!x', 'a{b,c}', '-x', 'a\u00A0b.txt', 'cafe\u0301(1).txt']],
  ])('finds the token in each of the files %s', async (_name, names) => {
    const repo = createScannedRepo('.');
    writeFiles(repo, { 'clean.txt': 'clean\n', ...Object.fromEntries(names.map((name) => [name, FAKE_TOKEN])) });
    gitIn(repo, 'add', '-A');
    const { output } = await preCommitFindingSecrets(repo);
    const reported = toForwardSlash(output.normalize()).split('\n').map((line) => basename(line.trim()));
    expect(reported).toEqual(expect.arrayContaining(names.map((name) => name.normalize())));
    expect(reported).not.toContain('clean.txt');
  });

  it('refuses a commit with a staged file that a sparse checkout left out, unless gitleaks reads it', async () => {
    const repo = createScannedRepo('.');
    writeFileSync(join(repo, 'absent.txt'), FAKE_TOKEN);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'update-index', '--skip-worktree', 'absent.txt');
    rmSync(join(repo, 'absent.txt'));
    const refused = await spawnVv(repo, ['pre-commit']);
    expect(refused.exitCode, refused.output).toBe(1);
    expect(refused.output).toContain('not on disk: absent.txt');
    expect(refused.output).not.toContain('Running validation');

    const env = { PATH: installFakeGitleaks() };
    writeFileSync(join(repo, '.gitleaksignore'), '');
    const read = await spawnVv(repo, ['pre-commit'], { env });
    expect(read.exitCode, read.output).toBe(1);
    expect(read.output).toContain('Tool: gitleaks');
    expect(read.output).toContain('found it');
  });

  it('commits a symlink to nowhere', async () => {
    const repo = createScannedRepo('.');
    // Staged as an object, since Windows may not let a test create a symlink
    writeFileSync(join(repo, 'target.txt'), 'nowhere');
    const target = gitIn(repo, 'hash-object', '-w', 'target.txt');
    rmSync(join(repo, 'target.txt'));
    gitIn(repo, 'update-index', '--add', '--cacheinfo', `120000,${target},link`);
    gitIn(repo, 'update-index', '--skip-worktree', 'link');
    const run = await spawnVv(repo, ['pre-commit']);
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain('Nothing to scan: only deletions, submodule pointers or broken symlinks');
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
    const env = { PATH: installFakeGitleaks() };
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

const copyPlainRepo = repoTemplate({ 'shared.txt': 'good\n', 'app/source.txt': 'source\n' });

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
    copyPlainRepo(repo);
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
      copyPlainRepo(dir);
      // As Git for Windows sets it for the machine, though there is no such branch here
      gitIn(dir, 'config', 'init.defaultBranch', 'master');
      gitIn(dir, 'branch', 'merged');
      gitIn(dir, 'remote', 'add', 'origin', 'https://github.invalid/none/none.git');
      return dir;
    }) as [string, string];

    const env = { GIT_DIR: join(named, '.git'), PATH: `${tools}${delimiter}${process.env.PATH ?? ''}` };
    const { exitCode, output } = await spawnVv(around, ['cleanup'], { env });
    expect(exitCode, output).toBe(0);
    expect(gitIn(around, 'branch', '--list', 'merged')).toContain('merged');
    expect(gitIn(named, 'branch', '--list', 'merged')).toBe('');
  });
});

/**
 * Commit with `git -c safe.directory=*` in someone else's repository: the lookup without git's variables is
 * refused. Without this machine's git config, which may trust every directory, as GitHub's runners do.
 */
async function commitUnfound(worktree: string, message: string): Promise<GitRun> {
  const noConfig = join(makeTempDir('vv-hook-config-'), 'gitconfig');
  writeFileSync(noConfig, '');
  return commit(worktree, message, ['-c', 'safe.directory=*'], {
    GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: noConfig,
  });
}

describe('vv in a hook whose working tree cannot be looked up', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it('validate runs the steps every time, records nothing and says why', async () => {
    const worktree = createHookedRepo({ command: 'validate', where: 'linked worktree', folder: 'app' });
    const why = /suite=default .*\(not recorded: the tree could not be hashed: .*dubious ownership.*\)$/m;

    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const good = await commitUnfound(worktree, 'good');
    expect(good.exitCode, good.output).toBe(0);
    expect(good.output).toMatch(why);
    expect(readLedgerRecords(worktree)).toEqual([]);

    writeFileSync(join(worktree, 'shared.txt'), 'broken\n');
    const broken = await commitUnfound(worktree, 'broken');
    expect(broken.output).toContain('FAILED suite=default');
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('good');
  });

  it('validate --check has no answer', async () => {
    const worktree = createHookedRepo({ command: 'validate --check; echo "check exited $?" >&2; false #', where: 'linked worktree', folder: 'app' });
    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const { output } = await commitUnfound(worktree, 'any');
    expect(output).toMatch(/^NOT VERIFIED .*the tree could not be hashed/m);
    expect(output).toContain('check exited 2');
  });

  it('pre-commit refuses the commit: it cannot tell whether files are half staged', async () => {
    const worktree = createHookedRepo({ command: 'pre-commit', where: 'linked worktree', folder: 'app' });
    writeFileSync(join(worktree, 'app', 'source.txt'), 'two\n');
    const refused = await commitUnfound(worktree, 'refused');
    expect(refused.output).toContain('Could not check for partially staged files');
    expect(refused.exitCode).not.toBe(0);
    expect(gitIn(worktree, 'log', '-1', '--format=%s')).toBe('init');
  });
});

describe('vv pre-commit from a subfolder, with relative paths in git\'s variables', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  let dir: string;

  beforeAll(() => {
    dir = makeTempDir('vv-hook-');
    initRepo(dir, { 'shared.txt': 'good\n', 'check.cjs': CHECK_SHARED, 'app/source.txt': 'one\n', [CONFIG_FILE]: sharedConfig('.') });
    halfStage(dir, join('app', 'source.txt'));
  });

  it.each([
    ['GIT_DIR', { GIT_DIR: '../.git' }],
    ['GIT_DIR and GIT_INDEX_FILE', { GIT_DIR: '../.git', GIT_INDEX_FILE: '../.git/index' }],
    ['GIT_DIR and GIT_WORK_TREE', { GIT_DIR: '../.git', GIT_WORK_TREE: '..' }],
    ['GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE', { GIT_DIR: '../.git', GIT_WORK_TREE: '..', GIT_INDEX_FILE: '.git/index' }],
  ])('%s: a half-staged file blocks the commit', async (_name, env) => {
    const run = await spawnVv(dir, ['pre-commit'], { cwd: 'app', env });
    expect(run.output).toContain('Partially staged files detected');
    expect(run.output).toContain('app/source.txt');
    expect(run.exitCode).toBe(1);
  });
});

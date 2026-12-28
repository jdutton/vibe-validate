import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { addNote, getGitTreeHash, LEDGER_REF, verifyRef, type NotesRef, type TreeHash } from '@vibe-validate/git';
import { listRunCacheTreeHashes, writeLedgerRecord, type LedgerRecord } from '@vibe-validate/history';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { historyCommand } from '../../src/commands/history.js';
import { executeCommandAndGetExitCode, setupCommanderTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { flushStdout, loseObject, printed, seedNote, seedNotes, setupLedgerRepo, written, type LedgerRepo } from '../helpers/ledger-repo.js';
import { gitIn } from '../helpers/marker-fixture.js';
import { createRequest, recordFor } from '../helpers/suite-fixtures.js';

const TREE_A = `aa${'1'.repeat(38)}`;
const TREE_B = `bb${'2'.repeat(38)}`;
const CURRENT_YEAR = new Date().getFullYear();
const OLD_REF = 'refs/notes/vibe-validate/validate';
const CONFIG = 'vibe-validate.config.yaml';

/** A record of `outcomes` about `tree`, finished on 2 January of `year`. */
function createRecord(tree: string, outcomes: Record<string, string>, overrides: Record<string, unknown> = {}, year = CURRENT_YEAR): LedgerRecord {
  return {
    ...recordFor(createRequest(), outcomes),
    display: { branch: 'main', headCommit: '9'.repeat(40), uncommittedChanges: false },
    startedAt: `${year}-01-02T10:00:00Z`,
    finishedAt: `${year}-01-02T10:00:05Z`,
    tree,
    ...overrides,
  } as LedgerRecord;
}

/** Append one such record to the ledger. */
async function record(...args: Parameters<typeof createRecord>): Promise<void> {
  const outcome = await writeLedgerRecord(args[0], () => createRecord(...args));
  expect(outcome.kind).toBe('committed');
}

/** Store a `vv run` result for `tree`. */
function cacheRun(tree: string, command: string, exitCode = 0): void {
  const note = JSON.stringify({ treeHash: tree, command, workdir: '', timestamp: `${CURRENT_YEAR}-01-03T10:00:00Z`, exitCode, durationSecs: 2 });
  addNote(`vibe-validate/run/${tree}/${encodeURIComponent(command)}` as NotesRef, tree as TreeHash, note);
}

/** A program of its own for each call: commander keeps the options of the last one. */
const history = (...args: string[]): Promise<number> => {
  const program = new Command().exitOverride();
  historyCommand(program);
  return executeCommandAndGetExitCode(program, ['history', ...args]);
};

/** The document of a `--yaml` run, whose stdout must hold nothing else. */
async function historyYaml(...args: string[]): Promise<any> {
  expect(await history(...args, '--yaml')).toBe(0);
  expect(printed('log')).toBe('');
  const stdout = written(process.stdout);
  expect(stdout.startsWith('---\n')).toBe(true);
  return parseYaml(stdout);
}

describe('history command', () => {
  let env: CommanderTestEnv;
  let repo: LedgerRepo;

  beforeEach(() => {
    repo = setupLedgerRepo();
    env = setupCommanderTest();
    flushStdout();
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
  });

  /** The printed line about `tree`. */
  const lineOf = (tree: string): string => printed('log').split('\n').find((line) => line.includes(tree.slice(0, 7))) ?? '';

  it('should register its subcommands and their options', () => {
    historyCommand(env.program);
    const [command] = env.program.commands;
    const options = Object.fromEntries((command?.commands ?? []).map((sub) => [sub.name(), sub.options.map(({ long }) => long)]));
    expect(options).toEqual({
      list: ['--limit', '--branch', '--run', '--yaml'],
      show: ['--all', '--yaml'],
      prune: ['--older-than', '--tree', '--all', '--run', '--dry-run'],
      health: [],
    });
  });

  describe('list', () => {
    it('should print one line per run, the newest first, with its suite', async () => {
      await record(TREE_A, { lint: 'failed' }, {}, CURRENT_YEAR - 2);
      await record(TREE_A, { lint: 'passed' }, { display: { branch: 'feat/x' }, request: { command: 'pre-commit', suite: 'commit', flags: [] } }, CURRENT_YEAR - 1);
      await record(TREE_B, { lint: 'failed' });

      expect(await history('list')).toBe(0);

      const lines = printed('log').split('\n').filter((line) => line.includes('suite='));
      expect(lines).toHaveLength(3);
      expect(lines[0]).toMatch(/ {2}bb22222 {2}main {18}✗ FAILED {2}\(5\.0s\) {2}suite=default$/);
      expect(lines[1]).toMatch(/ {2}aa11111 {2}feat\/x {16}✓ PASSED {2}\(5\.0s\) {2}suite=commit$/);
      expect(lines[2]).toMatch(/ {2}aa11111 {2}main {18}✗ FAILED {2}\(5\.0s\) {2}suite=default$/);
      expect(printed('log')).toContain('Total validation runs: 3');
      expect(printed('log')).toContain('Tree hashes tracked: 2');
    });

    it.each([
      ['whose passes were withheld', [createRecord(TREE_A, {}, { passesWithheld: 'tree-changed' })], 'passes not recorded: tree-changed'],
      ['whose line it cannot read', ['{"v":2,"runId":"newer"}'], 'not readable by this version: higher-version: 2'],
      ['with an outcome only a newer version knows', [createRecord(TREE_A, { lint: 'passed', unit: 'deferred' })], 'outcome "deferred" is not known to this version'],
    ])('should not show a run as passed %s', async (_what, lines, reason) => {
      seedNote(TREE_A, ...lines);
      expect(await history('list')).toBe(0);
      expect(lineOf(TREE_A)).toContain(`? NOT VERIFIED (${reason})`);
      expect(printed('log')).not.toContain('PASSED');
    });

    it.each([
      ['a line', [createRecord(TREE_A, { lint: 'passed' }), 'no record'] as const, ['✓ PASSED', '? NOT VERIFIED (not readable by this version: not-json)']],
      ['a whole note', [Buffer.from([0x7b, 0xc3, 0x28])] as [Buffer], ['? NOT VERIFIED (not readable by this version: not-utf8)']],
    ])('should show %s it cannot read as one line, after the runs it can date', async (_what, lines, expected) => {
      seedNote(TREE_A, ...lines);
      expect(await history('list')).toBe(0);
      const shown = printed('log').split('\n').filter((line) => line.includes('suite='));
      expect(shown).toHaveLength(expected.length);
      for (const [index, status] of expected.entries()) expect(shown[index]).toContain(status);
      expect(shown.at(-1)).toMatch(/^unknown time /);
    });

    it('should filter runs by branch, and count runs for the limit', async () => {
      await record(TREE_A, { lint: 'passed' }, {}, CURRENT_YEAR - 1);
      await record(TREE_A, { lint: 'passed' }, { display: { branch: 'other' } });
      await record(TREE_B, { lint: 'passed' }, { display: { branch: 'other' } });

      expect(await history('list', '--branch', 'main')).toBe(0);
      expect(lineOf(TREE_B)).toBe('');
      expect(lineOf(TREE_A)).not.toBe('');
      vi.mocked(console.log).mockClear();

      expect(await history('list', '--limit', '2')).toBe(0);
      expect(printed('log').match(/suite=/g)).toHaveLength(2);
      expect(printed('log')).toContain('Showing 2 of 3 runs');
      vi.mocked(console.log).mockClear();

      expect(await history('list', '--branch', 'nonexistent')).toBe(0);
      expect(printed('log')).toBe('No validation history found for branch: nonexistent');
    });

    it('should print the same runs as YAML', async () => {
      seedNote(TREE_B, createRecord(TREE_B, {}, { passesWithheld: 'no-lock' }));
      await record(TREE_A, { lint: 'passed' }, {}, CURRENT_YEAR - 1);

      const [first, second] = await historyYaml('list');

      expect(first).toMatchObject({
        treeHash: TREE_B,
        passed: false,
        verdict: 'not-verified',
        reason: 'passes not recorded: no-lock',
        result: { passed: false, summary: 'Not verified: passes not recorded: no-lock' },
      });
      expect(second).toMatchObject({
        treeHash: TREE_A,
        timestamp: `${CURRENT_YEAR - 1}-01-02T10:00:05Z`,
        duration: 5000,
        passed: true,
        verdict: 'passed',
        suite: 'default',
        branch: 'main',
        uncommittedChanges: false,
        result: { passed: true, summary: 'Validation passed', phases: [{ name: 'Checks', passed: true, durationSecs: 1, steps: [{ name: 'lint', outcome: 'passed' }] }] },
      });
    });

    it('should say when there is no history, in YAML as an empty list', async () => {
      expect(await history('list')).toBe(0);
      expect(printed('log')).toContain('No validation history found');
      vi.mocked(console.log).mockClear();
      expect(await historyYaml('list')).toEqual([]);
    });

    it.each(['-1', '1.5', 'all', ''])('should refuse --limit "%s"', async (limit) => {
      expect(await history('list', `--limit=${limit}`)).toBe(1);
      expect(printed('error')).toContain('--limit');
      expect(printed('log')).toBe('');
    });

    it('should list run cache entries with --run, filtered by command', async () => {
      cacheRun(TREE_A, 'npm test');
      cacheRun(TREE_B, 'npm run lint', 1);

      expect(await history('list', '--run')).toBe(0);
      expect(printed('log')).toContain('Total run cache entries: 2');
      expect(lineOf(TREE_B)).toContain('✗ FAILED');
      vi.mocked(console.log).mockClear();

      expect(await history('list', '--run', 'test')).toBe(0);
      expect(printed('log')).toContain('Command: npm test');
      expect(printed('log')).not.toContain('npm run lint');
      vi.mocked(console.log).mockClear();

      expect(await history('list', '--run', 'nonexistent')).toBe(0);
      expect(printed('log')).toContain('No run cache entries found matching command: nonexistent');
      vi.mocked(console.log).mockClear();

      expect(await historyYaml('list', '--run', 'lint')).toMatchObject([{ command: 'npm run lint', exitCode: 1 }]);
    });
  });

  describe('show', () => {
    it('should show the records in the order of the note, found by the abbreviated hash that list prints', async () => {
      await record(TREE_A, { lint: 'passed', build: 'failed' }, { runId: 'run-one' });
      await record(TREE_A, { lint: 'passed' }, { runId: 'run-two' }, CURRENT_YEAR - 3);

      expect(await history('show', TREE_A.slice(0, 7))).toBe(0);

      const output = printed('log');
      expect(output).toContain(`Validation History for Tree Hash: ${TREE_A}`);
      expect(output).toContain('Total Runs: 2');
      expect(output).toMatch(/Run #1 \(run-one\):\n {2}Status: ✗ FAILED[^]*✗ build: failed[^]*Run #2 \(run-two\):\n {2}Status: ✓ PASSED/);
    });

    it('should show how to discard a note it cannot read', async () => {
      seedNote(TREE_A, Buffer.from([0x7b, 0xc3, 0x28]));
      expect(await history('show', TREE_A)).toBe(0);
      expect(printed('log')).toMatch(/cannot be read \(not-utf8\)\. To discard it: \S+ history prune --tree aa1{38}/);
    });

    it('should name the trees that an abbreviated hash can mean', async () => {
      const other = `${TREE_A.slice(0, 10)}${'3'.repeat(30)}`;
      await record(TREE_A, { lint: 'passed' });
      cacheRun(other, 'npm test');
      expect(await history('show', TREE_A.slice(0, 7))).toBe(1);
      expect(printed('error')).toMatch(/tree hash aa11111 is ambiguous/);
      expect(printed('error')).toContain(TREE_A);
      expect(printed('error')).toContain(other);
    });

    it('should show a line it cannot read', async () => {
      seedNote(TREE_A, 'no record', createRecord(TREE_A, { lint: 'passed' }));
      expect(await history('show', TREE_A)).toBe(0);
      expect(printed('log')).toMatch(/Run #1 \(ledger line 1\):\n {2}Status: \? NOT VERIFIED \(not readable by this version: not-json\)/);
    });

    it('should print the records as YAML under validation.runs', async () => {
      seedNote(TREE_A, createRecord(TREE_A, { lint: 'failed' }), 'no record');

      const { treeHash, validation, runCache } = await historyYaml('show', TREE_A);

      expect(treeHash).toBe(TREE_A);
      expect(runCache).toBeUndefined();
      expect(validation.runs).toMatchObject([
        { passed: false, verdict: 'failed', result: { summary: 'lint failed', failedStep: 'lint', phases: [{ steps: [{ name: 'lint', passed: false, outcome: 'failed' }] }] } },
        { line: 2, passed: false, verdict: 'not-verified' },
      ]);
    });

    it('should default to the current tree', async () => {
      const { hash } = await getGitTreeHash();
      await record(hash, { lint: 'passed' });
      expect(await history('show')).toBe(0);
      expect(printed('log')).toContain(`Tree Hash: ${hash}`);
    });

    it('should show the run cache with --all, and on its own in a project without a config', async () => {
      cacheRun(TREE_A, 'npm test');
      expect(await historyYaml('show', TREE_A)).toMatchObject({ treeHash: TREE_A, runCache: [{ command: 'npm test' }] });

      writeFileSync(join(repo.dir, CONFIG), 'validation:\n  phases: []\n');
      expect(await history('show', TREE_A.slice(0, 7))).toBe(1);
      expect(printed('error')).toContain(`history show ${TREE_A} --all`);
      expect(await history('show', TREE_A.slice(0, 7), '--all')).toBe(0);
      expect(printed('log')).toContain('Total Cached Commands: 1');
      expect(printed('log')).not.toContain('Validation History for Tree Hash');

      await record(TREE_A, { lint: 'passed' });
      expect(await history('show', TREE_A, '--all')).toBe(0);
      expect(printed('log')).toContain('Validation History for Tree Hash');
      expect(printed('log')).toContain('Total Cached Commands: 1');
    });

    it.each(['nonexistent', TREE_B, 'bb22222'])('should exit 1 when nothing is recorded for %s', async (tree) => {
      await record(TREE_A, { lint: 'passed' });
      expect(await history('show', tree)).toBe(1);
      expect(printed('error')).toContain(`No validation history or run cache found for tree hash: ${tree}`);
    });
  });

  describe('prune', () => {
    const treesLeft = (): string[] => gitIn(repo.dir, 'ls-tree', '-r', '--name-only', LEDGER_REF).split('\n').map((path) => path.replace('/', ''));

    beforeEach(async () => {
      await record(TREE_A, { lint: 'passed' }, {}, CURRENT_YEAR - 2);
      await record(TREE_B, { lint: 'passed' }, { finishedAt: new Date().toISOString() });
    });

    it('should remove the notes older than 90 days, after a dry run that removes nothing', async () => {
      expect(await history('prune', '--dry-run')).toBe(0);
      expect(printed('log')).toContain('Would prune 1 tree hashes');
      expect(treesLeft()).toEqual([TREE_A, TREE_B]);

      expect(await history('prune')).toBe(0);
      expect(printed('log')).toContain('Pruned 1 tree hashes');
      expect(treesLeft()).toEqual([TREE_B]);

      expect(await history('prune', '--older-than', '30')).toBe(0);
      expect(printed('log')).toContain('No history older than 30 days found');
    });

    it('should remove the note of one tree', async () => {
      expect(await history('prune', '--tree', TREE_B)).toBe(0);
      expect(treesLeft()).toEqual([TREE_A]);
      expect(await history('prune', '--tree', TREE_B)).toBe(0);
      expect(printed('log')).toContain(`No history found for tree hash: ${TREE_B}`);
    });

    it.each([
      ['--older-than=-1'],
      ['--older-than=90 days'],
      ['--tree=aa11111'],
      [`--tree=${TREE_A}`, '--all'],
      [`--tree=${TREE_A}`, '--run'],
      ['--older-than=30', '--all'],
      ['--older-than=90', '--run'],
      ['30'],
      ['30', '--run'],
    ])('should exit 1 on %s %s, and remove nothing', async (...args) => {
      cacheRun(TREE_A, 'npm test');
      expect(await history('prune', ...args.filter((arg) => typeof arg === 'string'))).toBe(1);
      expect(printed('error') + written(process.stderr)).toMatch(/--(older-than|tree)|too many arguments/);
      expect(printed('log')).toBe('');
      expect(treesLeft()).toEqual([TREE_A, TREE_B]);
      expect(await listRunCacheTreeHashes()).toEqual([TREE_A]);
    });

    it('should delete only the ledger with --all, and say what it kept', async () => {
      cacheRun(TREE_A, 'npm test');
      gitIn(repo.dir, 'update-ref', OLD_REF, 'HEAD');

      expect(await history('prune', '--all', '--dry-run')).toBe(0);
      expect(printed('log')).toContain('Would prune 2 tree hashes');
      expect(verifyRef(LEDGER_REF)).toBe(true);

      expect(await history('prune', '--all')).toBe(0);

      expect(verifyRef(LEDGER_REF)).toBe(false);
      expect(printed('log')).toContain('Kept: the run cache');
      expect(printed('log')).toContain(`Kept: ${OLD_REF}`);
      expect(gitIn(repo.dir, 'for-each-ref', '--format=%(refname)', 'refs/notes/').split('\n')).toHaveLength(2);
      vi.mocked(console.log).mockClear();
      expect(await history('prune', '--all')).toBe(0);
      expect(printed('log')).toContain('No history to prune');
    });

    it('should remove only the run cache with --run, after a dry run that removes nothing', async () => {
      cacheRun(TREE_A, 'npm test');
      gitIn(repo.dir, 'update-ref', OLD_REF, 'HEAD');
      const refs = (): string[] => gitIn(repo.dir, 'for-each-ref', '--format=%(refname)').split('\n');
      const before = refs();

      expect(await history('prune', '--run', '--dry-run')).toBe(0);
      expect(printed('log')).toContain('Would prune 1 cached command(s)');
      expect(refs()).toEqual(before);

      expect(await history('prune', '--run')).toBe(0);
      expect(printed('log')).toContain('Pruned 1 cached command(s)');
      expect(refs()).toEqual(before.filter((ref) => !ref.includes('/run/')));
      expect(treesLeft()).toEqual([TREE_A, TREE_B]);
    });

    it('should exit 1 and name the lock file that is in the way', async () => {
      const lock = join(repo.dir, '.git', 'refs', 'vibe-validate', 'ledger.lock');
      writeFileSync(lock, '');
      const then = new Date(Date.now() - 120_000);
      utimesSync(lock, then, then);

      expect(await history('prune', '--tree', TREE_A)).toBe(1);

      expect(printed('error')).toMatch(/nothing was removed: .*ledger\.lock is 1[2-9]\ds old/);
      expect(treesLeft()).toEqual([TREE_A, TREE_B]);
    }, 30_000);
  });

  describe('with a damaged ledger', () => {
    beforeEach(() => record(TREE_A, { lint: 'passed' }));

    it.each([
      ['list'],
      ['show', TREE_A],
      ['show', TREE_B],
      ['prune'],
      ['prune', '--tree', TREE_A],
      ['health'],
    ])('should say so, and exit 1: %s %s', async (...args) => {
      loseObject(repo.dir, LEDGER_REF);
      expect(await history(...args.filter((arg) => typeof arg === 'string'))).toBe(1);
      expect(printed('error')).toMatch(/^Error [^:]+: .*refs\/vibe-validate\/ledger/);
      expect(printed('log')).not.toMatch(/No (validation )?history|healthy/);
      expect(verifyRef(LEDGER_REF)).toBe(true);
    });

    it.each([
      ['its commit', LEDGER_REF],
      ['a note', `${LEDGER_REF}:${TREE_A.slice(0, 2)}/${TREE_A.slice(2)}`],
    ])('should still delete it all, without %s', async (_what, revision) => {
      loseObject(repo.dir, revision);
      expect(await history('prune', '--all')).toBe(0);
      expect(verifyRef(LEDGER_REF)).toBe(false);
    });

    it('should not call a note without its content missing, and can remove it', async () => {
      loseObject(repo.dir, `${LEDGER_REF}:${TREE_A.slice(0, 2)}/${TREE_A.slice(2)}`);
      expect(await history('show', TREE_A)).toBe(1);
      expect(printed('error')).toMatch(/^Error showing history: .*refs\/vibe-validate\/ledger/);
      expect(await history('prune', '--tree', TREE_A)).toBe(0);
      expect(printed('log')).toContain('Pruned 1 tree hashes');
    });
  });

  describe('health', () => {
    it('should count the notes', async () => {
      await record(TREE_A, { lint: 'passed' });
      expect(await history('health')).toBe(0);
      expect(printed('log')).toContain('Total tree hashes: 1');
      expect(printed('log')).toContain('✓ History is healthy');
    });

    it('should recommend pruning above 1000 notes', async () => {
      seedNotes(1001);
      expect(await history('health')).toBe(0);
      expect(printed('log')).toContain('Total tree hashes: 1001');
      expect(printed('log')).toContain('Consider pruning: vibe-validate history prune --older-than 90');
      expect(printed('log')).not.toContain('healthy');
    });
  });
});

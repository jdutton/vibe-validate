import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { commitTree, getGitTreeHash, LEDGER_REF, mkTree, updateRefCas, type TreeHashResult } from '@vibe-validate/git';
import type { LedgerRecord } from '@vibe-validate/history';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { showSnapshotVerboseHelp, snapshotCommand } from '../../src/commands/snapshot.js';
import { buildRequest } from '../../src/utils/request.js';
import {
  executeCommandAndGetExitCode,
  getCommandByName,
  setupCommanderTest,
  type CommanderTestEnv,
} from '../helpers/commander-test-setup.js';
import { createLedgerConfig, loseObject, printed, seedNote, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { gitIn } from '../helpers/marker-fixture.js';
import { recordFor } from '../helpers/suite-fixtures.js';

/** A record of `suite` for the current tree. */
function createRecord(hash: TreeHashResult, suite: string, outcomes: Record<string, string>, overrides: Record<string, unknown> = {}): LedgerRecord {
  return { ...recordFor(buildRequest(createLedgerConfig(), process.cwd(), suite, hash), outcomes), ...overrides } as LedgerRecord;
}

async function snapshot(program: Command, ...args: string[]): Promise<string> {
  expect(await executeCommandAndGetExitCode(program, ['snapshot', ...args])).toBe(0);
  return printed('log');
}

describe('snapshot command', () => {
  let env: CommanderTestEnv;
  let repo: LedgerRepo;
  let hash: TreeHashResult;

  beforeEach(async () => {
    repo = setupLedgerRepo();
    hash = await getGitTreeHash();
    env = setupCommanderTest();
    snapshotCommand(env.program);
  });

  afterEach(() => {
    env.cleanup();
    repo.cleanup();
  });

  it('should register the command with --verbose', () => {
    const command = getCommandByName(env.program, 'snapshot');
    expect(command?.description()).toBe('Show current worktree snapshot and recovery instructions');
    expect(command?.options.map(({ flags }) => flags)).toEqual(['-v, --verbose']);
  });

  it('should show the tree hash and how to recover files from it', async () => {
    const output = await snapshot(env.program);
    expect(output).toContain(`Snapshot: ${hash.hash}`);
    expect(output).toContain('Validation Status: Not yet validated');
    for (const command of ['git ls-tree', 'git show', 'git restore']) expect(output).toContain(command);
    expect(output).not.toContain('What is a snapshot?');
  });

  it('should print a restore command that brings the files back and leaves the index alone', async () => {
    writeFileSync(join(repo.dir, 'staged.txt'), 'staged');
    gitIn(repo.dir, 'add', 'staged.txt');
    writeFileSync(join(repo.dir, 'staged.txt'), 'wanted');
    const output = await snapshot(env.program);
    const index = gitIn(repo.dir, 'ls-files', '--stage');
    writeFileSync(join(repo.dir, 'staged.txt'), 'broken');

    const [, args = ''] = /git (restore --source=[0-9a-f]{40} .*)/.exec(output) ?? [];
    gitIn(repo.dir, ...args.split(' '));

    expect(readFileSync(join(repo.dir, 'staged.txt'), 'utf8')).toBe('wanted');
    expect(gitIn(repo.dir, 'ls-files', '--stage')).toBe(index);
  });

  it('should say how to find an earlier snapshot, and that git deletes snapshots', async () => {
    const output = await snapshot(env.program);
    showSnapshotVerboseHelp();
    const help = printed('log').slice(output.length);
    for (const text of [output, help]) {
      expect(text).toContain('history list');
      expect(text).toMatch(/git (?:itself )?deletes/);
      expect(text).not.toContain('read-tree');
    }
  });

  it('should explain snapshots with --verbose', async () => {
    expect(await snapshot(env.program, '--verbose')).toContain('What is a snapshot?');
  });

  it('should show the newest record as passed, with its suite', async () => {
    seedNote(hash.hash, createRecord(hash, 'default', { lint: 'failed' }), createRecord(hash, 'commit', { lint: 'passed' }));
    const output = await snapshot(env.program);
    expect(output).toMatch(/Validation Status: .*✅ Passed/);
    expect(output).toMatch(/Last validated: .* \(suite commit\)/);
    expect(output).not.toContain('detailed error information');
  });

  it('should show the newest record as failed, with the state command of its suite', async () => {
    seedNote(hash.hash, createRecord(hash, 'default', { lint: 'passed' }), createRecord(hash, 'commit', { lint: 'failed' }));
    const output = await snapshot(env.program);
    expect(output).toMatch(/Validation Status: .*❌ Failed/);
    expect(output).toMatch(/Run '\S+ state --suite commit' for detailed error information/);
  });

  it.each([
    ['a pass that was withheld', (): Parameters<typeof seedNote>[1] => createRecord(hash, 'default', {}, { passesWithheld: 'tree-changed' }), 'passes not recorded: tree-changed'],
    ['a line it cannot read', () => 'no record', 'not readable by this version: not-json'],
    ['a note it cannot read', () => Buffer.from([0x7b, 0xc3, 0x28]), 'not readable by this version: not-utf8'],
  ])('should not show %s as passed', async (_what, line, reason) => {
    seedNote(hash.hash, line() as string);
    const output = await snapshot(env.program);
    expect(output).toMatch(/Validation Status: .*❔ Not verified/);
    expect(output).toContain(reason);
    expect(output).not.toContain('Passed');
  });

  it('should still show how to recover files when the ledger cannot be read', async () => {
    // A directory where the note should be
    const directory = (name: string, oid: string): string => mkTree([{ mode: '040000', type: 'tree', oid, name }]);
    const top = directory(hash.hash.slice(0, 2), directory(hash.hash.slice(2), mkTree([])));
    updateRefCas(LEDGER_REF, commitTree(top, 'damaged'), null, 'damaged');

    const output = await snapshot(env.program);

    expect(output).toMatch(/Validation Status: .*❔ Not verified \(the ledger could not be read: /);
    expect(output).toContain('git restore');
    expect(output).not.toContain('Passed');
  });

  it('should not call a tree unvalidated when the commit of the ledger is missing', async () => {
    seedNote(hash.hash, createRecord(hash, 'default', { lint: 'passed' }));
    loseObject(repo.dir, LEDGER_REF);
    expect(await snapshot(env.program)).toMatch(/Validation Status: .*❔ Not verified \(the ledger could not be read: refs\/vibe-validate\/ledger/);
  });

  it('should exit 1 when git cannot hash the tree', async () => {
    writeFileSync(join(repo.dir, '.git', 'index'), 'damaged');
    expect(await executeCommandAndGetExitCode(env.program, ['snapshot'])).toBe(1);
  });
});

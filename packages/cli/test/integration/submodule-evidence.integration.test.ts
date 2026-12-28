/**
 * What the ledger may answer when submodule state cannot be established, in a
 * real repository (spec 2.2): a registered submodule beside an unregistered
 * embedded one.
 *
 * git hashes a submodule as its commit, so an edit inside one leaves the outer
 * tree hash unchanged; only the submodule map can tell the two states apart.
 * Proven on the layer the commands use (getGitTreeHash, buildRequest, the
 * ledger writer and decide()), then through the spawned CLI.
 */

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { executeGitCommand, getGitTreeHash, readLedgerNote } from '@vibe-validate/git';
import { decide, withholdPasses, writeLedgerRecord, type Decision } from '@vibe-validate/history';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildRequest, type BuiltRequest } from '../../src/utils/request.js';
import { checkExitCodeFor, outcomeOf } from '../../src/utils/verdict.js';
import { initializeGitRepo } from '../helpers/integration-setup-helpers.js';
import { addEmbeddedRepo, createFixture, expectVerdict, gitIn, markerSteps, readLedgerRecords, removeFixtures, SCENARIO_TIMEOUT_MS } from '../helpers/marker-fixture.js';
import { ALL_PASSED, createSuiteConfig, recordFor } from '../helpers/suite-fixtures.js';

const REGISTERED = join('libs', 'registered');
const originalCwd = process.cwd();
let scratch: string;
let repo: string;

function git(cwd: string, ...args: string[]): void {
  executeGitCommand(['-C', cwd, ...args], { suppressStderr: true, scrubGitEnv: true });
}

function createCommittedRepo(dir: string, file: string): string {
  mkdirSyncReal(dir, { recursive: true });
  initializeGitRepo(dir);
  writeFileSync(join(dir, file), 'content\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Hash the repository as it is now and build the request a command would. */
async function requestNow(): Promise<{ request: BuiltRequest; cause: string | undefined }> {
  const hash = await getGitTreeHash();
  return { request: buildRequest(createSuiteConfig(), repo, 'default', hash), cause: hash.submoduleUnknownCause };
}

async function answerNow(request: BuiltRequest): Promise<Decision> {
  return decide(request.decision, await readLedgerNote(request.decision.tree));
}

function editRegisteredSubmodule(): void {
  appendFileSync(join(repo, REGISTERED, 'lib.txt'), 'edited after the pass\n');
}

beforeEach(() => {
  scratch = mkdtempSync(join(normalizedTmpdir(), 'vv-submodule-evidence-'));
  const library = createCommittedRepo(join(scratch, 'library'), 'lib.txt');
  repo = createCommittedRepo(join(scratch, 'repo'), 'main.txt');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'libs/registered');
  git(repo, 'commit', '-q', '-m', 'add submodule');
  process.chdir(repo);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(scratch, { recursive: true, force: true });
});

describe('an edit inside a registered submodule after a pass', () => {
  it('is not covered when every submodule is registered: the map changed', async () => {
    const before = await requestNow();
    await writeLedgerRecord(before.request.decision.tree, () => recordFor(before.request, ALL_PASSED));
    expect((await answerNow(before.request)).kind).toBe('hit');

    editRegisteredSubmodule();
    const after = await requestNow();
    expect(after.request.decision.tree).toBe(before.request.decision.tree);
    expect(await answerNow(after.request)).toMatchObject({ kind: 'miss', covered: new Map() });
  });

  it('is not covered beside an unregistered embedded repository, even if a pass was recorded', async () => {
    createCommittedRepo(join(repo, 'embedded'), 'inner.txt');
    const before = await requestNow();
    expect(before.request.decision.submodules).toBe('unknown');
    expect(before.cause).toContain('embedded');

    // The writer has no pass to record for this run
    const passed = recordFor(before.request, ALL_PASSED);
    expect(withholdPasses(passed, ['submodule-state-unknown'])).toBeNull();

    // Even a record that kept its passes answers nothing, before or after the edit
    await writeLedgerRecord(before.request.decision.tree, () => passed);
    editRegisteredSubmodule();
    const after = await requestNow();
    expect(after.request.decision.tree).toBe(before.request.decision.tree);
    for (const { request } of [before, after]) {
      const decision = await answerNow(request);
      expect(decision.covered.size).toBe(0);
      expect(decision.kind === 'miss' && [...decision.uncovered.values()].map(({ code }) => code)).toEqual(
        Object.keys(ALL_PASSED).map(() => 'submodule-state-unknown'),
      );
      expect(checkExitCodeFor(outcomeOf(request.decision.required, decision))).toBe(2);
    }
  });
});

describe('vv validate beside an unregistered embedded repository', { timeout: SCENARIO_TIMEOUT_MS }, () => {
  afterAll(removeFixtures);

  it('runs every time, records no pass, and does not answer an edit inside the registered submodule', async () => {
    const fx = createFixture(markerSteps([{ name: 'p' }]));
    gitIn(fx.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', join(scratch, 'library'), 'libs/registered');
    gitIn(fx.dir, 'commit', '-q', '-m', 'add submodule');

    // Control: every submodule registered, so the pass is recorded and answers
    expect((await fx.vv(['validate'])).steps).toEqual(['p']);
    expect((await fx.vv(['validate'])).steps).toEqual([]);

    addEmbeddedRepo(fx, 'embedded');
    const recordsBefore = readLedgerRecords(fx.dir).length;
    for (const edit of [false, true]) {
      if (edit) appendFileSync(join(fx.dir, REGISTERED, 'lib.txt'), 'edited after the pass\n');
      const run = await fx.vv(['validate']);
      expect(run.exitCode, run.output).toBe(0);
      expect(run.steps).toEqual(['p']);
      expectVerdict(run, 'PASSED', 'default', { executed: 1, cached: 0 });
      expect(run.output).toContain('not recorded: submodule state unknown');
      expect(run.output).toContain('embedded');
      expect((await fx.vv(['validate', '--check'])).exitCode).toBe(2);
    }
    expect(readLedgerRecords(fx.dir)).toHaveLength(recordsBefore);
  });
});

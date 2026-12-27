/**
 * What the ledger may answer when submodule state cannot be established, in a
 * real repository (spec 2.2): a registered submodule beside an unregistered
 * embedded one.
 *
 * git hashes a submodule as its commit, so an edit inside one leaves the outer
 * tree hash unchanged; only the submodule map can tell the two states apart. No
 * command reads the ledger yet, so this goes through the layer they will use:
 * getGitTreeHash, buildRequest, the ledger writer and decide().
 */

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { executeGitCommand, getGitTreeHash, readLedgerNote } from '@vibe-validate/git';
import { decide, withholdPasses, writeLedgerRecord, type Decision } from '@vibe-validate/history';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildRequest, type BuiltRequest } from '../../src/utils/request.js';
import { checkExitCodeFor, outcomeOf } from '../../src/utils/verdict.js';
import { initializeGitRepo } from '../helpers/integration-setup-helpers.js';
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

function answerNow(request: BuiltRequest): Decision {
  return decide(request.decision, readLedgerNote(request.decision.tree));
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
    expect(answerNow(before.request).kind).toBe('hit');

    editRegisteredSubmodule();
    const after = await requestNow();
    expect(after.request.decision.tree).toBe(before.request.decision.tree);
    expect(answerNow(after.request)).toMatchObject({ kind: 'miss', covered: new Map() });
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
      const decision = answerNow(request);
      expect(decision.covered.size).toBe(0);
      expect(decision.kind === 'miss' && [...decision.uncovered.values()].map(({ code }) => code)).toEqual(
        Object.keys(ALL_PASSED).map(() => 'submodule-state-unknown'),
      );
      expect(checkExitCodeFor(outcomeOf(request.decision.required, decision))).toBe(2);
    }
  });
});

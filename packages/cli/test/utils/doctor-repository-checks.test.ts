import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { LEDGER_REF } from '@vibe-validate/git';
import { mkdirSyncReal } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkCiSuite, checkLedger, checkOldHistory, checkSubmodules } from '../../src/utils/doctor-repository-checks.js';
import { createLedgerConfig, recordOutcomes, setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { addEmbeddedRepo, gitIn, runGit, writeFiles } from '../helpers/marker-fixture.js';

const OLD_REF = 'refs/notes/vibe-validate/validate';
const CI_RUNS_COMMIT = { ci: { suite: 'commit' } };

/** Write the old ref with a commit made `daysAgo` days ago. */
async function writeOldRef(dir: string, daysAgo: number): Promise<void> {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const { stdout } = await runGit(dir, ['commit-tree', 'HEAD^{tree}', '-m', 'notes'], { GIT_COMMITTER_DATE: date });
  gitIn(dir, 'update-ref', OLD_REF, stdout.trim());
}

describe('doctor checks of the repository', () => {
  let repo: LedgerRepo;

  beforeEach(() => {
    repo = setupLedgerRepo();
  });

  afterEach(() => {
    repo.cleanup();
  });

  describe('checkLedger', () => {
    it('should count the tree hashes, none without a ledger', async () => {
      expect(checkLedger()).toMatchObject({ passed: true, message: '0 tree hashes tracked, history is healthy' });
      await recordOutcomes(createLedgerConfig(), { lint: 'passed' });
      expect(checkLedger()).toMatchObject({ passed: true, message: '1 tree hashes tracked, history is healthy' });
    });

    it('should fail when git cannot read the ledger, with the command that discards it', async () => {
      await recordOutcomes(createLedgerConfig(), { lint: 'passed' });
      rmSync(join(repo.dir, '.git', 'objects'), { recursive: true });
      mkdirSyncReal(join(repo.dir, '.git', 'objects'));

      const { passed, message, suggestion } = checkLedger();

      expect(passed).toBe(false);
      expect(message).toContain(`${LEDGER_REF} cannot be read`);
      expect(suggestion).toContain('history prune --all');
    });
  });

  describe('checkOldHistory', () => {
    it('should name an old ref written in the last 14 days, and delete nothing', async () => {
      await writeOldRef(repo.dir, 3);
      const { passed, message, suggestion } = checkOldHistory();
      expect(passed).toBe(true);
      expect(message).toBe(`a worktree or clone on 0.20.x wrote ${OLD_REF} 3 days ago`);
      expect(suggestion).toMatch(/upgrade/i);
      expect(gitIn(repo.dir, 'for-each-ref', OLD_REF)).not.toBe('');
    });

    it('should not mention one that is idle, or none', async () => {
      expect(checkOldHistory().suggestion).toBeUndefined();
      await writeOldRef(repo.dir, 30);
      expect(checkOldHistory().suggestion).toBeUndefined();
    });
  });

  describe('checkSubmodules', () => {
    it('should name every submodule entry that .gitmodules does not', async () => {
      expect(await checkSubmodules()).toEqual({ name: 'Submodule state', passed: true, message: 'Known' });
      for (const path of ['libs/one', 'libs/two']) addEmbeddedRepo(repo, path);

      const { passed, message, suggestion } = await checkSubmodules();

      expect(passed).toBe(true);
      expect(message).toMatch(/^Unknown, so no pass is recorded and vv run caches nothing: .*libs\/one.*libs\/two/);
      expect(suggestion).toContain('.gitmodules');
    });
  });

  describe('checkCiSuite', () => {
    const workflows = {
      '.github/workflows/validate.yml': 'jobs:\n  a:\n    steps:\n      - run: npm run validate -- --suite commit\n',
      '.github/workflows/own.yaml': 'jobs:\n  a:\n    steps:\n      - run: |\n          npm ci\n          npm run validate\n',
    };
    const check = (overrides: Record<string, unknown> = {}) => checkCiSuite(createLedgerConfig(overrides), repo.dir);

    it('should name each workflow line without --suite, also when the sync check is disabled', () => {
      writeFiles(repo.dir, { ...workflows, 'package-lock.json': '{}' });
      const { passed, message, suggestion } = check({ ci: { suite: 'commit', disableWorkflowCheck: true } });
      expect(passed).toBe(true);
      expect(message).toBe('ci.suite is commit, but these lines run the default suite:\n     .github/workflows/own.yaml:6: npm run validate');
      expect(suggestion).toBe('Name the suite: npm run validate -- --suite commit');
    });

    it('should have nothing to say when every line names it, or CI runs the default suite', () => {
      expect(check(CI_RUNS_COMMIT).suggestion).toBeUndefined();
      writeFiles(repo.dir, { '.github/workflows/validate.yml': workflows['.github/workflows/validate.yml'] });
      expect(check(CI_RUNS_COMMIT).suggestion).toBeUndefined();
      writeFiles(repo.dir, workflows);
      expect(check().suggestion).toBeUndefined();
    });
  });
});

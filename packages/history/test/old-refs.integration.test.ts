/**
 * Idle cleanup of the 0.20.x notes refs against a real `git`, on both ref
 * backends (spec 2.12 "Old refs", 3.2 "Old refs and doctor").
 *
 * Fixtures port the legacy-notes-ref integration test: 0.20.x recorded runs as
 * git notes under `refs/notes/vibe-validate/validate` (and, before 0.15, under
 * `.../runs`), written here with `git notes --ref=... add` at a chosen
 * committer date so a tip can be idle or young.
 */

import { describe, beforeEach, expect, it } from 'vitest';

import { cleanupOldRefs, listOldRefs } from '../src/old-refs.js';

import {
  BACKENDS,
  createCommit,
  runGit,
  setupRepository,
  skipUnsupportedBackend,
  useScratchRepositories,
  type Backend,
} from './helpers/ledger-repo.js';

const DAY_MS = 86_400_000;
const VALIDATE_REF = 'refs/notes/vibe-validate/validate';
const RUNS_REF = 'refs/notes/vibe-validate/runs';
const LEVELED_REF = 'refs/notes/vibe-validate/leveled-runs';
const RUN_CACHE_REF = `refs/notes/vibe-validate/run/${'5'.repeat(40)}/abc123`;

const scratch = useScratchRepositories('vv-old-refs-');

/** A 0.20.x-style note under `ref` on `target`, committed `daysAgo` days before now. */
function addOldNote(repo: string, ref: string, target: string, daysAgo: number): void {
  const date = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  const note = `treeHash: ${target}\nruns:\n  - id: run-${daysAgo}\n    passed: true\n`;
  runGit(repo, ['notes', `--ref=${ref}`, 'add', '-f', '-m', note, target], { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
}

/** Every ref under refs/notes/, in for-each-ref order. */
function listNotesRefs(repo: string): string[] {
  return runGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/notes/']).split('\n').filter((line) => line.length > 0);
}

/** A repository with both old refs (ages in days), a run-cache ref and #192's leveled-runs ref, all long idle. */
function setupOldRefs(backend: Backend, validateAge: number, runsAge: number): { repo: string; target: string } {
  const repo = setupRepository(scratch(), backend);
  const target = createCommit(repo, 400);
  addOldNote(repo, VALIDATE_REF, target, validateAge);
  addOldNote(repo, RUNS_REF, target, runsAge);
  addOldNote(repo, LEVELED_REF, target, 400);
  runGit(repo, ['update-ref', RUN_CACHE_REF, createCommit(repo, 400)]);
  return { repo, target };
}

describe.each<Backend>(BACKENDS)('old notes refs (%s refs)', (backend) => {
  beforeEach((context) => skipUnsupportedBackend(backend, context));

  it('idle refs go in one transaction; run/* and leveled-runs are untouched', () => {
    const { repo } = setupOldRefs(backend, 30, 200);
    cleanupOldRefs();
    expect(listNotesRefs(repo)).toEqual([LEVELED_REF, RUN_CACHE_REF]);
  });

  it('a young ref blocks the cleanup: nothing is deleted', () => {
    const { repo } = setupOldRefs(backend, 3, 200);
    cleanupOldRefs();
    expect(listNotesRefs(repo)).toEqual([LEVELED_REF, RUN_CACHE_REF, RUNS_REF, VALIDATE_REF]);
    expect(listOldRefs().map(({ ref, ageDays, idle }) => ({ ref, ageDays, idle }))).toEqual([
      { ref: RUNS_REF, ageDays: 200, idle: true },
      { ref: VALIDATE_REF, ageDays: 3, idle: false },
    ]);
  });

  it('a 0.20.x write between the listing and the transaction fails it; the next run deletes both', () => {
    const { repo, target } = setupOldRefs(backend, 30, 200);
    cleanupOldRefs(Date.now(), { afterList: () => addOldNote(repo, VALIDATE_REF, target, 20) });
    expect(listNotesRefs(repo)).toEqual([LEVELED_REF, RUN_CACHE_REF, RUNS_REF, VALIDATE_REF]);

    cleanupOldRefs();
    expect(listNotesRefs(repo)).toEqual([LEVELED_REF, RUN_CACHE_REF]);
  });

  it('with no old refs nothing happens and nothing throws', () => {
    const repo = setupRepository(scratch(), backend);
    expect(() => cleanupOldRefs()).not.toThrow();
    expect(listNotesRefs(repo)).toEqual([]);
  });
});

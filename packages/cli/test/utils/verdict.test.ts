/**
 * Exit codes and verdict wording (spec 2.9): verdict.ts is the only place that
 * decides either.
 */

import { StepOutcomeSchema, type ValidationResult } from '@vibe-validate/core';
import { KNOWN_OUTCOMES } from '@vibe-validate/history';
import { describe, expect, it } from 'vitest';

import {
  checkExitCodeFor,
  describeCommit,
  describeCoverage,
  describeInterference,
  describeUncovered,
  executedVerdict,
  exitCodeFor,
  formatVerdictLine,
  hasVerdictLine,
  outcomeOf,
  recordingStatus,
  verdictReasons,
  type NotRecorded,
  type Outcome,
} from '../../src/utils/verdict.js';
import { ALL_PASSED, createRequest, createRun, createTreeHash, decideFrom, NOW, recordFor, RUN_ID } from '../helpers/suite-fixtures.js';

const HOLDER = { pid: 4242, startTime: '2026-11-13T10:22:05Z', treeHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
const EXECUTED_PASS: Outcome = { kind: 'executed', run: createRun(true) };
const EXECUTED_FAIL: Outcome = { kind: 'executed', run: createRun(false) };

/** The outcome of a read-only command over a ledger holding `outcomes`. */
function outcomeFor(outcomes?: Record<string, string>, request = createRequest()): Outcome {
  return outcomeOf(request.decision.required, outcomes ? decideFrom(request, recordFor(request, outcomes)) : decideFrom(request));
}

describe('exitCodeFor and checkExitCodeFor', () => {
  const ROWS: Array<{ name: string; outcome: Outcome; validate: number; preCommit: number; check: number }> = [
    { name: 'every step covered', outcome: { kind: 'hit' }, validate: 0, preCommit: 0, check: 0 },
    { name: 'executed and passed', outcome: EXECUTED_PASS, validate: 0, preCommit: 0, check: 0 },
    { name: 'executed and failed', outcome: EXECUTED_FAIL, validate: 1, preCommit: 1, check: 1 },
    { name: 'dependency lock check failed', outcome: { kind: 'dependency-check-failed' }, validate: 1, preCommit: 1, check: 1 },
    { name: 'a recorded failure', outcome: { kind: 'uncovered', recordedFailure: true, reasons: [] }, validate: 1, preCommit: 1, check: 1 },
    // --check keeps the 2 it has always used for "no recorded answer"
    { name: 'never ran', outcome: { kind: 'uncovered', recordedFailure: false, reasons: [] }, validate: 1, preCommit: 1, check: 2 },
    { name: 'outside a repository', outcome: { kind: 'not-a-git-repository' }, validate: 1, preCommit: 1, check: 2 },
    // --no-wait exists only on validate, so nothing else may exit 3
    { name: 'another run holds the lock', outcome: { kind: 'lock-held', holder: HOLDER }, validate: 3, preCommit: 1, check: 2 },
  ];

  it.each(ROWS)('$name', ({ outcome, validate, preCommit, check }) => {
    expect(exitCodeFor('validate', outcome)).toBe(validate);
    expect(exitCodeFor('pre-commit', outcome)).toBe(preCommit);
    expect(checkExitCodeFor(outcome)).toBe(check);
    expect(exitCodeFor('state', outcome)).toBe(0);
  });
});

describe('outcomeOf', () => {
  it('is a hit when every step is covered', () => {
    expect(outcomeFor(ALL_PASSED)).toEqual({ kind: 'hit' });
  });

  it.each(['failed', 'killed', 'timed-out'])('%s is a recorded failure, even beside steps that never ran', (outcome) => {
    expect(outcomeFor({ lint: outcome })).toMatchObject({ kind: 'uncovered', recordedFailure: true });
  });

  it('a step that vv stopped is no answer, not a failure', () => {
    const outcome = outcomeFor({ ...ALL_PASSED, lint: 'stopped' });
    expect(outcome).toMatchObject({ kind: 'uncovered', recordedFailure: false });
    expect(checkExitCodeFor(outcome)).toBe(2);
  });

  it('an outcome this version does not know is no answer, not a failure', () => {
    const outcome = outcomeFor({ ...ALL_PASSED, lint: 'vacuous' });
    expect(outcome).toEqual({
      kind: 'uncovered',
      recordedFailure: false,
      reasons: [`outcome "vacuous" recorded in run ${RUN_ID} is not known to this version, nothing executed: lint`],
    });
    expect(checkExitCodeFor(outcome)).toBe(2);
  });

  it('is only uncovered when nothing was recorded', () => {
    expect(outcomeFor()).toEqual({ kind: 'uncovered', recordedFailure: false, reasons: ['never ran: typecheck, lint, build, evals'] });
  });
});

/** The line for a ledger holding one record per entry of `runs`, oldest first. */
function coverageLineFor(...runs: Array<[outcomes: Record<string, string>, run?: { runId: string; finishedAt: string }]>): string {
  const request = createRequest();
  const records = runs.map(([outcomes, run]) => ({ ...recordFor(request, outcomes), ...run }));
  return describeCoverage(request.decision.required, decideFrom(request, ...records), NOW);
}

describe('describeCoverage', () => {
  it('names the run that covers every step, and its age', () => {
    expect(coverageLineFor([ALL_PASSED])).toBe(`covered (run ${RUN_ID}, 2h ago)`);
  });

  it('counts the runs when it took several, and names the one that finished last', () => {
    const { typecheck, lint, ...rest } = ALL_PASSED;
    const older = { runId: 'older', finishedAt: '2026-11-13T09:23:12Z' };
    const newer = { runId: 'newer', finishedAt: '2026-11-13T11:23:12Z' };
    const line = 'covered (2 runs, last newer, 1h ago)';
    expect(coverageLineFor([{ typecheck, lint }, older], [rest, newer])).toBe(line);
    expect(coverageLineFor([rest, older], [{ typecheck, lint }, newer])).toBe(line);
  });

  it('counts the steps nothing answers, by reason', () => {
    expect(coverageLineFor()).toBe('uncovered, 4 steps: never ran');
    expect(coverageLineFor([{ typecheck: 'passed', lint: 'passed', build: 'passed' }])).toBe('uncovered, 1 step: never ran');
  });

  it('is not failed by a step that was only stopped', () => {
    expect(coverageLineFor([{ ...ALL_PASSED, lint: 'stopped' }])).toBe(`uncovered, 1 step: stopped in run ${RUN_ID}`);
  });

  it('says failed when a step is recorded as failed', () => {
    expect(coverageLineFor([{ typecheck: 'stopped', lint: 'failed' }])).toBe(
      `failed, 1 step: stopped in run ${RUN_ID}, 1 step: recorded failure in run ${RUN_ID}, 2 steps: never ran`,
    );
  });

  it('is not failed by an outcome this version does not know', () => {
    expect(coverageLineFor([{ ...ALL_PASSED, lint: 'vacuous' }])).toMatch(/^uncovered, 1 step: outcome /);
  });
});

describe('describeCommit', () => {
  const covered = { commitSuite: 'commit', commitSuitePassed: true, isWhatWasChecked: true, unstagedFiles: [], untrackedFiles: [], submodules: [] };

  it('is safe when the commit suite passed on what is staged', () => {
    expect(describeCommit(covered)).toEqual({ safe: true, text: 'Safe to commit.' });
  });

  it.each([
    ['another suite passed', { commitSuitePassed: false }, 'A commit also needs suite commit: vibe-validate validate --suite commit'],
    ['files changed', { changed: ['a.txt', 'b.txt'] }, 'Files changed during the run, so what is staged is not what passed. Stage them and run again: a.txt, b.txt'],
    ['files changed, and git could not list them', { changed: [] }, 'Files changed during the run, so what is staged is not what passed. Stage them and run again'],
    ['nobody knows whether files changed', { changed: 'unknown' as const }, 'It is not known whether files changed during the run'],
    ['the commit differs, and nothing explains it', { isWhatWasChecked: false }, 'The commit differs from what was checked'],
    ['git could not compare', { isWhatWasChecked: undefined }, 'The commit could not be compared with what was checked'],
    ['a submodule has changes', { submodules: ['lib'] }, 'The checks saw changes in submodules that the commit will not contain: lib'],
    ['changes are not staged', { isWhatWasChecked: false, unstagedFiles: ['a.txt'] }, 'The checks tested changes that are not staged, so the commit will not contain them: a.txt'],
    ['files are untracked', { isWhatWasChecked: false, untrackedFiles: ['new.txt'] }, 'The checks could see untracked files, but the commit will not contain them. Add them if it needs them: new.txt'],
  ])('is not safe when %s', (_name, facts, text) => {
    expect(describeCommit({ ...covered, ...facts })).toEqual({ safe: false, text });
  });

  it('says every reason, and shortens a long list of files', () => {
    const files = Array.from({ length: 12 }, (_, index) => `f${index}`);
    const { text } = describeCommit({ ...covered, commitSuitePassed: false, isWhatWasChecked: false, unstagedFiles: files, untrackedFiles: ['new.txt'] });
    expect(text.split('\n')).toHaveLength(3);
    expect(text).toContain('f4 and 7 more');
  });
});

describe('executedVerdict', () => {
  it.each([[true, 0], [false, 1]] as const)('a run the runner reports as passed: %s gives %d', (passed, verdict) => {
    expect(executedVerdict(createRun(passed))).toBe(verdict);
  });

  it.each([[[]], [undefined], [[{ name: 'Checks', passed: true, durationSecs: 0, steps: [] }]]])('a run with no steps is not a pass: %j', (phases) => {
    expect(executedVerdict(createRun(true, { phases }))).toBe(1);
  });
});

describe('a run in which steps did not run', () => {
  const notRun = { name: 'lint', provenance: 'not-run', durationSecs: 0, reason: 'needs build failed' } as const;
  const runOf = (...steps: NonNullable<ValidationResult['phases']>[number]['steps']) =>
    createRun(true, { phases: [{ name: 'Checks', passed: true, durationSecs: 0, steps }] });

  it('is not a pass when that was every step', () => {
    expect(executedVerdict(runOf(notRun))).toBe(1);
  });

  it.each(['executed', 'cached'] as const)('is a pass when another step was %s', (provenance) => {
    expect(executedVerdict(runOf(notRun, { name: 'build', provenance, durationSecs: 0 }))).toBe(0);
  });
});

describe('a tree that cannot be hashed', () => {
  it('has no answer, and says why', () => {
    const outcome = { kind: 'tree-not-hashed', cause: 'index is corrupt' } as const;
    expect(checkExitCodeFor(outcome)).toBe(2);
    expect(verdictReasons({ outcome })).toEqual(['the tree could not be hashed: index is corrupt']);
  });
});

describe('step outcomes', () => {
  it('are the same set in the runner and in the ledger', () => {
    expect(StepOutcomeSchema.options).toEqual(KNOWN_OUTCOMES);
  });
});

/** Each reason passes were withheld: its verdict wording and what reached the ledger. */
const NOT_RECORDED: Array<[NotRecorded, string, 'some' | 'failures-only' | 'none']> = [
  [{ reason: 'dependency-not-passed', steps: ['unit', 'e2e'] }, 'passes not recorded, because an earlier step did not pass: unit, e2e', 'some'],
  [{ reason: 'tree-changed', changedPaths: ['coverage/lcov.info', 'a.txt'] }, 'not recorded: the tree changed during the run: coverage/lcov.info, a.txt', 'failures-only'],
  [{ reason: 'tree-changed', changedPaths: [] }, 'not recorded: the tree changed during the run', 'failures-only'],
  [{ reason: 'tree-not-hashed', cause: 'index is corrupt' }, 'not recorded: the tree could not be hashed: index is corrupt', 'none'],
  [{ reason: 'submodule-state-unknown', cause: "unmapped gitlink at 'vendor/emb'" }, "not recorded: submodule state unknown: unmapped gitlink at 'vendor/emb'", 'failures-only'],
  [{ reason: 'unlocked', why: 'waited 30 s', heldByAnother: true }, 'passes not recorded: ran without the lock: waited 30 s', 'failures-only'],
  [{ reason: 'no-lock' }, 'passes not recorded: --no-lock', 'failures-only'],
  [{ reason: 'lock-lost' }, 'passes not recorded: lock lost', 'failures-only'],
  [{ reason: 'write-failed', cause: 'update-ref did not commit' }, 'not recorded: write-failed: update-ref did not commit', 'none'],
  [{ reason: 'not-a-git-repository' }, 'not recorded: not a git repository', 'none'],
];

describe('what was recorded', () => {
  it.each(NOT_RECORDED)('%j', (notRecorded, wording, recorded) => {
    expect(verdictReasons({ outcome: EXECUTED_PASS, notRecorded: [notRecorded] })).toEqual([wording]);
    expect(recordingStatus([notRecorded])).toMatchObject({ recorded, reason: notRecorded.reason });
  });

  it('is everything when nothing was withheld', () => {
    expect(recordingStatus([])).toEqual({ recorded: 'all' });
  });

  it('combines reasons, and a lost record outranks withheld passes', () => {
    const several: NotRecorded[] = [{ reason: 'tree-changed', changedPaths: ['a.txt'] }, { reason: 'write-failed', cause: 'x' }];
    expect(recordingStatus(several)).toEqual({ recorded: 'none', reason: 'tree-changed,write-failed', changedPaths: ['a.txt'] });
    expect(verdictReasons({ outcome: EXECUTED_FAIL, notRecorded: several })).toHaveLength(2);
  });

  it('says failures only when every pass was withheld for another reason too', () => {
    expect(recordingStatus([{ reason: 'no-lock' }, { reason: 'dependency-not-passed', steps: ['unit'] }])).toMatchObject({ recorded: 'failures-only' });
  });

  it('shortens a long list of changed paths in the line, not in the document', () => {
    const changedPaths = Array.from({ length: 12 }, (_, index) => `f${index}`);
    const [line] = verdictReasons({ outcome: EXECUTED_PASS, notRecorded: [{ reason: 'tree-changed', changedPaths }] });
    expect(line).toContain('f4 and 7 more');
    expect(line).not.toContain('f5');
    expect(recordingStatus([{ reason: 'tree-changed', changedPaths }]).changedPaths).toHaveLength(12);
  });
});

describe('verdictReasons', () => {
  it('names the lock holder', () => {
    expect(verdictReasons({ outcome: { kind: 'lock-held', holder: HOLDER } })).toEqual([
      'another run holds the lock: pid 4242, started 2026-11-13T10:22:05Z, tree aaaaaaaaaaaa',
    ]);
  });

  it('says so when the lock holder is unknown', () => {
    expect(verdictReasons({ outcome: { kind: 'lock-held' } })).toEqual(['another run holds the lock: holder unknown']);
  });

  it.each([[1, '1 advisory failure'], [2, '2 advisory failures']])('counts %d advisory failures', (count, wording) => {
    const advisoryFailures = Array.from({ length: count }, (_, index) => `lint ${index}`);
    expect(verdictReasons({ outcome: EXECUTED_PASS, advisoryFailures })).toEqual([wording]);
  });

  it('says when the dependency lock check was skipped, when it failed, and when there was nothing to retry', () => {
    expect(verdictReasons({ outcome: EXECUTED_PASS, dependencyCheckSkipped: true })).toEqual(['dependency lock check skipped']);
    expect(verdictReasons({ outcome: { kind: 'dependency-check-failed' } })).toEqual(['dependency lock check failed; nothing executed']);
    expect(verdictReasons({ outcome: { kind: 'hit' }, nothingToRetry: true })).toEqual(['nothing to retry']);
  });

  it('says why a read-only command has no pass to report', () => {
    expect(verdictReasons({ outcome: { kind: 'not-a-git-repository' } })).toEqual(['not a git repository']);
    expect(verdictReasons({ outcome: outcomeFor({ typecheck: 'stopped', lint: 'failed' }) })).toEqual([
      `stopped in run ${RUN_ID}, nothing executed: typecheck`,
      `recorded failure in run ${RUN_ID}, nothing executed: lint`,
      'never ran: build, evals',
    ]);
  });

  it('is empty for a plain pass', () => {
    expect(verdictReasons({ outcome: EXECUTED_PASS })).toEqual([]);
  });
});

describe('formatVerdictLine', () => {
  const base = { suite: 'commit', tree: '3f9a2c1d4e5f60718293a4b5c6d7e8f901234567', node: 'v24.21.0', executed: 2, cached: 3 };

  it('names the suite, short tree, node version and counts', () => {
    expect(formatVerdictLine({ ...base, verdict: 'PASSED', reasons: [] })).toBe(
      'PASSED suite=commit tree=3f9a2c1d4e5f node=v24.21.0 (2 executed, 3 cached)',
    );
  });

  it.each(['PASSED', 'FAILED', 'NOT VERIFIED'] as const)('is found again in what a command prints: %s', (verdict) => {
    const line = formatVerdictLine({ ...base, verdict, reasons: ['one'] });
    expect(hasVerdictLine(`> validate\n\n${line}\nmore\n`)).toBe(true);
    expect(hasVerdictLine(`the last run said ${line}`)).toBe(false);
    // As `pnpm -r`, turbo and concurrently print the lines of several packages
    for (const prefix of ['packages/x validate: ', '@scope/x:validate: ', '[0] ']) {
      expect(hasVerdictLine(`${prefix}> validate\n${prefix}${line}\n`), prefix).toBe(true);
    }
  });

  it('puts each reason in its own parentheses', () => {
    expect(formatVerdictLine({ ...base, verdict: 'NOT VERIFIED', executed: 0, cached: 0, reasons: ['one', 'two'] })).toBe(
      'NOT VERIFIED suite=commit tree=3f9a2c1d4e5f node=v24.21.0 (0 executed, 0 cached) (one) (two)',
    );
  });

  it('stays on one line when a reason has several', () => {
    const line = formatVerdictLine({ ...base, verdict: 'PASSED', reasons: ['git failed\nfatal: bad index\r\n\n  hint: remove it\n'] });
    expect(line.endsWith(' (git failed fatal: bad index hint: remove it)')).toBe(true);
  });
});

describe('describeUncovered', () => {
  it.each([
    [{ code: 'never-ran' }, 'never ran'],
    [{ code: 'ran-without', steps: ['build'] }, 'passed only in a run without build'],
    [{ code: 'failed', runId: RUN_ID, outcome: 'killed' }, `recorded failure in run ${RUN_ID}`],
    [{ code: 'failed', runId: RUN_ID, outcome: 'stopped' }, `stopped in run ${RUN_ID}`],
    [{ code: 'failed', runId: RUN_ID, outcome: 'vacuous' }, `outcome "vacuous" recorded in run ${RUN_ID} is not known to this version`],
    [{ code: 'runtime-mismatch', components: 'node differs' }, 'runtime-mismatch (node differs)'],
    [{ code: 'submodule-state-unknown' }, 'submodule-state-unknown'],
    [{ code: 'ledger-not-read' }, 'the ledger could not be read'],
    [{ code: 'blocked-by-line', line: 3 }, 'blocked-by-line (ledger line 3 is not readable by this version)'],
    [{ code: 'unreadable-note', hint: 'vv history prune --tree abc' }, 'unreadable-note (to discard it: vv history prune --tree abc)'],
  ] as const)('%j', (reason, wording) => {
    expect(describeUncovered(reason)).toBe(wording);
  });

  it('an unknown submodule map is not described as a failure', () => {
    const request = createRequest('default', createTreeHash({ submodules: 'unknown' }));
    expect(outcomeFor(ALL_PASSED, request)).toMatchObject({ kind: 'uncovered', recordedFailure: false });
  });
});

describe('describeInterference', () => {
  it.each<[string, Outcome, NotRecorded, RegExp | undefined]>([
    ['another run held the lock', EXECUTED_FAIL, { reason: 'unlocked', why: 'held', heldByAnother: true }, /^Another run held the lock when these steps started and may have caused the failure\.$/],
    ['the lock was lost', EXECUTED_FAIL, { reason: 'lock-lost' }, /^This run lost its lock while these steps ran, so another run may have started beside it and caused the failure\.$/],
    ['the lock could not be taken for another reason', EXECUTED_FAIL, { reason: 'unlocked', why: 'no folder' }, undefined],
    ['nobody looked for another run', EXECUTED_FAIL, { reason: 'no-lock' }, undefined],
    ['the run passed', EXECUTED_PASS, { reason: 'lock-lost' }, undefined],
  ])('when %s', (_what, outcome, entry, expected) => {
    const text = describeInterference(outcome, [entry]);
    if (expected) expect(text).toMatch(expected);
    else expect(text).toBeUndefined();
  });
});

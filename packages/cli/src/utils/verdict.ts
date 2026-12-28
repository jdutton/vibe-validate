/**
 * Exit codes and verdict wording. This is the only place that
 * decides either; commands say what happened and print what comes back.
 *
 * | Command | 0 | 1 | 2 | 3 |
 * |---|---|---|---|---|
 * | `validate` | passed | failed | - | `--no-wait` met a held lock on an uncovered tree |
 * | `pre-commit` | passed | failed | - | - |
 * | `validate --check` | covered | a recorded failure | no answer | - |
 * | `state` | it reported | - | - | - |
 */

import { DEFAULT_SUITE, type VibeValidateConfig } from '@vibe-validate/config';
import type { StepOutcome, ValidationResult } from '@vibe-validate/core';
import type { CommitComparison } from '@vibe-validate/git';
import { COVERING_OUTCOMES, type Coverage, type Decision, type LedgerRecord, type UncoveredReason, type WithholdReason, type WriteOutcome } from '@vibe-validate/history';

import type { LockInfo } from './pid-lock.js';
import { cachedFrom } from './retry-plan.js';
import { validateCommandFor } from './suite-option.js';

const NOT_VERIFIED = 'not-verified';
const NOT_A_REPOSITORY = 'not-a-git-repository';
const NOT_HASHED = 'tree-not-hashed';

export type Verdict = 'passed' | 'failed' | 'not-verified';

/** How a command ended. */
export type Outcome =
  /** The ledger covers every step */
  | { kind: 'hit' }
  /** Steps ran; the verdict is the runner's, through {@link executedVerdict} */
  | { kind: 'executed'; run: ValidationResult }
  /** Nothing ran and the ledger does not cover every step (`--check`, `state`); from {@link outcomeOf} */
  | { kind: 'uncovered'; recordedFailure: boolean; reasons: string[] }
  /** `--no-wait`, and another run holds the lock */
  | { kind: 'lock-held'; holder?: Pick<LockInfo, 'pid' | 'startTime' | 'treeHash'> }
  | { kind: 'dependency-check-failed' }
  /** `--check` outside a repository: there is no ledger to read */
  | { kind: 'not-a-git-repository' }
  /** `--check` when git could not hash the tree: there is nothing to look up */
  | { kind: 'tree-not-hashed'; cause: string };

/** The requested steps, in config order. */
type RequiredSteps = ReadonlyArray<{ fingerprint: string; name: string }>;

/** Why some of a run did not reach the ledger. The withheld reasons are the ledger writer's own names. */
export type NotRecorded =
  | { reason: Extract<WithholdReason, 'tree-changed'>; changedPaths: string[] }
  | { reason: Extract<WithholdReason, 'submodule-state-unknown'>; cause: string }
  | { reason: Extract<WithholdReason, 'unlocked'>; why: string; heldByAnother?: true }
  | { reason: Extract<WithholdReason, 'no-lock' | 'lock-lost'> }
  /** An earlier step these depend on did not pass, so they may have read output of other content */
  | { reason: 'dependency-not-passed'; steps: string[] }
  | { reason: 'write-failed'; cause: string }
  | { reason: 'not-a-git-repository' }
  | { reason: 'tree-not-hashed'; cause: string };

/** What of a run reached the ledger, as the result document shows it. */
export interface RecordingStatus {
  recorded: 'all' | 'some' | 'failures-only' | 'none';
  /** The reasons, joined with `,` */
  reason?: string;
  changedPaths?: string[];
}

const OWN_FAILURES: ReadonlySet<string> = new Set<StepOutcome>(['failed', 'killed', 'timed-out']);
const STOPPED: StepOutcome = 'stopped';

/** Whether the ledger's last word on a step is that it failed on its own, so it may be blamed; vv stopping it is not that. */
export function failedOnItsOwn(reason: UncoveredReason | undefined): boolean {
  return reason?.code === 'failed' && OWN_FAILURES.has(reason.outcome);
}

/** One line on how a run ended; `why` says why there is no verdict. */
export function summarize(verdict: Verdict, failedStep: string | undefined, why: string | undefined): string {
  if (verdict === 'passed') return 'Validation passed';
  if (verdict === NOT_VERIFIED) return `Not verified: ${why ?? 'no recorded result'}`;
  return failedStep === undefined ? 'Validation failed' : `${failedStep} failed`;
}

/** The first step of a record that failed on its own. */
export function failedStepOf({ steps }: LedgerRecord): string | undefined {
  return steps.find(({ outcome }) => OWN_FAILURES.has(outcome))?.name;
}

/**
 * The outcome of a command that only read the ledger. A step that vv stopped
 * says nothing about the content, and neither does a recorded outcome this
 * version does not know (a newer vv wrote it): no answer, not a failure.
 */
export function outcomeOf(required: RequiredSteps, decision: Decision): Outcome {
  if (decision.kind === 'hit') return { kind: 'hit' };
  return {
    kind: 'uncovered',
    recordedFailure: [...decision.uncovered.values()].some((reason) => failedOnItsOwn(reason)),
    reasons: [...uncoveredByReason(required, decision, { nothingExecuted: true })].map(([why, names]) => `${why}: ${names.join(', ')}`),
  };
}

/** The runner decides whether its run passed; a run that executed no step and answered none from the ledger verified nothing, so it is never a pass. */
export function executedVerdict(run: Pick<ValidationResult, 'passed' | 'phases'>): 0 | 1 {
  return run.passed && run.phases?.some(({ steps }) => steps.some(({ provenance }) => provenance === 'executed' || provenance === 'cached')) ? 0 : 1;
}

/** What a failure may owe to another run beside it: both use the same files, such as a coverage directory. */
export function describeInterference(outcome: Outcome, notRecorded: readonly NotRecorded[] = []): string | undefined {
  if (outcome.kind !== 'executed' || verdictOf(outcome) !== 'failed') return undefined;
  if (notRecorded.some((entry) => entry.reason === 'unlocked' && entry.heldByAnother)) {
    return 'Another run held the lock when these steps started and may have caused the failure.';
  }
  if (notRecorded.some(({ reason }) => reason === 'lock-lost')) {
    return 'This run lost its lock while these steps ran, so another run may have started beside it and caused the failure.';
  }
  return undefined;
}

export function verdictOf(outcome: Outcome): Verdict {
  switch (outcome.kind) {
    case 'hit':
      return 'passed';
    case 'executed':
      return executedVerdict(outcome.run) === 0 ? 'passed' : 'failed';
    case 'dependency-check-failed':
      return 'failed';
    case 'uncovered':
      return outcome.recordedFailure ? 'failed' : NOT_VERIFIED;
    case 'lock-held':
    case NOT_A_REPOSITORY:
    case NOT_HASHED:
      return NOT_VERIFIED;
  }
}

/** What `validate`, `pre-commit` and `state` exit with; `state` exits 0 whenever it reports. */
export function exitCodeFor(command: 'validate' | 'pre-commit' | 'state', outcome: Outcome): 0 | 1 | 3 {
  if (command === 'state' || verdictOf(outcome) === 'passed') return 0;
  return command === 'validate' && outcome.kind === 'lock-held' ? 3 : 1;
}

const CHECK_EXIT_CODES = { passed: 0, failed: 1, [NOT_VERIFIED]: 2 } as const;

/** What `validate --check` exits with; `state` reports it without exiting with it. */
export function checkExitCodeFor(outcome: Outcome): 0 | 1 | 2 {
  return CHECK_EXIT_CODES[verdictOf(outcome)];
}

const NOTHING_WRITTEN: ReadonlySet<NotRecorded['reason']> = new Set(['write-failed', NOT_A_REPOSITORY, NOT_HASHED] as const);

/** What of a run was recorded, given every reason something was not. */
export function recordingStatus(notRecorded: readonly NotRecorded[]): RecordingStatus {
  if (notRecorded.length === 0) return { recorded: 'all' };
  const recorded = (): RecordingStatus['recorded'] => {
    if (notRecorded.some(({ reason }) => NOTHING_WRITTEN.has(reason))) return 'none';
    return notRecorded.every(({ reason }) => reason === 'dependency-not-passed') ? 'some' : 'failures-only';
  };
  const changedPaths = notRecorded.flatMap((entry) => (entry.reason === 'tree-changed' ? entry.changedPaths : []));
  return {
    recorded: recorded(),
    reason: notRecorded.map(({ reason }) => reason).join(','),
    ...(changedPaths.length > 0 ? { changedPaths } : {}),
  };
}

/** Changed paths named in the verdict line; the document lists them all. */
const MAX_PATHS_IN_LINE = 5;

function shortTree(tree: string): string {
  return tree.slice(0, 12);
}

function describePaths(paths: readonly string[]): string {
  const more = paths.length - MAX_PATHS_IN_LINE;
  return paths.slice(0, MAX_PATHS_IN_LINE).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

function describeNotHashed(cause: string): string {
  return `the tree could not be hashed: ${cause}`;
}

function describeNotRecorded(entry: NotRecorded): string {
  switch (entry.reason) {
    case 'tree-changed':
      return ['not recorded: the tree changed during the run', ...(entry.changedPaths.length > 0 ? [describePaths(entry.changedPaths)] : [])].join(': ');
    case 'submodule-state-unknown':
      return `not recorded: submodule state unknown: ${entry.cause}`;
    case 'unlocked':
      return `passes not recorded: ran without the lock: ${entry.why}`;
    case 'no-lock':
      return 'passes not recorded: --no-lock';
    case 'lock-lost':
      return 'passes not recorded: lock lost';
    case 'dependency-not-passed':
      return `passes not recorded, because an earlier step did not pass: ${entry.steps.join(', ')}`;
    case 'write-failed':
      return `not recorded: write-failed: ${entry.cause}`;
    case NOT_A_REPOSITORY:
      return 'not recorded: not a git repository';
    case NOT_HASHED:
      return `not recorded: ${describeNotHashed(entry.cause)}`;
  }
}

export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** How many steps of the config a suite leaves out; undefined when it has them all. */
export function describeOutside(config: VibeValidateConfig, suite: string, selected: number, what: 'check' | 'run'): string | undefined {
  const outside = config.validation.phases.flatMap(({ steps }) => steps).length - selected;
  if (outside <= 0) return undefined;
  return `${counted(outside, 'step')} outside suite ${suite} ${outside === 1 ? 'was' : 'were'} not part of this ${what}`;
}

/** Everything the verdict line says in parentheses after the counts, in order. */
export function verdictReasons(report: {
  outcome: Outcome;
  notRecorded?: readonly NotRecorded[];
  advisoryFailures?: readonly string[];
  dependencyCheckSkipped?: boolean;
  nothingToRetry?: boolean;
}): string[] {
  const { outcome, notRecorded = [], advisoryFailures = [] } = report;
  const reasons: string[] = [];
  if (outcome.kind === 'lock-held') {
    const { holder } = outcome;
    const who = holder ? `pid ${holder.pid}, started ${holder.startTime}, tree ${shortTree(holder.treeHash)}` : 'holder unknown';
    reasons.push(`another run holds the lock: ${who}`);
  }
  if (outcome.kind === 'uncovered') reasons.push(...outcome.reasons);
  if (outcome.kind === NOT_A_REPOSITORY) reasons.push('not a git repository');
  if (outcome.kind === NOT_HASHED) reasons.push(describeNotHashed(outcome.cause));
  if (outcome.kind === 'dependency-check-failed') reasons.push('dependency lock check failed; nothing executed');
  if (report.nothingToRetry) reasons.push('nothing to retry');
  if (advisoryFailures.length > 0) reasons.push(counted(advisoryFailures.length, 'advisory failure'));
  if (report.dependencyCheckSkipped) reasons.push('dependency lock check skipped');
  return [...reasons, ...notRecorded.map((entry) => describeNotRecorded(entry))];
}

/** Git's own errors can span lines. */
function onOneLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
}

/**
 * Whether `output`, colour codes removed, has a line of {@link formatVerdictLine}: the command that printed it ran vv.
 * `pnpm -r`, turbo and others put a prefix before each line: `packages/x validate: `, `[0] `.
 */
export function hasVerdictLine(output: string): boolean {
  return /(?:^|[:\]] )(?:PASSED|FAILED|NOT VERIFIED) suite=\S+ tree=/m.test(output);
}

export function formatVerdictLine(input: {
  verdict: 'PASSED' | 'FAILED' | 'NOT VERIFIED';
  suite: string;
  tree: string;
  node: string;
  executed: number;
  cached: number;
  reasons: readonly string[];
}): string {
  const { verdict, suite, tree, node, executed, cached, reasons } = input;
  const line = `${verdict} suite=${suite} tree=${shortTree(tree)} node=${node} (${executed} executed, ${cached} cached)`;
  return [line, ...reasons.map((reason) => `(${onOneLine(reason)})`)].join(' ');
}

const VERDICT_WORDS = { passed: 'PASSED', failed: 'FAILED', [NOT_VERIFIED]: 'NOT VERIFIED' } as const;

const COVERING: ReadonlySet<string> = new Set(COVERING_OUTCOMES);

/**
 * What one ledger line says of the steps it ran. It passed only when every
 * entry covers its step and nothing was withheld from it.
 *
 * @param unreadable - Why this version cannot read the line, when it cannot
 */
export function recordedVerdict(record: LedgerRecord | undefined, unreadable = 'unknown cause'): { verdict: Verdict; reason?: string } {
  if (record === undefined) return { verdict: NOT_VERIFIED, reason: `not readable by this version: ${unreadable}` };
  const { steps, passesWithheld, writeError } = record;
  if (steps.some(({ outcome }) => OWN_FAILURES.has(outcome) || outcome === STOPPED)) return { verdict: 'failed' };
  if (typeof passesWithheld === 'string') return { verdict: NOT_VERIFIED, reason: `passes not recorded: ${passesWithheld}` };
  if (writeError !== undefined) return { verdict: NOT_VERIFIED, reason: 'recorded without its passes' };
  if (steps.length === 0) return { verdict: NOT_VERIFIED, reason: 'no step recorded' };
  const unknown = steps.find(({ outcome }) => !COVERING.has(outcome));
  return unknown === undefined ? { verdict: 'passed' } : { verdict: NOT_VERIFIED, reason: `outcome "${unknown.outcome}" is not known to this version` };
}

const VERDICT_MARKS = { passed: '✓', failed: '✗', [NOT_VERIFIED]: '?' } as const;

export function describeRecordedRun(verdict: Verdict, reason?: string): string {
  const status = `${VERDICT_MARKS[verdict]} ${VERDICT_WORDS[verdict]}`;
  return reason === undefined ? status : `${status} (${reason})`;
}

/** Why the ledger could not be written, with each lock file that may be in the way. */
export function describeWriteFailed({ cause, lockFiles }: Extract<WriteOutcome, { kind: 'write-failed' }>): string {
  return cause + lockFiles.map(({ path, ageSecs }) => `; lock file ${path} is ${ageSecs}s old`).join('');
}

/** The verdict line of a result document, whose steps say what executed and what was cached. */
export function verdictLineOf(document: ValidationResult, reasons: readonly string[]): string {
  const steps = (document.phases ?? []).flatMap((phase) => phase.steps);
  const count = (provenance: string): number => steps.filter((step) => step.provenance === provenance).length;
  return formatVerdictLine({
    verdict: VERDICT_WORDS[document.verdict ?? NOT_VERIFIED],
    suite: document.suite ?? DEFAULT_SUITE,
    tree: document.treeHash ?? 'unknown',
    node: document.runtime?.node ?? process.version,
    executed: count('executed'),
    cached: count('cached'),
    reasons,
  });
}

function describeRecordedOutcome({ runId, outcome }: Extract<UncoveredReason, { code: 'failed' }>): string {
  if (outcome === STOPPED) return `stopped in run ${runId}`;
  if (OWN_FAILURES.has(outcome)) return `recorded failure in run ${runId}`;
  return `outcome "${outcome}" recorded in run ${runId} is not known to this version`;
}

export interface UncoveredWording {
  /** Set by the read-only commands: a recorded outcome then adds that this command executed nothing */
  nothingExecuted?: boolean;
}

/** Why the ledger does not answer a step. */
export function describeUncovered(reason: UncoveredReason, { nothingExecuted = false }: UncoveredWording = {}): string {
  switch (reason.code) {
    case 'failed':
      return describeRecordedOutcome(reason) + (nothingExecuted ? ', nothing executed' : '');
    case 'never-ran':
      return 'never ran';
    case 'ran-without':
      return `passed only in a run without ${reason.steps.join(', ')}`;
    case 'runtime-mismatch':
      return `runtime-mismatch (${reason.components})`;
    case 'submodule-state-unknown':
      return reason.code;
    case 'ledger-not-read':
      return 'the ledger could not be read';
    case 'blocked-by-line':
      return `blocked-by-line (ledger line ${reason.line} is not readable by this version)`;
    case 'unreadable-note':
      return `unreadable-note (to discard it: ${reason.hint})`;
  }
}

/** The uncovered steps' names grouped by why, in config order: one entry per reason. */
export function uncoveredByReason(
  required: RequiredSteps,
  decision: Decision,
  wordingOptions?: UncoveredWording,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  if (decision.kind === 'hit') return groups;
  for (const { fingerprint, name } of required) {
    const reason = decision.uncovered.get(fingerprint);
    if (reason === undefined) continue;
    const wording = describeUncovered(reason, wordingOptions);
    groups.set(wording, [...(groups.get(wording) ?? []), name]);
  }
  return groups;
}

const COVERAGE_WORDS = { passed: 'covered', failed: 'failed', [NOT_VERIFIED]: 'uncovered' } as const;

/** What the ledger holds of a suite, in one line for `vv state`; its first word stands for the code `--check` exits with. */
export function describeCoverage(required: RequiredSteps, decision: Decision, now?: number): string {
  const word = COVERAGE_WORDS[verdictOf(outcomeOf(required, decision))];
  if (decision.kind === 'miss') {
    const reasons = [...uncoveredByReason(required, decision)];
    return [word, ...reasons.map(([why, names]) => `${counted(names.length, 'step')}: ${why}`)].join(', ');
  }
  const coverages = [...decision.covered.values()];
  const finished = ({ finishedAt }: Coverage): number => (finishedAt === undefined ? 0 : Date.parse(finishedAt));
  const [last] = coverages.toSorted((a, b) => finished(b) - finished(a));
  const { runId, age } = cachedFrom(last, now);
  const runs = new Set(coverages.map((coverage) => coverage.runId)).size;
  const which = runs === 1 ? 'run' : `${runs} runs, last`;
  return `${word} (${which} ${runId}, ${age} ago)`;
}

/** What `vv` knows about a commit after a suite passed. */
export interface CommitFacts extends CommitComparison {
  /** The suite a commit needs */
  commitSuite: string;
  /** Whether every step of it passed */
  commitSuitePassed: boolean;
  /** The files that changed during the run, if any did; empty when git could not list them */
  changed?: readonly string[] | 'unknown';
}

/** What a passed suite means for a commit: safe, or each reason it is not, one per line. */
export function describeCommit(facts: CommitFacts): { safe: boolean; text: string } {
  const { commitSuite, commitSuitePassed, changed, isWhatWasChecked, unstagedFiles, untrackedFiles, submodules } = facts;
  const reasons: string[] = [];
  if (!commitSuitePassed) reasons.push(`A commit also needs suite ${commitSuite}: ${validateCommandFor(commitSuite)}`);
  if (changed === 'unknown') {
    reasons.push('It is not known whether files changed during the run');
  } else if (changed) {
    const which = changed.length > 0 ? `: ${describePaths(changed)}` : '';
    reasons.push(`Files changed during the run, so what is staged is not what passed. Stage them and run again${which}`);
  }
  if (submodules.length > 0) reasons.push(`The checks saw changes in submodules that the commit will not contain: ${describePaths(submodules)}`);
  if (unstagedFiles.length > 0) {
    reasons.push(`The checks tested changes that are not staged, so the commit will not contain them: ${describePaths(unstagedFiles)}`);
  }
  if (untrackedFiles.length > 0) {
    reasons.push(`The checks could see untracked files, but the commit will not contain them. Add them if it needs them: ${describePaths(untrackedFiles)}`);
  }
  const isExplained = changed !== undefined || [submodules, unstagedFiles, untrackedFiles].some((files) => files.length > 0);
  if (isWhatWasChecked === undefined) reasons.push('The commit could not be compared with what was checked');
  if (isWhatWasChecked === false && !isExplained) reasons.push('The commit differs from what was checked');
  return reasons.length === 0 ? { safe: true, text: 'Safe to commit.' } : { safe: false, text: reasons.join('\n') };
}

/**
 * The runs a ledger note records, as `history` and `snapshot` show them. The
 * field names are those of 0.20's `history --yaml`.
 */

import { COVERING_OUTCOMES, type DisplayNote, type DisplayRecord, type LedgerRecord } from '@vibe-validate/history';

import { describeRecordedRun, recordedVerdict, type Verdict } from './verdict.js';

interface RecordedStep {
  name: string;
  passed: boolean;
  outcome: string;
  durationSecs?: number;
  extraction?: unknown;
  outputFiles?: unknown;
}

interface RecordedPhase {
  name: string;
  passed: boolean;
  durationSecs: number;
  steps: RecordedStep[];
}

/** One line of a note; a line this version cannot read has no `id`. */
export interface RecordedRun {
  line?: number;
  id?: string;
  /** When it finished */
  timestamp?: string;
  /** In milliseconds */
  duration?: number;
  passed: boolean;
  verdict: Verdict;
  /** Why it verified nothing */
  reason?: string;
  suite?: string;
  branch?: string;
  headCommit?: string;
  uncommittedChanges?: boolean;
  result?: { passed: boolean; timestamp: string; phases: RecordedPhase[] };
}

const COVERING: ReadonlySet<string> = new Set(COVERING_OUTCOMES);

function phasesOf({ steps }: LedgerRecord): RecordedPhase[] {
  return [...new Set(steps.map(({ phase }) => phase))].map((name) => {
    const own = steps.filter(({ phase }) => phase === name);
    // A minimal record has no durations
    const secondsOf = (step: (typeof own)[number]): number | undefined => (typeof step.durationSecs === 'number' ? step.durationSecs : undefined);
    return {
      name,
      passed: own.every(({ outcome }) => COVERING.has(outcome)),
      durationSecs: own.reduce((total, step) => total + (secondsOf(step) ?? 0), 0),
      steps: own.map((step) => ({
        name: step.name,
        passed: step.outcome === 'passed',
        outcome: step.outcome,
        durationSecs: secondsOf(step),
        extraction: step.extraction,
        outputFiles: step.outputFiles,
      })),
    };
  });
}

function runOf({ lineNo, record, blocking }: DisplayRecord): RecordedRun {
  const { verdict, reason } = recordedVerdict(record, blocking);
  const passed = verdict === 'passed';
  if (record === undefined) return { line: lineNo, passed, verdict, reason };
  const { runId, finishedAt } = record;
  // A minimal record has none of these
  const { startedAt, request, display } = record as Partial<Extract<LedgerRecord, { startedAt: string }>>;
  return {
    line: lineNo,
    id: runId,
    timestamp: finishedAt,
    duration: startedAt === undefined ? undefined : Date.parse(finishedAt) - Date.parse(startedAt),
    passed,
    verdict,
    reason,
    suite: request?.suite,
    branch: display?.branch,
    headCommit: display?.headCommit,
    uncommittedChanges: display?.uncommittedChanges,
    result: { passed, timestamp: finishedAt, phases: phasesOf(record) },
  };
}

/** Every line of a note, in its order: oldest first. */
export function runsOf(note: DisplayNote): RecordedRun[] {
  return note.records.map((line) => runOf(line));
}

/**
 * The newest readable run of a note. When a newer line cannot be read, or the
 * whole note cannot, a pass is not the last word, so it is not shown as one.
 */
export function newestRun(note: DisplayNote): RecordedRun {
  const runs = runsOf(note);
  const newest = runs.findLast(({ id }) => id !== undefined);
  const last = runs.at(-1);
  if (newest !== undefined && (last === newest || newest.verdict === 'failed')) return newest;
  const { verdict, reason } = last ?? recordedVerdict(undefined, note.unreadable ?? 'empty');
  const { result, ...facts } = newest ?? {};
  return { ...facts, ...(result ? { result: { ...result, passed: false } } : {}), passed: false, verdict, reason };
}

export function describeRun({ verdict, reason }: RecordedRun): string {
  return describeRecordedRun(verdict, reason);
}

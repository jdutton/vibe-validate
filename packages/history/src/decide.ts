/**
 * The answer rule (spec 2.4): the single owner of whether recorded results
 * answer a request.
 *
 * `validate`, `pre-commit`, `--check`, `state` and `--retry-failed` all call
 * {@link decide}; no other code decides hit or miss. It is pure: the caller
 * reads the note (one `cat-file`) and hashes the tree.
 *
 * @packageDocumentation
 */

import type { NoteRead, SubmoduleMap } from '@vibe-validate/git';

import { parseNoteForDecision, type NoteLine } from './ledger-note.js';
import { COVERING_OUTCOMES, MAX_NOTE_BYTES, type LedgerRecord } from './ledger-schema.js';
import { describeRuntimeMismatch, type RuntimeComponents } from './runtime-key.js';

/** What a request asks: the tree, its submodule map and runtime, and S(R). */
export interface DecisionRequest {
  tree: string;
  submodules: SubmoduleMap;
  runtimeKey: string;
  runtime: RuntimeComponents;
  /** S(R): the selected set after the `needs` closure. */
  required: ReadonlyArray<{ fingerprint: string; name: string }>;
}

/** The recorded result that covers a fingerprint. */
export interface Coverage {
  runId: string;
  finishedAt?: string;
  outcome: 'passed' | 'failed-advisory';
}

/** Why a fingerprint is not covered. */
export type UncoveredReason =
  | { code: 'unreadable-note'; hint: string }
  | { code: 'ledger-not-read' }
  | { code: 'blocked-by-line'; line: number }
  | {
      code: 'failed';
      runId: string;
      outcome: string;
      extraction?: unknown;
      /** Where the step's output was saved; the files may be gone */
      outputFiles?: unknown;
      finishedAt?: string;
      /** The tree changed while the step ran, or its submodules are unknown: it may not have failed on this content */
      onOtherContent?: true;
    }
  | { code: 'runtime-mismatch'; components: string }
  | { code: 'never-ran' }
  /** It passed, but only in runs without these requested steps, whose output it may read */
  | { code: 'ran-without'; steps: string[] }
  | { code: 'submodule-state-unknown' };

/** Hit iff every required fingerprint is covered. */
export type Decision =
  | { kind: 'hit'; covered: Map<string, Coverage> }
  | { kind: 'miss'; covered: Map<string, Coverage>; uncovered: Map<string, UncoveredReason> };

/** One fingerprint's verdict from one entry: covered, uncovered, or the entry does not bear on it. */
type EntryEffect = { covered: Coverage } | { uncovered: UncoveredReason } | undefined;

type StepEntry = LedgerRecord['steps'][number];

const COVERING: ReadonlySet<string> = new Set(COVERING_OUTCOMES);

/**
 * Answers a request from a tree's note.
 *
 * A request whose submodule map is `unknown` misses outright. Otherwise lines
 * are read newest first, and for each required fingerprint the first entry
 * that bears on it decides (the 2.4 table, row by row).
 *
 * @param request - The tree, submodule map, runtime and required fingerprints
 * @param note - The note read for `request.tree`; `not-read` when git could not read it
 * @param maxNoteBytes - Size cap for the note; defaults to {@link MAX_NOTE_BYTES} (tests lower it)
 */
export function decide(request: DecisionRequest, note: NoteRead | { kind: 'not-read' }, maxNoteBytes: number = MAX_NOTE_BYTES): Decision {
  const fingerprints = [...new Set(request.required.map((step) => step.fingerprint))];

  if (request.submodules === 'unknown') {
    return uncoverAll(fingerprints, { code: 'submodule-state-unknown' });
  }
  if (note.kind === 'missing') {
    return uncoverAll(fingerprints, { code: 'never-ran' });
  }
  if (note.kind === 'not-read') {
    return uncoverAll(fingerprints, { code: 'ledger-not-read' });
  }
  const unreadable: UncoveredReason = { code: 'unreadable-note', hint: `vv history prune --tree ${request.tree}` };
  if (note.kind === 'oversize') {
    return uncoverAll(fingerprints, unreadable);
  }
  const parsed = parseNoteForDecision(note.bytes, request.tree, maxNoteBytes);
  if (parsed.kind === 'unreadable') {
    return uncoverAll(fingerprints, unreadable);
  }
  return decideFromLines(request, request.submodules, fingerprints, parsed.lines);
}

function decideFromLines(
  request: DecisionRequest,
  requestMap: Readonly<Record<string, string>>,
  fingerprints: string[],
  lines: NoteLine[],
): Decision {
  const covered = new Map<string, Coverage>();
  const uncovered = new Map<string, UncoveredReason>();
  /** For each f, the reason from the newest record that had f but does not decide it. */
  const undecided = new Map<string, UncoveredReason>();
  let pending = fingerprints;

  for (let i = lines.length - 1; i >= 0 && pending.length > 0; i--) {
    const line = lines[i];
    pending = pending.filter((f) => {
      // Blocking classification precedes the runtime and submodule filter.
      const effect: EntryEffect =
        line.kind === 'blocking'
          ? { uncovered: { code: 'blocked-by-line', line: line.lineNo } }
          : recordEffect(line.record, f, request, requestMap, undecided);
      return !applyEffect(f, effect, covered, uncovered);
    });
  }

  for (const f of pending) {
    uncovered.set(f, undecided.get(f) ?? { code: 'never-ran' });
  }
  return uncovered.size === 0 ? { kind: 'hit', covered } : { kind: 'miss', covered, uncovered };
}

/** Records a deciding effect; returns whether f is now decided. */
function applyEffect(
  f: string,
  effect: EntryEffect,
  covered: Map<string, Coverage>,
  uncovered: Map<string, UncoveredReason>,
): boolean {
  if (effect === undefined) {
    return false;
  }
  if ('covered' in effect) {
    covered.set(f, effect.covered);
  } else {
    uncovered.set(f, effect.uncovered);
  }
  return true;
}

/** The effect of one readable record on f (2.4 rows 3 to 8). */
function recordEffect(
  record: LedgerRecord,
  f: string,
  request: DecisionRequest,
  requestMap: Readonly<Record<string, string>>,
  undecided: Map<string, UncoveredReason>,
): EntryEffect {
  const entries = record.steps.filter((step) => step.fingerprint === f);
  if (entries.length === 0) {
    return undefined;
  }
  if (record.runtimeKey !== request.runtimeKey) {
    if (!undecided.has(f)) {
      undecided.set(f, { code: 'runtime-mismatch', components: describeRuntimeMismatch(request.runtime, recordedRuntime(record)) });
    }
    return undefined;
  }
  // Within one record a non-pass for f outranks a pass for f (conservative).
  const red = entries.find((step) => !COVERING.has(step.outcome));
  if (record.submodules === 'unknown') {
    return red ? failedEffect(record, red) : undefined;
  }
  if (!sameMap(record.submodules, requestMap)) {
    return undefined;
  }
  if (red) {
    return failedEffect(record, red);
  }
  // Only a scope `full` entry covers; `affected(<base>)` and other scopes are skipped.
  const fullEntry = entries.find((step) => step['scope'] === 'full');
  if (fullEntry === undefined) {
    return undefined;
  }
  const missed = missedSteps(fullEntry, request);
  if (missed.length > 0) {
    if (!undecided.has(f)) undecided.set(f, { code: 'ran-without', steps: missed });
    return undefined;
  }
  return {
    covered: { runId: record.runId, finishedAt: record.finishedAt, outcome: fullEntry.outcome as Coverage['outcome'] },
  };
}

/** The requested steps that the entry's run left out although the step may read their output. */
function missedSteps(entry: StepEntry, { required }: DecisionRequest): string[] {
  const without: unknown = entry['without'];
  return Array.isArray(without) ? required.map(({ name }) => name).filter((name) => without.includes(name)) : [];
}

function stayedOnContent({ submodules, passesWithheld }: LedgerRecord): boolean {
  const withheld = typeof passesWithheld === 'string' ? passesWithheld.split(',') : [];
  return submodules !== 'unknown' && !withheld.includes('tree-changed');
}

function failedEffect(record: LedgerRecord, step: StepEntry): EntryEffect {
  const extraction: unknown = step['extraction'];
  const outputFiles: unknown = step['outputFiles'];
  return {
    uncovered: {
      code: 'failed',
      runId: record.runId,
      outcome: step.outcome,
      finishedAt: record.finishedAt,
      ...(extraction === undefined ? {} : { extraction }),
      ...(outputFiles === undefined ? {} : { outputFiles }),
      ...(stayedOnContent(record) ? {} : { onOtherContent: true }),
    },
  };
}

/**
 * A full record's runtime components (schema-typed). A minimal record has no
 * typed runtime: any `runtime` it carries is an unchecked passthrough field,
 * so it is ignored.
 */
function recordedRuntime(record: LedgerRecord): unknown {
  if (typeof record.writeError === 'string' || !('runtime' in record)) {
    return undefined;
  }
  return record.runtime;
}

/** Two complete maps are the same when they hold the same paths with the same hashes. */
function sameMap(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function uncoverAll(fingerprints: string[], reason: UncoveredReason): Decision {
  return { kind: 'miss', covered: new Map(), uncovered: new Map(fingerprints.map((f) => [f, reason])) };
}

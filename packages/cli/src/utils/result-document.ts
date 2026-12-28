/**
 * The result document `validate`, `pre-commit`, `--check` and `state` print
 * (spec 2.10). verdict.ts decides its verdict, exit code and wording; this file
 * only assembles.
 */

import { existsSync } from 'node:fs';

import { StepOutcomeSchema, StepResultSchema, type StepResult, type ValidationResult } from '@vibe-validate/core';
import type { Coverage, Decision, UncoveredReason } from '@vibe-validate/history';

import type { BuiltRequest } from './request.js';
import { cachedFrom } from './retry-plan.js';
import {
  checkExitCodeFor,
  describeInterference,
  describeUncovered,
  exitCodeFor,
  failedOnItsOwn,
  recordingStatus,
  summarize,
  verdictOf,
  verdictReasons,
  type NotRecorded,
  type Outcome,
  type UncoveredWording,
} from './verdict.js';

export interface ResultDocumentInput {
  command: 'validate' | 'pre-commit' | 'check' | 'state';
  request: BuiltRequest;
  /** The answer the command acted on. */
  decision: Decision;
  /** How the command ended; when steps executed it holds the runner's result. */
  outcome: Outcome;
  /** The ledger run id; only when steps executed. */
  runId?: string;
  /** Every reason part of the run was not recorded; only when steps executed. */
  notRecorded?: readonly NotRecorded[];
  /** False when the tree has no ledger note. */
  exists?: boolean;
  /** Clock for ages and for a document with no recorded run behind it. */
  now?: number;
}

function isReadOnly(command: ResultDocumentInput['command']): command is 'check' | 'state' {
  return command === 'check' || command === 'state';
}

/** The recorded paths of a step's saved output, without the files that were cleaned up since. */
function savedOutput(recorded: unknown): StepResult['outputFiles'] {
  const files = StepResultSchema.shape.outputFiles.safeParse(recorded).data;
  if (!files || !existsSync(files.combined)) return undefined;
  const { combined, stdout, stderr } = files;
  return {
    ...(stdout !== undefined && existsSync(stdout) ? { stdout } : {}),
    ...(stderr !== undefined && existsSync(stderr) ? { stderr } : {}),
    combined,
  };
}

/** A step the ledger does not answer; a recorded failure brings its outcome, errors and saved output. */
function uncoveredStep(name: string, reason: UncoveredReason, wording: UncoveredWording): StepResult {
  const step: StepResult = { name, provenance: 'uncovered', durationSecs: 0, reason: describeUncovered(reason, wording) };
  if (reason.code !== 'failed') return step;
  // All three come from recorded history, which a newer vv may have written
  const outcome = StepOutcomeSchema.safeParse(reason.outcome);
  const extraction = StepResultSchema.shape.extraction.safeParse(reason.extraction);
  const outputFiles = savedOutput(reason.outputFiles);
  return {
    ...step,
    ...(outcome.success ? { outcome: outcome.data } : {}),
    ...(extraction.success && extraction.data ? { extraction: extraction.data } : {}),
    ...(outputFiles ? { outputFiles } : {}),
  };
}

function cachedStep(name: string, coverage: Coverage, now: number): StepResult {
  return { name, provenance: 'cached', durationSecs: 0, cachedFrom: cachedFrom(coverage, now) };
}

/** The selected phases as the ledger answers them, when nothing executed. */
function phasesFromLedger({ command, request, decision }: ResultDocumentInput, now: number): NonNullable<ValidationResult['phases']> {
  const wording = { nothingExecuted: isReadOnly(command) };
  return request.phases.map(({ phase, steps }) => {
    const results = steps.map(({ name }) => {
      const fingerprint = request.fingerprints.get(name) ?? '';
      const coverage = decision.covered.get(fingerprint);
      if (coverage) return cachedStep(name, coverage, now);
      const reason = decision.kind === 'miss' ? decision.uncovered.get(fingerprint) : undefined;
      return uncoveredStep(name, reason ?? { code: 'never-ran' }, wording);
    });
    return { name: phase.name, passed: results.every(({ provenance }) => provenance === 'cached'), durationSecs: 0, steps: results };
  });
}

/** When the newest recorded run behind the answer finished, else now. */
function answeredAt(decision: Decision, now: number): string {
  const reasons = decision.kind === 'miss' ? [...decision.uncovered.values()] : [];
  const finished = [...decision.covered.values(), ...reasons].flatMap((entry) =>
    'finishedAt' in entry && entry.finishedAt !== undefined ? [Date.parse(entry.finishedAt)] : [],
  );
  return new Date(finished.length > 0 ? Math.max(...finished) : now).toISOString();
}

/** Advisory failures of this run, plus those behind the steps it answered from the ledger. */
function advisoryFailures(
  { request, decision }: ResultDocumentInput,
  run: ValidationResult | undefined,
  phases: NonNullable<ValidationResult['phases']>,
): string[] {
  const cached = new Set(phases.flatMap(({ steps }) => steps).filter(({ provenance }) => provenance === 'cached').map(({ name }) => name));
  const executed = new Set(run?.advisoryFailures);
  return request.decision.required
    .filter(({ name, fingerprint }) =>
      executed.has(name) || (cached.has(name) && decision.covered.get(fingerprint)?.outcome === 'failed-advisory'))
    .map(({ name }) => name);
}

/** The step to blame: the runner's, today's name for the dependency check, or the first recorded to have failed on its own. */
function failedStepName({ request, decision, outcome }: ResultDocumentInput): string | undefined {
  if (outcome.kind === 'executed') return outcome.run.failedStep;
  if (outcome.kind === 'dependency-check-failed') return 'Dependency Lock Check';
  if (outcome.kind !== 'uncovered' || decision.kind === 'hit') return undefined;
  return request.decision.required.find(({ fingerprint }) => failedOnItsOwn(decision.uncovered.get(fingerprint)))?.name;
}

/** Why there is no verdict; only when the verdict is `not-verified`. */
function notVerified(outcome: Outcome): ValidationResult['notVerified'] {
  if (verdictOf(outcome) !== 'not-verified') return undefined;
  return { reason: outcome.kind === 'lock-held' ? 'lock-held' : 'uncovered', detail: verdictReasons({ outcome }).join('; ') };
}

/**
 * Build the document, `passed` first (CI log parsers look for it).
 *
 * `check` and `state` carry `checkExitCode`, the code `--check` returns, in
 * place of `exitCode`. Every field that does not apply is absent.
 */
export function buildResultDocument(input: ResultDocumentInput): ValidationResult {
  const { command, request, decision, outcome, runId, exists, now = Date.now() } = input;
  const run = outcome.kind === 'executed' ? outcome.run : undefined;

  const verdict = verdictOf(outcome);
  const passed = verdict === 'passed';
  const phases = run?.phases ?? phasesFromLedger(input, now);
  const failedStep = failedStepName(input);
  const why = notVerified(outcome);
  const advisory = advisoryFailures(input, run, phases);
  // The runner's words, unless they claim a pass this verdict does not
  const ended = run?.passed === passed ? run.summary : summarize(verdict, failedStep, why?.detail);
  const summary = [ended, describeInterference(outcome, input.notRecorded)].filter(Boolean).join('. ') || undefined;

  return {
    passed,
    verdict,
    ...(isReadOnly(command) ? { checkExitCode: checkExitCodeFor(outcome) } : { exitCode: exitCodeFor(command, outcome) }),
    ...(exists === undefined ? {} : { exists }),
    ...(outcome.kind === 'hit' ? { isCachedResult: true } : {}),
    suite: request.suite,
    timestamp: run?.timestamp ?? answeredAt(decision, now),
    treeHash: request.decision.tree,
    summary,
    runtime: request.decision.runtime,
    ...(run && runId !== undefined ? { runId } : {}),
    ...(run ? { recording: recordingStatus(input.notRecorded ?? []) } : {}),
    ...(why ? { notVerified: why } : {}),
    ...(failedStep === undefined ? {} : { failedStep }),
    ...(advisory.length > 0 ? { advisoryFailures: advisory } : {}),
    phases,
    ...(run?.outputFiles ? { outputFiles: run.outputFiles } : {}),
  };
}

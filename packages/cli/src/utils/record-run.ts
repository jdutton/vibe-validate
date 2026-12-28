/**
 * What a run leaves in the ledger (spec 2.3, 2.6): one record with an entry per
 * step that executed, minus its passes when they cannot be trusted for this tree.
 */

import { randomBytes } from 'node:crypto';

import { needsClosure, stepDependencies } from '@vibe-validate/config';
import type { StepResult, ValidationResult } from '@vibe-validate/core';
import { diffNameOnly, revParseDisplay, type SubmoduleMap } from '@vibe-validate/git';
import { withholdPasses, writeLedgerRecord, type LedgerRecord, type WithholdReason } from '@vibe-validate/history';

import { readCliVersion } from './cli-version.js';
import { hashWorkingTree, isHashed, messageOf, type WorkingTree } from './ledger-answer.js';
import type { BuiltRequest } from './request.js';
import type { RunLock } from './validation-lock-wrapper.js';
import { describeWriteFailed, type NotRecorded } from './verdict.js';

const WRITE_FAILED = 'write-failed';

export interface FinishedRun {
  runId: string;
  startedAt: string;
  command: 'validate' | 'pre-commit';
  /** The flags that changed what executed. */
  flags: string[];
  request: BuiltRequest;
  /** The hash the request was built from, taken before anything ran. */
  hashBefore: WorkingTree;
  result: ValidationResult;
  whyNoPasses: RunLock['whyNoPasses'];
}

/** A sortable run id, e.g. `2026-11-13T10-22-05Z-4f2a9c`. */
export function createRunId(now: Date = new Date()): string {
  const seconds = now.toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-');
  return `${seconds}-${randomBytes(3).toString('hex')}`;
}

/** The entry of one step, or none when it did not execute: only a step with an outcome has something to say. */
function stepEntries(request: BuiltRequest, phase: string, step: StepResult) {
  const fingerprint = request.fingerprints.get(step.name);
  const without = request.without.get(step.name) ?? [];
  if (fingerprint === undefined || step.outcome === undefined || step.provenance !== 'executed') return [];
  return [{
    fingerprint,
    name: step.name,
    phase,
    outcome: step.outcome,
    durationSecs: step.durationSecs,
    scope: 'full',
    provenance: 'executed',
    ...(without.length > 0 ? { without } : {}),
    ...(step.passed ? {} : { extraction: step.extraction, outputFiles: step.outputFiles }),
  }];
}

/**
 * The steps whose pass says nothing, because one they depend on did not pass in this run: what
 * they read, such as `dist/`, may then be of other content.
 */
function passesAfterFailure({ request, result }: FinishedRun): string[] {
  const steps = (result.phases ?? []).flatMap((phase) => phase.steps);
  const good = new Set(steps.filter(({ passed, provenance }) => passed === true || provenance === 'cached').map(({ name }) => name));
  const dependencies = stepDependencies(request.phases, { mustPass: true });
  return steps
    .filter(({ provenance, outcome }) => provenance === 'executed' && (outcome === 'passed' || outcome === 'failed-advisory'))
    .map(({ name }) => name)
    .filter((name) => [...needsClosure(dependencies, dependencies.get(name) ?? [])].some((needed) => !good.has(needed)));
}

function buildRecord(
  { runId, startedAt, command, flags, request, result }: FinishedRun,
  submodules: SubmoduleMap,
  leftOut: readonly string[],
): LedgerRecord {
  const { headTree, ...display } = revParseDisplay();
  const { tree, runtimeKey, runtime } = request.decision;
  return {
    v: 1,
    runId,
    writerVersion: readCliVersion(),
    // Nothing to show on an unborn branch
    ...(headTree === undefined ? {} : { display: { ...display, uncommittedChanges: headTree !== tree } }),
    startedAt,
    finishedAt: new Date().toISOString(),
    request: { command, suite: request.suite, flags },
    tree,
    submodules,
    runtimeKey,
    runtime: { ...runtime },
    steps: (result.phases ?? []).flatMap((phase) =>
      phase.steps.filter(({ name }) => !leftOut.includes(name)).flatMap((step) => stepEntries(request, phase.name, step))),
  };
}

/** Submodules whose tree differs between the two maps. */
function changedSubmodules(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]);
}

/** The paths that differ between two trees. They only explain, so failing to list them loses nothing else. */
function changedFiles(before: WorkingTree, after: WorkingTree): string[] {
  if (before.hash === after.hash) return [];
  try {
    return diffNameOnly(before.hash, after.hash);
  } catch {
    return [];
  }
}

/** What the tree did while the steps ran, and so what the run may say about it. */
interface Evidence {
  /** Why its passes say nothing lasting about the tree it was asked about */
  withheld: Array<NotRecorded & { reason: WithholdReason }>;
  /** The map its failures are filed under: `unknown`, which counts for every map, unless one map held throughout */
  submodules: SubmoduleMap;
}

function weighEvidence(before: WorkingTree, after: WorkingTree): Evidence {
  const unknown = (cause: string) => ({ reason: 'submodule-state-unknown' as const, cause });
  if (!isHashed(after)) {
    return { withheld: [unknown(`the tree could not be hashed after the run: ${after.hashError ?? 'not a git repository'}`)], submodules: 'unknown' };
  }

  const { submodules: from } = before;
  const { submodules: to } = after;
  const known = typeof from === 'object' && typeof to === 'object' ? { from, to } : undefined;
  const moved = known ? changedSubmodules(known.from, known.to) : [];
  const treeChanged = before.hash !== after.hash || moved.length > 0;
  return {
    withheld: [
      ...(treeChanged ? [{ reason: 'tree-changed' as const, changedPaths: [...changedFiles(before, after), ...moved] }] : []),
      ...(known ? [] : [unknown(before.submoduleUnknownCause ?? after.submoduleUnknownCause ?? 'no submodule map')]),
    ],
    submodules: known && moved.length === 0 ? known.from : 'unknown',
  };
}

/**
 * Append the run to the ledger. Never throws: a run that could not be recorded
 * keeps its verdict and says why, and the steps run again next time.
 *
 * @returns Every reason some of the run is not in the ledger
 */
export async function recordRun(run: FinishedRun): Promise<NotRecorded[]> {
  const { hashBefore } = run;
  if (hashBefore.hashError !== undefined) return [{ reason: 'tree-not-hashed', cause: hashBefore.hashError }];
  if (!isHashed(hashBefore)) return [{ reason: 'not-a-git-repository' }];
  const { withheld: byTree, submodules } = weighEvidence(hashBefore, await hashWorkingTree());
  const byLock = run.whyNoPasses();
  const withheld = byLock === undefined ? byTree : [...byTree, byLock];
  const afterFailure = passesAfterFailure(run);
  const notRecorded: NotRecorded[] = afterFailure.length === 0 ? withheld : [...withheld, { reason: 'dependency-not-passed', steps: afterFailure }];
  try {
    const record = withholdPasses(buildRecord(run, submodules, afterFailure), withheld.map(({ reason }) => reason));
    const written = await writeLedgerRecord(hashBefore.hash, () => record);
    if (written.kind !== WRITE_FAILED) return notRecorded;
    return [...notRecorded, { reason: WRITE_FAILED, cause: describeWriteFailed(written) }];
  } catch (error) {
    return [...notRecorded, { reason: WRITE_FAILED, cause: messageOf(error) }];
  }
}

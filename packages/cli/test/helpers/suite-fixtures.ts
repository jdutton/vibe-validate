/**
 * Fixtures for the suite and evidence layer: a config with a commit suite
 * inside the default one, loaded through the schema as the CLI loads it.
 */

import { validateConfig, type VibeValidateConfig } from '@vibe-validate/config';
import type { StepResult, ValidationResult } from '@vibe-validate/core';
import type { TreeHash, TreeHashResult } from '@vibe-validate/git';
import { decide, serializeRecord, type Decision, type LedgerRecord } from '@vibe-validate/history';

import { buildRequest, type BuiltRequest } from '../../src/utils/request.js';

/** Steps typecheck and lint are tagged `commit`; build and evals are not, and evals needs build and the others nothing. */
export function createSuiteConfig(overrides: { validation?: Record<string, unknown> } = {}): VibeValidateConfig {
  return validateConfig({
    validation: {
      suites: { commit: {}, default: { includes: ['commit'] } },
      phases: [
        {
          name: 'Checks',
          steps: [
            { name: 'typecheck', command: 'tsc --noEmit', suites: ['commit'] },
            { name: 'lint', command: 'eslint .', suites: ['commit'], needs: [] },
            { name: 'build', command: 'tsc', needs: [] },
          ],
        },
        { name: 'Evals', steps: [{ name: 'evals', command: 'run-evals', needs: ['build'] }] },
      ],
      ...overrides.validation,
    },
    hooks: { preCommit: { suite: 'commit' } },
  });
}

export const TREE = '3f9a2c1d4e5f60718293a4b5c6d7e8f901234567' as TreeHash;
export const RUN_ID = '2026-11-13T10-22-05Z-4f2a9c';
export const FINISHED_AT = '2026-11-13T10:23:12Z';
/** Two hours after FINISHED_AT. */
export const NOW = Date.parse('2026-11-13T12:23:12Z');
export const TOP_LEVEL = process.cwd();

/** What hashing a clean tree with no submodules returns. */
export function createTreeHash(overrides: Partial<TreeHashResult> = {}): TreeHashResult {
  return { hash: TREE, submodules: {}, topLevel: TOP_LEVEL, ...overrides };
}

/** The request for `suite` over the suite config, on a clean tree. */
export function createRequest(suite = 'default', hash = createTreeHash()): BuiltRequest {
  return buildRequest(createSuiteConfig(), TOP_LEVEL, suite, hash);
}

/** One ledger record of `request`'s own runtime and tree, holding `outcomes` by step name. */
export function recordFor(
  request: BuiltRequest,
  outcomes: Record<string, string>,
  overrides: { runId?: string; runtimeKey?: string; extraction?: StepResult['extraction']; outputFiles?: StepResult['outputFiles'] } = {},
): LedgerRecord {
  return {
    v: 1,
    runId: overrides.runId ?? RUN_ID,
    writerVersion: '0.21.0',
    startedAt: '2026-11-13T10:22:05Z',
    finishedAt: FINISHED_AT,
    request: { command: 'validate', suite: request.suite, flags: [] },
    tree: request.decision.tree,
    submodules: request.decision.submodules,
    runtimeKey: overrides.runtimeKey ?? request.decision.runtimeKey,
    runtime: { ...request.decision.runtime },
    steps: Object.entries(outcomes).map(([name, outcome]) => ({
      fingerprint: request.fingerprints.get(name) ?? `unknown step ${name}`,
      name,
      phase: 'Checks',
      outcome,
      durationSecs: 1,
      scope: 'full',
      provenance: 'executed',
      ...(outcome === 'failed' && overrides.extraction ? { extraction: overrides.extraction } : {}),
      ...(outcome === 'failed' && overrides.outputFiles ? { outputFiles: overrides.outputFiles } : {}),
    })),
  };
}

/** Decide `request` from a note holding `records`, oldest first; no records means no note. */
export function decideFrom(request: BuiltRequest, ...records: LedgerRecord[]): Decision {
  const note = records.length === 0
    ? ({ kind: 'missing' } as const)
    : ({ kind: 'bytes', bytes: Buffer.from(records.map((record) => serializeRecord(record)).join('\n')) } as const);
  return decide(request.decision, note);
}

/** A runner result with one executed step, or with the phases given. */
export function createRun(passed: boolean, overrides: Partial<ValidationResult> = {}): ValidationResult {
  return {
    passed,
    timestamp: FINISHED_AT,
    treeHash: TREE,
    summary: passed ? 'Validation passed' : 'lint failed',
    phases: [
      {
        name: 'Checks',
        passed,
        durationSecs: 1,
        steps: [{ name: 'lint', provenance: 'executed', outcome: passed ? 'passed' : 'failed', passed, durationSecs: 1 }],
      },
    ],
    ...overrides,
  };
}

/** Every step of the suite config passed. */
export const ALL_PASSED = { typecheck: 'passed', lint: 'passed', build: 'passed', evals: 'passed' };

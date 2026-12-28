/**
 * The result document (spec 2.10): one shape for validate, pre-commit, --check
 * and state, always valid against the strict schema.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RuntimeSchema, ValidationResultStrictSchema, type ValidationResult } from '@vibe-validate/core';
import { computeRuntime, type Decision } from '@vibe-validate/history';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';

import { displayCoverage } from '../../src/utils/display-cached-result.js';
import { buildRequest, type BuiltRequest } from '../../src/utils/request.js';
import { buildResultDocument, type ResultDocumentInput } from '../../src/utils/result-document.js';
import { outcomeOf, type Outcome } from '../../src/utils/verdict.js';
import { setupTempDirTest } from '../helpers/commander-test-setup.js';
import {
  ALL_PASSED,
  createRequest,
  createRun,
  createSuiteConfig,
  createTreeHash,
  decideFrom,
  FINISHED_AT,
  NOW,
  recordFor,
  RUN_ID,
  TOP_LEVEL,
  TREE,
} from '../helpers/suite-fixtures.js';

const EXTRACTION = { summary: '1 error', totalErrors: 1, errors: [{ message: 'no-unused-vars', file: 'a.ts', line: 3 }] };

/** Build a document and require it to meet the strict schema, `passed` first. */
function build(input: Omit<ResultDocumentInput, 'now'>): ValidationResult {
  const document = buildResultDocument({ ...input, now: NOW });
  expect(() => ValidationResultStrictSchema.parse(document)).not.toThrow();
  expect(Object.keys(document)[0]).toBe('passed');
  return document;
}

/** The document a command prints when it executed nothing and only read the ledger. */
function answer(command: ResultDocumentInput['command'], request: BuiltRequest, decision: Decision): ValidationResult {
  return build({ command, request, decision, outcome: outcomeOf(request.decision.required, decision) });
}

function stepsOf(document: ValidationResult) {
  return new Map((document.phases ?? []).flatMap((phase) => phase.steps).map((step) => [step.name, step]));
}

describe('a hit', () => {
  const request = createRequest('commit');
  const decision = decideFrom(request, recordFor(request, ALL_PASSED));

  it('validate reports a cached pass with exitCode 0 and the run behind each step', () => {
    const document = answer('validate', request, decision);
    expect(document).toMatchObject({ passed: true, verdict: 'passed', exitCode: 0, isCachedResult: true, suite: 'commit', treeHash: TREE, timestamp: new Date(FINISHED_AT).toISOString() });
    expect(document).not.toHaveProperty('checkExitCode');
    expect(document).not.toHaveProperty('recording');
    expect(document).not.toHaveProperty('runId');
    expect(stepsOf(document).get('lint')).toEqual({ name: 'lint', provenance: 'cached', durationSecs: 0, cachedFrom: { runId: RUN_ID, age: '2h' } });
  });

  it.each(['check', 'state'] as const)('%s carries checkExitCode in place of exitCode', (command) => {
    const document = answer(command, request, decision);
    expect(document).toMatchObject({ passed: true, checkExitCode: 0 });
    expect(document).not.toHaveProperty('exitCode');
  });

  it('names advisory failures the answering run recorded', () => {
    const advisory = decideFrom(request, recordFor(request, { typecheck: 'passed', lint: 'failed-advisory' }));
    expect(answer('validate', request, advisory)).toMatchObject({ passed: true, advisoryFailures: ['lint'] });
  });
});

describe('a check or state that is not covered', () => {
  const request = createRequest();

  it('shows the recorded failure with its extraction and names the step', () => {
    const document = answer('state', request, decideFrom(request, recordFor(request, { ...ALL_PASSED, lint: 'failed' }, { extraction: EXTRACTION })));
    expect(document).toMatchObject({ passed: false, verdict: 'failed', checkExitCode: 1, failedStep: 'lint' });
    expect(document).not.toHaveProperty('isCachedResult');
    expect(stepsOf(document).get('lint')).toEqual({
      name: 'lint',
      provenance: 'uncovered',
      outcome: 'failed',
      durationSecs: 0,
      reason: `recorded failure in run ${RUN_ID}, nothing executed`,
      extraction: EXTRACTION,
    });
    expect(stepsOf(document).get('typecheck')?.provenance).toBe('cached');
  });

  it('names the saved output of the failed step, for as long as it is there', () => {
    const { testDir, cleanup } = setupTempDirTest('vv-saved-output');
    try {
      const combined = join(testDir, 'combined.jsonl');
      const stderr = join(testDir, 'stderr.log');
      const outputFiles = { combined, stderr };
      const decision = decideFrom(request, recordFor(request, { ...ALL_PASSED, lint: 'failed' }, { outputFiles }));
      const shown = () => stepsOf(answer('state', request, decision)).get('lint')?.outputFiles;

      expect(shown()).toBeUndefined();
      writeFileSync(combined, '{}\n');
      expect(shown()).toEqual({ combined });
      writeFileSync(stderr, 'boom\n');
      expect(shown()).toEqual(outputFiles);
    } finally {
      cleanup();
    }
  });

  it('blames the step that failed, not one vv stopped, even when the stopped step comes first', () => {
    const document = answer('state', request, decideFrom(request, recordFor(request, { typecheck: 'stopped', lint: 'failed' })));
    expect(document).toMatchObject({ verdict: 'failed', checkExitCode: 1, failedStep: 'lint', summary: 'lint failed' });
    expect(stepsOf(document).get('typecheck')).toMatchObject({ outcome: 'stopped', reason: `stopped in run ${RUN_ID}, nothing executed` });
  });

  it('names no failed step when the only recorded non-pass was stopped', () => {
    const document = answer('state', request, decideFrom(request, recordFor(request, { ...ALL_PASSED, typecheck: 'stopped' })));
    expect(document).toMatchObject({ verdict: 'not-verified', checkExitCode: 2, notVerified: { detail: `stopped in run ${RUN_ID}, nothing executed: typecheck` } });
    expect(document).not.toHaveProperty('failedStep');
  });

  it('outside a repository says so in the words of the verdict line', () => {
    const outcome: Outcome = { kind: 'not-a-git-repository' };
    expect(build({ command: 'check', request, decision: decideFrom(request), outcome }).notVerified).toEqual({ reason: 'uncovered', detail: 'not a git repository' });
  });

  it('leaves out a recorded extraction or outcome this version cannot read', () => {
    const decision = decideFrom(request, recordFor(request, { lint: 'from-the-future' }));
    expect(answer('check', request, decision)).not.toHaveProperty('failedStep');
    const [reason] = decision.kind === 'miss' ? [...decision.uncovered.values()].filter(({ code }) => code === 'failed') : [];
    Object.assign(reason as object, { extraction: { errors: 'not a list' } });
    const step = stepsOf(answer('state', request, decision)).get('lint');
    expect(step).not.toHaveProperty('extraction');
    expect(step).not.toHaveProperty('outcome');
  });

  it('says the tree has no record at all', () => {
    const decision = decideFrom(request);
    const document = build({ command: 'check', request, decision, outcome: outcomeOf(request.decision.required, decision), exists: false });
    expect(document).toMatchObject({
      passed: false,
      verdict: 'not-verified',
      checkExitCode: 2,
      exists: false,
      notVerified: { reason: 'uncovered', detail: 'never ran: typecheck, lint, build, evals' },
    });
    expect(document).not.toHaveProperty('failedStep');
  });
});

describe('a run', () => {
  const request = createRequest();
  const decision = decideFrom(request, recordFor(request, { typecheck: 'passed' }));
  /** What the runner returns: one step answered from the plan, one failed, one that never ran. */
  const run: ValidationResult = {
    passed: false,
    timestamp: '2026-11-13T12:00:00.000Z',
    treeHash: TREE,
    summary: 'build failed',
    failedStep: 'build',
    phases: [
      {
        name: 'Checks',
        passed: false,
        durationSecs: 2,
        steps: [
          { name: 'typecheck', provenance: 'cached', durationSecs: 0, cachedFrom: { runId: RUN_ID, age: '2h' } },
          { name: 'build', command: 'tsc', exitCode: 2, passed: false, outcome: 'failed', provenance: 'executed', durationSecs: 2 },
        ],
      },
      { name: 'Evals', passed: false, durationSecs: 0, steps: [{ name: 'evals', provenance: 'not-run', reason: 'needs build failed', durationSecs: 0 }] },
    ],
  };

  it('keeps the runner result and adds the verdict, run id and what was recorded', () => {
    const document = build({
      command: 'validate',
      request,
      decision,
      outcome: { kind: 'executed', run },
      runId: 'run-2',
      notRecorded: [{ reason: 'tree-changed', changedPaths: ['a.txt'] }],
    });
    expect(document).toMatchObject({
      passed: false,
      verdict: 'failed',
      exitCode: 1,
      runId: 'run-2',
      failedStep: 'build',
      summary: 'build failed',
      timestamp: run.timestamp,
      recording: { recorded: 'failures-only', reason: 'tree-changed', changedPaths: ['a.txt'] },
      phases: run.phases,
    });
    expect(document).not.toHaveProperty('isCachedResult');
  });

  it('a lock held by another run is not-verified with exit 3 and nothing recorded', () => {
    const holder = { pid: 42, startTime: FINISHED_AT, treeHash: TREE };
    const document = build({ command: 'validate', request, decision, outcome: { kind: 'lock-held', holder } });
    expect(document).toMatchObject({ passed: false, verdict: 'not-verified', exitCode: 3, notVerified: { reason: 'lock-held' } });
    expect(document.notVerified?.detail).toContain('pid 42');
    expect(document).not.toHaveProperty('recording');
  });

  it('a failed dependency lock check fails under the name it has today', () => {
    const document = build({ command: 'pre-commit', request, decision, outcome: { kind: 'dependency-check-failed' } });
    expect(document).toMatchObject({ passed: false, verdict: 'failed', exitCode: 1, failedStep: 'Dependency Lock Check' });
    expect(document).not.toHaveProperty('recording');
  });

  it.each([
    ['the runner reported a failure', createRun(false, { failedStep: 'lint' }), 'lint failed'],
    ['no step ran', createRun(true, { phases: [] }), 'Validation failed'],
  ])('is not a pass when %s', (_why, failed, summary) => {
    const document = build({ command: 'validate', request, decision, outcome: { kind: 'executed', run: failed } });
    expect(document).toMatchObject({ passed: false, verdict: 'failed', exitCode: 1, summary });
  });
});

describe('runtime', () => {
  it('has the shape core puts in documents', () => {
    expect(() => RuntimeSchema.strict().parse(computeRuntime(['CI']).runtime)).not.toThrow();
  });
});

function renderCoverage(request: BuiltRequest, decision: Decision, nothingExecuted?: boolean): string[] {
  const lines: string[] = [];
  displayCoverage(request, decision, { write: (line) => lines.push(line), now: NOW, nothingExecuted });
  return lines;
}

describe('displayCoverage', () => {
  it('shows each cached step with its run, and one line per reason a step is uncovered', () => {
    const request = createRequest();
    const decision = decideFrom(request, recordFor(request, { typecheck: 'passed', lint: 'failed' }));
    const lines = renderCoverage(request, decision);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(`typecheck - CACHED (run ${RUN_ID}, 2h)`);
    expect(lines[1]).toContain(`recorded failure in run ${RUN_ID}: lint`);
    expect(renderCoverage(request, decision, true)[1]).toContain(`recorded failure in run ${RUN_ID}, nothing executed: lint`);
    expect(lines[2]).toContain('never ran: build, evals');
  });
});

describe('cacheEnv values', () => {
  const VALUE = 'vv-cache-env-value-7f3a';

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reach no output, with VV_DEBUG on', () => {
    vi.stubEnv('VV_DEBUG', '1');
    vi.stubEnv('MODEL_API_KEY', VALUE);
    const written: string[] = [];
    const capture = (...args: unknown[]): void => {
      written.push(args.map(String).join(' '));
    };
    for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation(capture);
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => {
        capture(chunk);
        return true;
      });
    }

    const config = createSuiteConfig({ validation: { cacheEnv: ['MODEL_API_KEY'] } });
    const request = buildRequest(config, TOP_LEVEL, 'default', createTreeHash());
    const decisions = [
      decideFrom(request, recordFor(request, ALL_PASSED)),
      decideFrom(request, recordFor(request, ALL_PASSED, { runtimeKey: 'another-runtime' })),
    ];
    for (const decision of decisions) {
      displayCoverage(request, decision);
      capture(yaml.stringify(answer('state', request, decision)));
    }

    const output = written.join('\n');
    expect(output).toContain('MODEL_API_KEY');
    expect(output).toContain('runtime-mismatch (cacheEnv names or values differ)');
    expect(output).not.toContain(VALUE);
  });
});

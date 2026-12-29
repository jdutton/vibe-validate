/**
 * The request a command asks the ledger: the steps its suite selects, each
 * under its fingerprint, on one tree, submodule map and runtime (spec 2.2, 2.4).
 */

import {
  effectiveCacheEnv,
  findCacheEnvSecretWarnings,
  needsClosure,
  selectPhases,
  stepDependencies,
  type SelectedPhase,
  type VibeValidateConfig,
} from '@vibe-validate/config';
import type { TreeHashResult } from '@vibe-validate/git';
import { computeRuntime, effectiveWorkingDirectory, stepFingerprint, type DecisionRequest } from '@vibe-validate/history';
import chalk from 'chalk';

/** A suite's selection, and the question `decide()` answers about it. */
export interface BuiltRequest {
  suite: string;
  phases: SelectedPhase[];
  /** Fingerprint by step name, in config order. */
  fingerprints: Map<string, string>;
  /**
   * By step name, the earlier steps of the config that the suite leaves out although the step may
   * read their output. A pass then counts only for suites that leave them out too.
   */
  without: Map<string, string[]>;
  decision: DecisionRequest;
}

function leftOut(config: VibeValidateConfig, selected: ReadonlySet<string>): Map<string, string[]> {
  // Also those with continueOnError: they may fail, but what they write is read all the same
  const dependencies = stepDependencies(config.validation.phases.map((phase) => ({ phase, steps: phase.steps })));
  return new Map([...selected].map((name) => [name, [...needsClosure(dependencies, [name])].filter((other) => !selected.has(other))]));
}

let secretNamesWarned = false;

/** Warn once per process about `cacheEnv` names that look like secrets. Names only, on stderr. */
function warnSecretNames(cacheEnv: readonly string[]): void {
  if (secretNamesWarned) return;
  secretNamesWarned = true;
  for (const warning of findCacheEnvSecretWarnings(cacheEnv)) console.error(chalk.yellow(`⚠️  ${warning}`));
}

/**
 * Build the request for `suite` from the config and a tree hash already taken;
 * it runs no git command.
 *
 * A hash without a submodule map (outside a repository) asks with `unknown`,
 * which `decide()` never answers: no map is not the same as no submodules.
 *
 * @param configDir - The directory the config was found in, where steps run by default
 * @throws When the suite selects no steps: an empty request would count as covered
 */
export function buildRequest(config: VibeValidateConfig, configDir: string, suite: string, hash: TreeHashResult): BuiltRequest {
  const cacheEnv = effectiveCacheEnv(config);
  warnSecretNames(cacheEnv);

  const phases = selectPhases(config, suite);
  const topLevel = hash.topLevel ?? configDir;
  const required = phases
    .flatMap(({ steps }) => steps)
    .map((step) => ({
      name: step.name,
      fingerprint: stepFingerprint({
        name: step.name,
        command: step.command,
        effectiveCwd: effectiveWorkingDirectory({ topLevel, configDir, cwd: step.cwd }),
        env: step.env,
        continueOnError: step.continueOnError ?? false,
      }),
    }));
  if (required.length === 0) {
    throw new Error(`suite "${suite}" selects no steps, so there is nothing to validate`);
  }

  return {
    suite,
    phases,
    fingerprints: new Map(required.map(({ name, fingerprint }) => [name, fingerprint])),
    without: leftOut(config, new Set(required.map(({ name }) => name))),
    decision: { tree: hash.hash, submodules: hash.submodules ?? 'unknown', ...computeRuntime(cacheEnv), required },
  };
}

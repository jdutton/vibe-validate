/**
 * Runner Adapter
 *
 * Adapts structured VibeValidateConfig to ValidationConfig for the core runner.
 */

import type { VibeValidateConfig } from '@vibe-validate/config';
import type { ValidationConfig, ValidationPhase, ValidationStep, PhaseResult, StepResult } from '@vibe-validate/core';
import { stripGitEnv } from '@vibe-validate/core';
import chalk from 'chalk';

import type { AgentContext } from './context-detector.js';

export interface RunnerOptions {
  force?: boolean;
  verbose: boolean;
  yaml?: boolean;
  debug?: boolean;
  context: AgentContext;
}

/**
 * Create a runner configuration from loaded config
 *
 * @param config Loaded vibe-validate configuration
 * @param options Runner options (force, format, context)
 * @returns ValidationConfig ready for the runner
 */
export function createRunnerConfig(
  config: VibeValidateConfig,
  options: RunnerOptions
): ValidationConfig {
  // Convert process.env to Record<string, string> for the runner's `env`.
  // Strip dangerous GIT_* vars (GIT_DIR, GIT_INDEX_FILE, …) here so they
  // never enter the runner pipeline. Without this scrub, the runner would
  // pass them as `options.env` to spawnCommand, where they'd be re-injected
  // on top of the spawn-boundary scrub. spawnCommand also re-scrubs the
  // merged env defensively (belt + suspenders).
  const envVars = stripGitEnv(process.env);

  // Choose callbacks based on verbosity
  const callbacks = options.verbose
    ? createVerboseCallbacks(options.yaml)
    : createMinimalCallbacks(options.yaml);

  const phases = (config.validation?.phases ?? []) as ValidationPhase[];
  return {
    phases,
    // The schema defaults validation.failFast to true; a phase's own failFast overrides it
    failFast: config.validation?.failFast ?? true,
    needs: collectNeeds(phases),
    verbose: options.verbose, // Pass verbose flag to runner for output streaming
    yaml: options.yaml, // Pass yaml flag to runner for stdout/stderr routing
    debug: options.debug ?? false, // Enable debug mode to create output files for all steps
    developerFeedback: config.developerFeedback ?? false, // Enable extraction quality alerts for dogfooding
    extractors: config.extractors, // Pass extractor configuration for plugin loading
    env: envVars,
    ...callbacks,
  };
}

/**
 * Each step's `needs`, keyed by step name (names are unique, spec 2.16)
 */
function collectNeeds(phases: readonly ValidationPhase[]): ReadonlyMap<string, readonly string[]> {
  const needs = new Map<string, readonly string[]>();
  for (const step of phases.flatMap(phase => phase.steps)) {
    if (step.needs && step.needs.length > 0) {
      needs.set(step.name, step.needs);
    }
  }
  return needs;
}

/**
 * Create verbose console callbacks (colorful, detailed progress)
 */
function createVerboseCallbacks(yaml: boolean = false): Pick<ValidationConfig, 'onPhaseStart' | 'onPhaseComplete' | 'onStepStart' | 'onStepComplete'> {
  // When yaml mode is on, write to stderr to keep stdout clean for YAML data
  const log = yaml ?
    (msg: string) => process.stderr.write(msg + '\n') :
    (msg: string) => console.log(msg);

  return {
    onPhaseStart: (phase: ValidationPhase) => {
      log(chalk.blue(`\n🔄 Running phase: ${phase.name}`));
    },
    onPhaseComplete: (phase: ValidationPhase, result: PhaseResult) => {
      if (result.passed) {
        log(chalk.green(`✅ Phase ${phase.name} completed successfully`));
      } else {
        log(chalk.red(`❌ Phase ${phase.name} failed`));
      }
    },
    onStepStart: (step: ValidationStep) => {
      log(chalk.gray(`  ⏳ ${step.name}...`));
    },
    onStepComplete: (step: ValidationStep, result: StepResult) => {
      if (result.passed) {
        log(chalk.green(`  ✅ ${step.name} (${result.durationSecs}s)`));
      } else {
        log(chalk.red(`  ❌ ${step.name} failed (${result.durationSecs}s)`));
        // v0.15.0: output field removed, extraction.summary used instead
        if (result.extraction?.summary) {
          log(chalk.red(`     ${result.extraction.summary}`));
        }
      }
    },
  };
}

/**
 * Create minimal callbacks (agent-friendly YAML output)
 */
function createMinimalCallbacks(yaml: boolean = false): Pick<ValidationConfig, 'onPhaseStart' | 'onPhaseComplete' | 'onStepStart' | 'onStepComplete'> {
  // Minimal YAML-structured progress output
  // When yaml mode is on, write to stderr to keep stdout clean for YAML data
  const log = yaml ?
    (msg: string) => process.stderr.write(msg + '\n') :
    (msg: string) => console.log(msg);

  return {
    onPhaseStart: (phase: ValidationPhase) => {
      log(`phase_start: ${phase.name}`);
    },
    onPhaseComplete: (phase: ValidationPhase, result: PhaseResult) => {
      log(`phase_complete: ${phase.name} (${result.passed ? 'passed' : 'failed'})`);
    },
    onStepStart: (step: ValidationStep) => {
      log(`  step_start: ${step.name}`);
    },
    onStepComplete: (step: ValidationStep, result: StepResult) => {
      log(`  step_complete: ${step.name} (${result.passed ? 'passed' : 'failed'}, ${result.durationSecs}s)`);
    },
  };
}

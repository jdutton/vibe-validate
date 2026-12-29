/**
 * @vibe-validate/core
 *
 * Core validation engine: phases, parallel steps, fail-fast, and steps answered from the caller's cache.
 *
 * ## Features
 *
 * - **Plan**: The caller names the steps it already has an answer for; they are not run
 * - **Parallel Execution**: Run validation steps concurrently for speed
 * - **Fail-Fast**: Stop on first failure with proper process cleanup
 * - **Signal Handling**: Ctrl-C and SIGTERM stop the running steps, with their children, before vv exits
 * - **Language Agnostic**: Works with any command-line tool
 *
 * ## Example Usage
 *
 * ```typescript
 * import { runValidation } from '@vibe-validate/core';
 *
 * const result = await runValidation({
 *   phases: [
 *     {
 *       name: 'Type Checking',
 *       steps: [
 *         { name: 'TypeScript', command: 'tsc --noEmit' },
 *         { name: 'ESLint', command: 'eslint src/' },
 *       ],
 *     },
 *     {
 *       name: 'Testing',
 *       steps: [
 *         { name: 'Unit Tests', command: 'npm test' },
 *       ],
 *     },
 *   ],
 *   failFast: true,
 *   needs: new Map(),
 * });
 *
 * if (result.passed) {
 *   console.log('✅ Validation passed!');
 * } else {
 *   console.error('❌ Validation failed:', result.failedStep);
 * }
 * ```
 *
 * @packageDocumentation
 */

// Export configuration types (Zod-inferred from @vibe-validate/config)
export type {
  ValidationStep,
  ValidationPhase,
} from '@vibe-validate/config';

// Export result types (Zod-inferred from result-schema)
export type {
  ValidationResult,
  StepResult,
  StepOutcome,
  StepProvenance,
  PhaseResult,
  OutputFiles,
  OwnFailureFields,
} from './result-schema.js';

// Export runtime types (from runner.ts - non-serializable)
export type {
  ValidationConfig,
  StepsOutcome,
} from './runner.js';
export type { RunPlan, RunnerTimers } from './step-guards.js';

// Export core runner functions
export {
  runValidation,
  runStepsInParallel,
  parseFailures,
} from './runner.js';

// Export process utilities
export {
  stopProcessGroup,
  stoppingOnSignals,
  spawnCommand,
  getGitRoot,
  resolveGitRelativePath,
  stripGitEnv,
} from './process-utils.js';

// How a finished process ended, in words
export { classifyStepExit, explainStepExit } from './step-exit.js';

// Export filesystem utilities
export {
  ensureDir,
  ensureDirSync,
  warnOutputSkipped,
  getTempDir,
  getTempFilename,
  createLogFileWrite,
  createCombinedJsonl,
} from './fs-utils.js';

// Export validation result schema and validators
export {
  ValidationResultSchema,
  StepResultSchema,
  StepOutcomeSchema,
  StepProvenanceSchema,
  RuntimeSchema,
  PhaseResultSchema,
  CommandExecutionSchema,
  OperationMetadataSchema,
  OutputFilesSchema,
  ValidationResultStrictSchema,
  StepResultStrictSchema,
  PhaseResultStrictSchema,
  safeValidateResult,
  validateResult,
  isOwnStepFailure,
  findFailedStepResult,
  readLoosePhases,
  type LooseStepResult,
} from './result-schema.js';

// Export shared schema utilities (re-exported from @vibe-validate/config)
export {
  createSafeValidator,
  createStrictValidator,
} from '@vibe-validate/config';

// Export JSON Schema generation
export {
  validationResultJsonSchema,
  generateValidationResultJsonSchema,
} from './result-schema-export.js';

// Export run output parser (shared by run command and phase runner)
export {
  parseVibeValidateOutput,
  type ParsedVibeValidateOutput,
} from './run-output-parser.js';

// Export output capture schemas and types
export type {
  OutputLine,
  CapturedOutput,
} from './output-capture-schema.js';

export {
  OutputLineSchema,
  CapturedOutputSchema,
} from './output-capture-schema.js';

// Export ParentContext schema and utilities
export {
  PARENT_CONTEXT_ENV,
  MAX_NESTED_DEPTH,
  ParentContextSchema,
  readParentContext,
  buildChildContext,
  serializeForEnv,
} from './parent-context.js';
export type { ParentContext, ChildContextInput } from './parent-context.js';

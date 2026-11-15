/**
 * @vibe-validate/config
 *
 * Configuration system for vibe-validate with YAML-first design
 * and Zod schema validation.
 *
 * @example Basic YAML configuration
 * ```yaml
 * # vibe-validate.config.yaml
 * $schema: https://raw.githubusercontent.com/jdutton/vibe-validate/main/packages/config/config.schema.json
 *
 * git:
 *   mainBranch: main
 *
 * validation:
 *   phases:
 *     - name: Type Checking
 *       parallel: false
 *       steps:
 *         - name: TypeScript
 *           command: tsc --noEmit
 * ```
 */

// Core schema types and validation
export {
  type ValidationStep,
  type ValidationPhase,
  type ValidationConfig,
  type GitConfig,
  type CIConfig,
  type DependencyLockCheckConfig,
  type HooksConfig,
  type SecretScanningConfig,
  type SyncGuardMode,
  type ExtractorTrustLevel,
  type ExtractorCategoryConfig,
  type ExternalExtractorConfig,
  type ExtractorsConfig,
  type VibeValidateConfig,
  ValidationStepSchema,
  ValidationPhaseSchema,
  ValidationConfigSchema,
  GitConfigSchema,
  CIConfigSchema,
  DependencyLockCheckSchema,
  HooksConfigSchema,
  SecretScanningSchema,
  SyncGuardModeSchema,
  DEFAULT_SYNC_GUARD_MODE,
  ExtractorTrustLevelSchema,
  ExtractorCategoryConfigSchema,
  ExternalExtractorConfigSchema,
  ExtractorsConfigSchema,
  VibeValidateConfigSchema,
  validateConfig,
  safeValidateConfig,
} from './schema.js';

// Suites, needs and cacheEnv (spec 2.15, 2.16)
export { type Suite, SuiteSchema } from './schema.js';
export {
  type ConfigIssue,
  DEFAULT_SUITE,
  DEFAULT_CACHE_ENV,
  SUITE_NAME_PATTERN,
  EMPTY_STEP_SUITES_MESSAGE,
  findConfigIssues,
  isRunScopeIssue,
  effectiveCacheEnv,
  findCacheEnvSecretWarnings,
  declaredSuites,
  includesClosure,
  type SuiteIncludes,
} from './suites.js';
export {
  type SelectedPhase,
  type SuiteCommand,
  UnknownSuiteError,
  selectPhases,
  needsClosure,
  needsMap,
  resolveSuite,
} from './selection.js';
export {
  RUNSCOPE_RECIPES,
  RUNSCOPE_RECIPE_CI,
  RUNSCOPE_RECIPE_LOCAL,
  RUNSCOPE_RECIPE_TWO_TIERS,
  MIGRATION_DOCS_URL,
} from './recipes.js';

// Config loading
export {
  CONFIG_FILE_NAME,
  loadConfigFromFile,
  findAndLoadConfig,
} from './loader.js';

// Git configuration constants and helpers
export { GIT_DEFAULTS } from './constants.js';
export { getRemoteBranch, getMainBranch, getRemoteOrigin } from './git-helpers.js';

// Shared schema utilities (foundational - no dependencies)
export { createSafeValidator, createStrictValidator } from './schema-utils.js';

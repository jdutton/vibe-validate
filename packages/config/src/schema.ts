/**
 * Configuration Schema with Zod Validation
 *
 * TypeScript-first configuration system for vibe-validate.
 * Provides runtime validation and type safety for all configuration options.
 */

import { z } from 'zod';

import { GIT_DEFAULTS } from './constants.js';
import { createStrictValidator } from './schema-utils.js';
import { EMPTY_STEP_SUITES_MESSAGE, findConfigIssues } from './suites.js';

/**
 * Validation Step Schema
 *
 * Defines a single validation step (typecheck, lint, test, etc.)
 */
export const ValidationStepSchema = z.object({
  /** Human-readable step name (e.g., "TypeScript type checking") */
  name: z.string().min(1, 'Step name cannot be empty'),

  /** Command to execute (e.g., "npm run typecheck") */
  command: z.string().min(1, 'Command cannot be empty'),

  /** Optional: Description of what this step does (for documentation) */
  description: z.string().optional(),

  /** Optional: Timeout in milliseconds; vv stops the step when it runs out (default: the phase's, else none) */
  timeout: z.number().positive().optional(),

  /** Optional: Continue on failure (default: false) */
  continueOnError: z.boolean().optional(),

  /** Optional: Environment variables for this step */
  env: z.record(z.string(), z.string()).optional(),

  /** Optional: Working directory for this step, relative to git root (default: git root) */
  cwd: z.string().optional(),

  /** Optional: Suites this step belongs to (default: the `default` suite). Needs validation.suites. */
  suites: z.array(z.string()).min(1, EMPTY_STEP_SUITES_MESSAGE).optional(),

  /** Optional: Earlier steps this step needs; selecting this step selects them */
  needs: z.array(z.string()).optional(),
}).strict();

export type ValidationStep = z.infer<typeof ValidationStepSchema>;

/**
 * Validation Phase Schema
 *
 * Defines a phase containing one or more validation steps.
 * Phases are executed sequentially, but steps within a phase can be parallel.
 */
export const ValidationPhaseSchema = z.object({
  /** Phase name (e.g., "Pre-Qualification", "Testing") */
  name: z.string().min(1, 'Phase name cannot be empty'),

  /** Execute steps in parallel (default: false) */
  parallel: z.boolean().optional().default(false),

  /** Steps to execute in this phase */
  steps: z.array(ValidationStepSchema).min(1, 'Phase must have at least one step'),

  /** Optional: Timeout in milliseconds for each step that sets none (default: none, steps may run as long as they need) */
  timeout: z.number().positive().optional(),

  /** Optional: Fail fast - stop on first error (unset: the run's setting, which the CLI makes true) */
  failFast: z.boolean().optional(),
}).strict();

// Use input type (before defaults applied) to maintain optional field semantics
export type ValidationPhase = z.input<typeof ValidationPhaseSchema>;

/**
 * Suite Schema
 *
 * A named set of steps: those tagged with it plus those of the suites it includes.
 */
export const SuiteSchema = z.object({
  /** Optional: Suites whose steps this suite also selects (set union) */
  includes: z.array(z.string()).optional(),

  /** Optional: Run only when asked for by name (not reachable from `default`) */
  optIn: z.boolean().optional(),
}).strict();

export type Suite = z.infer<typeof SuiteSchema>;

/**
 * Validation Config Schema
 */
export const ValidationConfigSchema = z.object({
  /** Validation phases to execute */
  phases: z.array(ValidationPhaseSchema).min(1, 'At least one phase required'),

  /** Optional: Fail fast - stop all validation on first phase failure (default: true) */
  failFast: z.boolean().optional().default(true),

  /**
   * Optional: Named suites. Absent means one implicit `default` suite holding every step.
   * When present, `default` must be declared and hooks.preCommit.suite set.
   */
  suites: z.record(z.string(), SuiteSchema).optional(),

  /**
   * Optional: Environment variable names whose values key cached verdicts
   * (default: [CI, NODE_ENV]; a list replaces the default). Never list a secret.
   */
  cacheEnv: z.array(z.string()).optional(),
}).strict();

// Use input type (before defaults applied) to maintain optional field semantics
export type ValidationConfig = z.input<typeof ValidationConfigSchema>;

/**
 * Git Config Schema
 */
export const GitConfigSchema = z.object({
  /** Main branch name (default: main) */
  mainBranch: z.string().default(GIT_DEFAULTS.MAIN_BRANCH),

  /** Remote name (default: origin) */
  remoteOrigin: z.string().default(GIT_DEFAULTS.REMOTE_ORIGIN),

  /** Auto-sync with remote (default: false) */
  autoSync: z.boolean().default(GIT_DEFAULTS.AUTO_SYNC),

  /** Warn if branch is behind remote (default: true) */
  warnIfBehind: z.boolean().default(GIT_DEFAULTS.WARN_IF_BEHIND),
}).strict();

export type GitConfig = z.infer<typeof GitConfigSchema>;

/**
 * Dependency Lock Check Configuration Schema
 *
 * Controls when and how lock file verification runs to prevent cache poisoning.
 */
export const DependencyLockCheckSchema = z.object({
  /**
   * When to run lock file verification (default: validate)
   * - 'validate': Run during validation workflow
   * - 'pre-commit': Run during pre-commit hook
   * - 'disabled': Skip lock file verification
   */
  runOn: z.enum(['validate', 'pre-commit', 'disabled']).optional(),

  /**
   * Package manager to verify lock file for (default: auto-detect from ci.packageManager)
   * Auto-detection priority:
   * 1. ci.packageManager field
   * 2. package.json packageManager field
   * 3. Lock file detection (bun.lockb, yarn.lock, package-lock.json, pnpm-lock.yaml)
   *
   * Explicit configuration overrides auto-detection.
   */
  packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).optional(),

  /**
   * Custom command to verify lock file (optional)
   * If not specified, uses package manager's built-in check:
   * - npm: npm ci --dry-run
   * - pnpm: pnpm install --frozen-lockfile
   * - yarn: yarn install --frozen-lockfile
   * - bun: bun install --frozen-lockfile
   */
  command: z.string().optional(),
}).strict();

export type DependencyLockCheckConfig = z.infer<typeof DependencyLockCheckSchema>;

/**
 * CI/CD Configuration Schema
 */
export const CIConfigSchema = z.object({
  /** Node.js versions to test in CI (default: ['20', '22']) */
  nodeVersions: z.array(z.string()).optional(),

  /** Operating systems to test in CI (default: ['ubuntu-latest']) */
  os: z.array(z.string()).optional(),

  /**
   * Package manager to use in CI workflows (default: auto-detect)
   *
   * Auto-detection priority:
   * 1. package.json packageManager field
   * 2. Lock file detection (bun.lockb, yarn.lock, package-lock.json, pnpm-lock.yaml)
   *    Note: npm preferred over pnpm when both exist (more conservative default)
   *
   * Explicit configuration overrides auto-detection.
   */
  packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).optional(),

  /** Fail fast in matrix strategy (default: false) */
  failFast: z.boolean().optional(),

  /** Enable coverage reporting (default: false) */
  coverage: z.boolean().optional(),

  /**
   * Disable workflow sync check in doctor command (default: false)
   *
   * Set to true if your workflow requires manual customization that can't be
   * generated automatically (e.g., multi-language projects requiring Java setup,
   * custom environment variables, or non-standard CI providers).
   *
   * When enabled, `vibe-validate doctor` will skip workflow sync validation.
   */
  disableWorkflowCheck: z.boolean().optional().default(false),

  /**
   * Dependency lock file verification configuration (optional)
   *
   * Prevents cache poisoning by verifying lock files are in sync with package.json
   * before validation runs. Recommended for all Node.js projects.
   */
  dependencyLockCheck: DependencyLockCheckSchema.optional(),

  /** Optional: Custom npm registry URL for CI workflows */
  registryUrl: z.string().optional(),

  /** Optional: Environment variables to set in CI workflows */
  env: z.record(z.string()).optional(),

  /** Optional: GitHub Actions permissions for the workflow */
  permissions: z.record(z.string()).optional(),

  /** Optional: Suite the generated workflow runs (read only by generate-workflow and doctor) */
  suite: z.string().optional(),

  /** Optional: Concurrency settings for CI workflows */
  concurrency: z.object({
    /** Concurrency group expression */
    group: z.string(),
    /** Cancel in-progress runs when a new run is triggered (default: undefined) */
    cancelInProgress: z.boolean().optional(),
  }).strict().optional(),

  /** Optional: Additional setup steps to run before validation in CI */
  setupSteps: z.array(z.record(z.unknown())).optional(),
}).strict();

export type CIConfig = z.infer<typeof CIConfigSchema>;

/**
 * Secret Scanning Configuration Schema
 */
export const SecretScanningSchema = z.object({
  /** Enable secret scanning in pre-commit (default: true) */
  enabled: z.boolean().default(true),

  /**
   * Command to run for secret scanning (optional)
   * - Explicit command: "gitleaks protect --staged --verbose"
   * - Omit or "autodetect": Automatically detect and run available tools
   *
   * Default: autodetect (runs tools based on config file presence)
   * - Checks for .gitleaks.toml/.gitleaksignore and .secretlintrc.json
   * - Runs gitleaks if available and configured
   * - Runs secretlint if configured
   * - Falls back to gitleaks or secretlint if no config files present
   */
  scanCommand: z.string().min(1, 'scanCommand cannot be empty').optional(),
}).strict();

export type SecretScanningConfig = z.infer<typeof SecretScanningSchema>;

/**
 * Default pre-commit command
 */
const DEFAULT_PRE_COMMIT_COMMAND = 'npx vibe-validate pre-commit';

/**
 * Behaviour of a pre-commit sync guard.
 *
 * Neither sync guard is a correctness condition — being behind a branch does not
 * make the code you are committing wrong. They exist to tell you something
 * useful early. Blocking a commit for a non-correctness reason pushes people to
 * `git commit --no-verify`, which skips *everything* (secret scanning,
 * validation, partial-stage detection), so the default is to inform rather than
 * gate.
 *
 * - `warn`  — run the check, print a notice, allow the commit (default)
 * - `block` — run the check and fail the commit when behind
 * - `off`   — skip the check entirely, **including its network fetch**
 */
export const SyncGuardModeSchema = z.enum(['warn', 'block', 'off']);

export type SyncGuardMode = z.infer<typeof SyncGuardModeSchema>;

/**
 * Shipped default for both sync guards.
 *
 * Exported so callers reading the config can fall back to the same value the
 * schema applies, instead of hardcoding a second copy that can drift.
 */
export const DEFAULT_SYNC_GUARD_MODE: SyncGuardMode = 'warn';

/**
 * Hooks Configuration Schema
 */
export const HooksConfigSchema = z.object({
  /** Pre-commit hook configuration */
  preCommit: z.object({
    /** Enable pre-commit hook checking (default: true) */
    enabled: z.boolean().default(true),

    /** Custom pre-commit command (default: 'npx vibe-validate pre-commit') */
    command: z.string().default(DEFAULT_PRE_COMMIT_COMMAND),

    /**
     * Behaviour when the branch is behind the base branch, e.g. `origin/main`
     * (default: 'warn'). Being behind the base is the normal mid-PR state.
     */
    baseBranchSync: SyncGuardModeSchema.default(DEFAULT_SYNC_GUARD_MODE),

    /**
     * Behaviour when the branch is behind its own remote tracking branch —
     * someone else, or another machine, pushed to your branch (default: 'warn').
     */
    trackingBranchSync: SyncGuardModeSchema.default(DEFAULT_SYNC_GUARD_MODE),

    /** Secret scanning configuration (optional) */
    secretScanning: SecretScanningSchema.optional(),

    /** Suite `vv pre-commit` runs; required when validation.suites is present */
    suite: z.string().optional(),
  }).strict().optional().default({
    enabled: true,
    command: DEFAULT_PRE_COMMIT_COMMAND,
  }),
}).strict();

export type HooksConfig = z.infer<typeof HooksConfigSchema>;

/**
 * Locking Configuration Schema
 *
 * Controls concurrent validation behavior and lock scoping.
 */
export const LockingConfigSchema = z.object({
  /** Enable locking to prevent concurrent validations (default: true) */
  enabled: z.boolean().default(true),

  /**
   * Concurrency scope for lock files (default: 'directory')
   * - 'directory': Each working directory has its own lock (allows parallel worktrees)
   * - 'project': All directories for the same project share a lock (prevents port/DB conflicts)
   */
  concurrencyScope: z.enum(['directory', 'project']).default('directory'),

  /**
   * Project identifier for project-scoped locking (optional)
   * Auto-detected from git remote URL or package.json if not specified.
   * Required when concurrencyScope is 'project' and cannot be auto-detected.
   */
  projectId: z.string().optional(),
}).strict();

export type LockingConfig = z.infer<typeof LockingConfigSchema>;

/**
 * Extractor Trust Level
 *
 * Controls security sandbox behavior for extractors:
 * - 'full': Run with full Node.js access (trusted code)
 * - 'sandbox': Run in isolated V8 context with limited API access (untrusted code)
 */
export const ExtractorTrustLevelSchema = z.enum(['full', 'sandbox']);

export type ExtractorTrustLevel = z.infer<typeof ExtractorTrustLevelSchema>;

/**
 * Extractor Category Config Schema
 *
 * Shared configuration for built-in and local plugin extractors.
 */
export const ExtractorCategoryConfigSchema = z.object({
  /** Trust level for extractors in this category (default varies by category) */
  trust: ExtractorTrustLevelSchema.optional(),

  /** List of extractor names to disable (default: []) */
  disable: z.array(z.string()).optional().default([]),
}).strict();

export type ExtractorCategoryConfig = z.infer<typeof ExtractorCategoryConfigSchema>;

/**
 * External Extractor Config Schema
 *
 * Configuration for an explicit npm package extractor.
 */
export const ExternalExtractorConfigSchema = z.object({
  /** npm package name (e.g., '@my-org/vibe-validate-plugin-gradle') */
  package: z.string().min(1, 'Package name cannot be empty'),

  /** Trust level (default: 'sandbox') */
  trust: ExtractorTrustLevelSchema.optional().default('sandbox'),
}).strict();

export type ExternalExtractorConfig = z.infer<typeof ExternalExtractorConfigSchema>;

/**
 * Extractors Configuration Schema
 *
 * Controls extractor plugin loading, trust levels, and selective disabling.
 */
export const ExtractorsConfigSchema = z.object({
  /**
   * Built-in extractors configuration
   * Default: { trust: 'full', disable: [] }
   */
  builtins: ExtractorCategoryConfigSchema.optional().default({
    trust: 'full',
    disable: [],
  }),

  /**
   * Local plugins configuration (auto-discovered from vibe-validate-local-plugins/)
   * Default: { trust: 'sandbox', disable: [] }
   */
  localPlugins: ExtractorCategoryConfigSchema.optional().default({
    trust: 'sandbox',
    disable: [],
  }),

  /**
   * External npm package extractors (explicit registration required)
   * Default: []
   */
  external: z.array(ExternalExtractorConfigSchema).optional().default([]),
}).strict();

export type ExtractorsConfig = z.infer<typeof ExtractorsConfigSchema>;

/**
 * Full Configuration Schema
 *
 * Root configuration object for vibe-validate.
 */
export const VibeValidateConfigSchema = z.object({
  /** Validation configuration */
  validation: ValidationConfigSchema,

  /** Git integration configuration */
  git: GitConfigSchema.optional().default({
    mainBranch: GIT_DEFAULTS.MAIN_BRANCH,
    remoteOrigin: GIT_DEFAULTS.REMOTE_ORIGIN,
    autoSync: GIT_DEFAULTS.AUTO_SYNC,
    warnIfBehind: GIT_DEFAULTS.WARN_IF_BEHIND,
  }),

  /** CI/CD configuration (for GitHub Actions workflow generation) */
  ci: CIConfigSchema.optional(),

  /** Hooks configuration (pre-commit, etc.) */
  hooks: HooksConfigSchema.optional().default({
    preCommit: {
      enabled: true,
      command: 'npx vibe-validate pre-commit',
    },
  }),

  /** Locking configuration (concurrency control) */
  locking: LockingConfigSchema.optional().default({
    enabled: true,
    concurrencyScope: 'directory',
  }),

  /**
   * Extractor plugins configuration (optional)
   *
   * Controls trust levels and selective disabling for extractors:
   * - Built-in extractors (shipped with vibe-validate)
   * - Local plugins (auto-discovered from vibe-validate-local-plugins/)
   * - External npm packages (explicit registration required)
   *
   * Default: { builtins: { trust: 'full', disable: [] }, localPlugins: { trust: 'sandbox', disable: [] }, external: [] }
   */
  extractors: ExtractorsConfigSchema.optional().default({
    builtins: { trust: 'full', disable: [] },
    localPlugins: { trust: 'sandbox', disable: [] },
    external: [],
  }),

  /**
   * Developer feedback for continuous quality improvement (optional, default: false)
   *
   * When enabled, provides additional alerts about extraction quality failures
   * to help improve extractors through dogfooding. Useful for:
   * - vibe-validate contributors
   * - Projects building custom extractors
   * - Teams wanting to improve validation feedback
   */
  developerFeedback: z.boolean().optional().default(false),
}).strict().superRefine((config, ctx) => {
  // Reached when the structure parsed (possibly with non-fatal issues); the
  // loader and safeValidateConfig also run findConfigIssues on the raw object,
  // so a structural failure never hides these.
  for (const issue of findConfigIssues(config)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
  }
});

// Use input type (before defaults applied) to maintain optional field semantics
export type VibeValidateConfig = z.input<typeof VibeValidateConfigSchema>;

/**
 * Validate configuration object
 *
 * @param config - Configuration object to validate
 * @returns Validated configuration with defaults applied
 * @throws ZodError if validation fails
 */
export const validateConfig = createStrictValidator(VibeValidateConfigSchema);

/** Format a path and message the way createSafeValidator does. */
function formatIssue(path: ReadonlyArray<string | number>, message: string): string {
  return path.length > 0 ? `${path.join('.')}: ${message}` : message;
}

/**
 * A Zod issue as text, or nothing for a step's `runScope`: to Zod it is only an
 * unknown key, and `findConfigIssues` says what replaces it. Other unknown keys
 * of the same step stay.
 */
function describeZodIssue(issue: z.ZodIssue): string[] {
  if (issue.code !== z.ZodIssueCode.unrecognized_keys || issue.path.at(-2) !== 'steps') {
    return [formatIssue(issue.path, issue.message)];
  }
  const keys = issue.keys.filter((key) => key !== 'runScope');
  if (keys.length === 0) return [];
  const { message } = z.defaultErrorMap({ ...issue, keys }, { data: undefined, defaultError: issue.message });
  return [formatIssue(issue.path, message)];
}

/**
 * Safe validation function for VibeValidateConfig
 *
 * Reports every error at once: Zod's issues merged with the startup errors
 * found on the raw object (so a structural failure does not hide them), each
 * distinct message once.
 *
 * @param config - Configuration data to validate
 * @returns Validation result with success/error information
 */
export function safeValidateConfig(config: unknown):
  | { success: true; data: z.infer<typeof VibeValidateConfigSchema> }
  | { success: false; errors: string[] } {
  const result = VibeValidateConfigSchema.safeParse(config);
  if (result.success) {
    return { success: true, data: result.data };
  }
  const errors = [
    ...result.error.errors.flatMap((issue) => describeZodIssue(issue)),
    ...findConfigIssues(config).map((issue) => formatIssue(issue.path, issue.message)),
  ];
  return { success: false, errors: [...new Set(errors)] };
}

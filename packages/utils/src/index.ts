/**
 * @vibe-validate/utils
 *
 * Common utilities for vibe-validate packages.
 * This is the foundational package with NO dependencies on other vibe-validate packages.
 *
 * @package @vibe-validate/utils
 */

// Safe command execution (security-critical)
export {
  safeExecSync,
  safeExecFromString,
  safeExecResult,
  isToolAvailable,
  getToolVersion,
  hasShellSyntax,
  CommandExecutionError,
  type SafeExecOptions,
  type SafeExecResult
} from './safe-exec.js';

// Names in printed commands
export { quoteName } from './shell-quote.js';

// Cross-platform path helpers (Windows 8.3 short name handling)
export {
  isWithin,
  normalizedTmpdir,
  mkdirSyncReal,
  normalizePath,
  toForwardSlash
} from './path-helpers.js';

// Per-user private temp folder (security-critical)
export {
  PrivateDirectoryError,
  ensurePrivateTempDir,
  privateTempRootPath
} from './private-temp.js';

// Process checking (cross-platform)
export {
  isProcessRunning
} from './process-check.js';

// Package management (npm/pnpm commands)
export {
  getPackageVersion,
  getLatestVersion,
  packageExists,
  publishPackage,
  addDistTag,
  unpublishPackage,
  deprecatePackage,
  installPackage,
  executePnpmCommand,
  type PackageManagerOptions
} from './package-manager.js';

// Dependency lock file verification
export {
  detectPackageManager,
  buildInstallCommand,
  nothingToCheck,
  runDependencyCheck,
  type PackageManager,
  type DependencyCheckResult,
  type SkipReason
} from './dependency-lock-check.js';

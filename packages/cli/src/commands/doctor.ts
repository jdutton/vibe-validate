#!/usr/bin/env node
/**
 * Doctor Command
 *
 * Diagnoses common issues with vibe-validate setup:
 * - Environment checks (Node.js version, package manager, git)
 * - Configuration validation
 * - Git integration health
 * - CI/CD workflow sync
 *
 * @packageDocumentation
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { getMainBranch, getRemoteOrigin, type VibeValidateConfig } from '@vibe-validate/config';
import { readParentContext, PARENT_CONTEXT_ENV } from '@vibe-validate/core';
import {
  executeGitCommand,
  isGitRepository,
  verifyRef
} from '@vibe-validate/git';
import { getLatestVersion, getToolVersion, nothingToCheck, quoteName } from '@vibe-validate/utils';
import { type Command } from 'commander';
import * as semver from 'semver';

import { getCommandName } from '../utils/command-name.js';
import { formatDoctorConfigError } from '../utils/config-error-reporter.js';
import { findConfigPath, loadConfigWithErrors } from '../utils/config-loader.js';
import { CHECK_CI_SUITE, checkCiSuite, checkLedger, checkOldHistory, checkSubmodules, skipped } from '../utils/doctor-repository-checks.js';
import { findGitRoot } from '../utils/git-detection.js';
import { messageOf } from '../utils/ledger-answer.js';
import {
  detectPackageManager,
  getGlobalInstallCommand,
  getAllUpgradeCommands,
  getDevInstallCommand,
} from '../utils/package-manager-commands.js';
import { detectSecretScanningTools, selectToolsToRun } from '../utils/secret-scanning.js';
import { formatTemplateList } from '../utils/template-discovery.js';
import { SKIP_REASONS } from '../utils/validate-workflow.js';
import { outputYamlDocument } from '../utils/yaml-output.js';

import { checkSync, ciConfigToWorkflowOptions } from './generate-workflow.js';

type LoadedConfig = Awaited<ReturnType<typeof loadConfigWithErrors>>;

/** @deprecated State file deprecated in v0.12.0 - validations are recorded in git */
const DEPRECATED_STATE_FILE = '.vibe-validate-state.yaml';

// Check name constants (extracted to avoid duplication warnings)
const CHECK_CLI_BUILD_STATUS = 'CLI build status';
const CHECK_NODE_VERSION = 'Node.js version';
const CHECK_PACKAGE_MANAGER = 'Package manager';
const CHECK_GIT_REPOSITORY = 'Git repository';
const CHECK_GIT_MAIN_BRANCH = 'Git main branch';
const CHECK_GIT_REMOTE_ORIGIN = 'Git remote origin';
const CHECK_GIT_REMOTE_MAIN_BRANCH = 'Git remote main branch';
const CHECK_CONFIG_VALID = 'Configuration valid';
const CHECK_GITIGNORE_STATE_FILE = 'Gitignore state file';
const CHECK_PRE_COMMIT_HOOK = 'Pre-commit hook';
const CHECK_GITHUB_ACTIONS_WORKFLOW = 'GitHub Actions workflow';
const CHECK_PRE_COMMIT_SECRET_SCANNING = 'Pre-commit secret scanning';
const CHECK_VIBE_VALIDATE_VERSION = 'vibe-validate version';
const CHECK_DEPENDENCY_LOCK_CHECK = 'Dependency lock check configuration';
const CHECK_NESTED_INVOCATION = 'Nested invocation';

// Common message constants
const NOT_IN_GIT = 'not in git repository';
const STATE_FILE_UNUSED = 'validations are recorded in git; a state file is no longer used';
const SUGGESTION_INSTALL_NODE_JS = 'Install Node.js: https://nodejs.org/';

/**
 * Result of a single doctor check
 */
export interface DoctorCheckResult {
  /** Name of the check */
  name: string;
  /** Whether the check passed; false when it was skipped */
  passed: boolean;
  /** The check did not run, which is no failure */
  skipped?: true;
  /** Message describing the result */
  message: string;
  /** Optional suggestion for fixing the issue */
  suggestion?: string;
}

/**
 * Project context information
 */
export interface ProjectContext {
  /** Current working directory */
  currentDir: string;
  /** Detected git repository root (null if not in git repo) */
  gitRoot: string | null;
  /** Detected config file path (null if not found) */
  configPath: string | null;
}

/**
 * Overall doctor diagnostic result
 */
export interface DoctorResult {
  /** Whether no check failed */
  allPassed: boolean;
  /** Individual check results */
  checks: DoctorCheckResult[];
  /** Suggestions for fixing failures */
  suggestions: string[];
  /** Whether verbose mode was enabled */
  verboseMode?: boolean;
  /** Total number of checks run */
  totalChecks: number;
  /** Number of checks that passed */
  passedChecks: number;
  /** Number of checks that did not run */
  skippedChecks: number;
  /** Project context information */
  projectContext: ProjectContext;
}

/**
 * Version checker interface for dependency injection (enables fast tests)
 */
export interface VersionChecker {
  /** Fetch latest version from npm registry */
  fetchLatestVersion(): Promise<string>;
}

/**
 * Options for running doctor checks
 */
export interface DoctorOptions {
  /** Show all checks including passing ones */
  verbose?: boolean;
  /** Version checker (for testing - defaults to npm registry) */
  versionChecker?: VersionChecker;
}

/**
 * Check if CLI build is in sync with source code (development mode only)
 *
 * Detects when running from vibe-validate source tree and the built CLI
 * version doesn't match the source package.json version. This is the most
 * confusing scenario for developers - everything seems to work but uses
 * an old schema.
 */
function checkCliBuildSync(): DoctorCheckResult {
  try {
    // Check if we're in the vibe-validate source tree
    const gitRoot = findGitRoot();
    if (!gitRoot) {
      return skipped(CHECK_CLI_BUILD_STATUS, NOT_IN_GIT);
    }

    const sourcePackageJsonPath = join(gitRoot, 'packages/cli/package.json');

    // Not in vibe-validate source tree - verify both existence and package name
    // Other monorepos (e.g., vibe-agent-toolkit) may also have packages/cli/
    if (!existsSync(sourcePackageJsonPath)) {
      return skipped(CHECK_CLI_BUILD_STATUS, 'not in vibe-validate source tree');
    }

    const sourcePackageJson = JSON.parse(readFileSync(sourcePackageJsonPath, 'utf8'));
    if (sourcePackageJson.name !== '@vibe-validate/cli') {
      return skipped(CHECK_CLI_BUILD_STATUS, 'not in vibe-validate source tree');
    }

    // Get running version
    const runningPackageJsonPath = new URL('../../package.json', import.meta.url);
    const runningPackageJson = JSON.parse(readFileSync(runningPackageJsonPath, 'utf8'));
    const runningVersion = runningPackageJson.version;

    // Get source version (sourcePackageJson already read above for name check)
    const sourceVersion = sourcePackageJson.version;

    // Compare versions - this is the confusing scenario that needs detection
    if (runningVersion !== sourceVersion) {
      return {
        name: CHECK_CLI_BUILD_STATUS,
        passed: false,
        message: `Build is stale: running v${String(runningVersion)}, source v${String(sourceVersion)}`,
        suggestion: 'Rebuild packages: pnpm -r build',
      };
    }

    return {
      name: CHECK_CLI_BUILD_STATUS,
      passed: true,
      message: `Build is up to date (v${String(runningVersion)})`,
    };
  // eslint-disable-next-line sonarjs/no-ignored-exceptions -- Non-critical dev-only check, errors safely ignored
  } catch (_error) {
    // Any errors are non-critical - this is a development-only check
    return skipped(CHECK_CLI_BUILD_STATUS, 'could not determine build status');
  }
}

/**
 * Check Node.js version meets requirements
 */
function checkNodeVersion(): DoctorCheckResult {
  try {
    const version = getToolVersion('node');

    // Validate that we got a valid version number
    if (!version) {
      return {
        name: CHECK_NODE_VERSION,
        passed: false,
        message: 'Failed to detect Node.js version',
        suggestion: SUGGESTION_INSTALL_NODE_JS,
      };
    }

    const majorVersion = Number.parseInt(version.replace('v', '').split('.')[0]);

    if (Number.isNaN(majorVersion) || majorVersion === 0) {
      return {
        name: CHECK_NODE_VERSION,
        passed: false,
        message: `Failed to parse Node.js version from output: "${version}"`,
        suggestion: SUGGESTION_INSTALL_NODE_JS,
      };
    }

    return majorVersion >= 20 ? {
        name: CHECK_NODE_VERSION,
        passed: true,
        message: `${version} (meets requirement: >=20.0.0)`,
      } : {
        name: CHECK_NODE_VERSION,
        passed: false,
        message: `${version} is too old. Node.js 20+ required.`,
        suggestion: 'Upgrade Node.js: https://nodejs.org/ or use nvm',
      };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_NODE_VERSION,
      passed: false,
      message: `Failed to detect Node.js version: ${errorMessage}`,
      suggestion: 'Install Node.js: https://nodejs.org/',
    };
  }
}

/**
 * Check if git is installed
 */
function checkGitInstalled(): DoctorCheckResult {
  try {
    const result = executeGitCommand(['--version']);
    const version = result.success ? result.stdout.trim() : '';
    return {
      name: 'Git installed',
      passed: result.success,
      message: version,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: 'Git installed',
      passed: false,
      message: `Git is not installed: ${errorMessage}`,
      suggestion: 'Install Git: https://git-scm.com/',
    };
  }
}

/**
 * Check if current directory is a git repository
 */
function checkGitRepository(): DoctorCheckResult {
  try {
    const isGitRepo = isGitRepository();
    if (isGitRepo) {
      return {
        name: CHECK_GIT_REPOSITORY,
        passed: true,
        message: 'Current directory is a git repository',
      };
    } else {
      return {
        name: CHECK_GIT_REPOSITORY,
        passed: false,
        message: 'Current directory is not a git repository',
        suggestion: 'Run: git init',
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_GIT_REPOSITORY,
      passed: false,
      message: `Error checking git repository: ${errorMessage}`,
      suggestion: 'Run: git init',
    };
  }
}

/**
 * Check if configuration file exists
 *
 * Uses findConfigPath() to walk up directory tree, consistent with validate command.
 * This allows doctor to work from any subdirectory, not just project root.
 */
function checkConfigFile(): DoctorCheckResult {
  const configPath = findConfigPath();

  if (configPath) {
    return {
      name: 'Configuration file',
      passed: true,
      message: `Found: ${configPath}`,
    };
  } else {
    const cmd = getCommandName();
    return {
      name: 'Configuration file',
      passed: false,
      message: 'Configuration file not found',
      suggestion: `Run: ${cmd} init`,
    };
  }
}


/**
 * Check if configuration is valid
 */
function checkConfigValid({ config, errors, filePath }: LoadedConfig): DoctorCheckResult {
  if (config) {
    return {
      name: CHECK_CONFIG_VALID,
      passed: true,
      message: `Loaded successfully (${config.validation.phases.length} phases)`,
    };
  }
  if (filePath) {
    return {
      name: CHECK_CONFIG_VALID,
      passed: false,
      ...formatDoctorConfigError({ fileName: basename(filePath), errors: errors ?? [] }),
    };
  }
  return {
    name: CHECK_CONFIG_VALID,
    passed: false,
    message: 'No configuration file found',
    suggestion: [
      'Copy a config template from GitHub:',
      'https://github.com/jdutton/vibe-validate/tree/main/packages/cli/config-templates',
      '',
      'Available templates:',
      ...formatTemplateList(),
      '',
      'Quick start:',
      'curl -o vibe-validate.config.yaml \\',
      '  https://raw.githubusercontent.com/jdutton/vibe-validate/main/packages/cli/config-templates/typescript-nodejs.yaml',
      '',
      'JSON Schema for IDE validation:',
      'https://raw.githubusercontent.com/jdutton/vibe-validate/main/packages/config/config.schema.json',
    ].join('\n   '),
  };
}

/**
 * Check if package manager is available
 */
function checkPackageManager(config: VibeValidateConfig): DoctorCheckResult {
  // Detect package manager from config commands
  const firstCommand = config.validation.phases[0]?.steps[0]?.command ?? '';
  const pm = firstCommand.startsWith('pnpm ') ? 'pnpm' : 'npm';

  const version = getToolVersion(pm);

  if (version) {
    return {
      name: CHECK_PACKAGE_MANAGER,
      passed: true,
      message: `${pm} ${version} is available`,
    };
  }

  // Generate install suggestion based on current project's package manager
  const currentPm = detectPackageManager(process.cwd());
  const installCmd = getGlobalInstallCommand(currentPm, pm);

  return {
    name: CHECK_PACKAGE_MANAGER,
    passed: false,
    message: `${pm} not found (required by config commands)`,
    suggestion: pm === 'npm'
      ? 'npm should be installed with Node.js'
      : `Install ${pm}: ${installCmd}`,
  };
}

/**
 * Check if GitHub Actions workflow is in sync
 *
 * Uses findGitRoot() to locate repository root, allowing doctor to work
 * correctly from any subdirectory within the project.
 */
function checkWorkflowSync(config: VibeValidateConfig): DoctorCheckResult {
  // Find git root to locate .github directory
  const gitRoot = findGitRoot();
  if (!gitRoot) {
    return skipped(CHECK_GITHUB_ACTIONS_WORKFLOW, NOT_IN_GIT);
  }

  const workflowPath = join(gitRoot, '.github/workflows/validate.yml');

  if (!existsSync(workflowPath)) {
    return {
      name: CHECK_GITHUB_ACTIONS_WORKFLOW,
      passed: true,
      message: 'No workflow file (optional)',
    };
  }

  try {
    // Check if workflow check is disabled in config
    if (config.ci?.disableWorkflowCheck === true) {
      return {
        name: CHECK_GITHUB_ACTIONS_WORKFLOW,
        passed: true,
        message: 'Workflow sync check disabled (ci.disableWorkflowCheck: true)',
      };
    }

    // Use CI config from vibe-validate config
    const generateOptions = {
      ...ciConfigToWorkflowOptions(config),
      projectRoot: gitRoot,  // Ensure detection happens at git root, not cwd
    };

    const { inSync, diff } = checkSync(config, generateOptions, workflowPath);

    return inSync ? {
        name: CHECK_GITHUB_ACTIONS_WORKFLOW,
        passed: true,
        message: 'Workflow is in sync with config',
      } : {
        name: CHECK_GITHUB_ACTIONS_WORKFLOW,
        passed: false,
        message: `Workflow is out of sync: ${diff ?? 'differs from config'}`,
        suggestion: [
          'Manual: npx vibe-validate generate-workflow',
          '💡 Or run: vibe-validate init --setup-workflow',
          '',
          'If regenerated workflow won\'t work for your project:',
          '   See: https://github.com/jdutton/vibe-validate/blob/main/docs/heterogeneous-projects.md#issue-github-actions-workflow-out-of-sync',
          '   Set ci.disableWorkflowCheck: true in config'
        ].join('\n   '),
      };
  } catch (error) {
    return {
      name: CHECK_GITHUB_ACTIONS_WORKFLOW,
      passed: false,
      message: `Failed to check workflow sync: ${error instanceof Error ? error.message : String(error)}`,
      suggestion: 'Verify workflow file syntax',
    };
  }
}

/**
 * Check if pre-commit hook is installed
 *
 * Uses findGitRoot() to locate repository root, allowing doctor to work
 * correctly from any subdirectory within the project.
 */
function checkPreCommitHook(config: VibeValidateConfig | null): DoctorCheckResult {
  const preCommitEnabled = config?.hooks?.preCommit?.enabled ?? true; // Default true
  const expectedCommand = config?.hooks?.preCommit?.command ?? 'npx vibe-validate pre-commit';

  // If user explicitly disabled, acknowledge their choice
  if (!preCommitEnabled) {
    return {
      name: CHECK_PRE_COMMIT_HOOK,
      passed: true,
      message: 'Pre-commit hook disabled in config (user preference)',
    };
  }

  // Find git root to locate .husky directory
  const gitRoot = findGitRoot();
  if (!gitRoot) {
    return skipped(CHECK_PRE_COMMIT_HOOK, NOT_IN_GIT);
  }

  const huskyPath = join(gitRoot, '.husky/pre-commit');

  // ⚠️ ENABLED but not installed
  if (!existsSync(huskyPath)) {
    const cmd = getCommandName();
    return {
      name: CHECK_PRE_COMMIT_HOOK,
      passed: false,
      message: 'Pre-commit hook not installed',
      suggestion: `Manual: npx husky init && echo "${expectedCommand}" > .husky/pre-commit\n   💡 Or run: ${cmd} init --setup-hooks\n   💡 Or disable: set hooks.preCommit.enabled=false in config`,
    };
  }

  try {
    const hookContent = readFileSync(huskyPath, 'utf8');

    // Check if hook runs vibe-validate (directly or via npm script)
    const hasVibeValidate = hookContent.includes('vibe-validate pre-commit') ||
                            hookContent.includes('npm run pre-commit') ||
                            hookContent.includes('pnpm pre-commit') ||
                            hookContent.includes('npx vibe-validate validate');

    if (hasVibeValidate) {
      return {
        name: CHECK_PRE_COMMIT_HOOK,
        passed: true,
        message: 'Pre-commit hook installed and runs vibe-validate',
      };
    } else {
      // ⚠️ ENABLED but custom hook (needs verification)
      const cmd = getCommandName();
      const hookPreview = hookContent.split('\n').slice(0, 3).join('; ').trim();
      return {
        name: CHECK_PRE_COMMIT_HOOK,
        passed: false,
        message: `Custom pre-commit hook detected: "${hookPreview}..."`,
        suggestion: `Manual: Verify that .husky/pre-commit runs "${expectedCommand}"\n   💡 Or run: ${cmd} init --setup-hooks\n   💡 Or disable: set hooks.preCommit.enabled=false in config`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_PRE_COMMIT_HOOK,
      passed: false,
      message: `Pre-commit hook exists but unreadable: ${errorMessage}`,
      suggestion: 'Fix file permissions or set hooks.preCommit.enabled=false',
    };
  }
}

/**
 * Get context label for version display
 */
function getContextLabel(context: string): string {
  if (context === 'dev') return ' (dev)';
  if (context === 'local') return ' (local)';
  if (context === 'global') return ' (global)';
  return '';
}

/**
 * Get upgrade command based on context
 */
function getUpgradeCommand(context: string): string {
  const scope = context === 'local' ? 'local' : 'global';
  return getAllUpgradeCommands('vibe-validate', scope);
}

/**
 * Default version checker - uses npm registry
 */
const defaultVersionChecker: VersionChecker = {
  async fetchLatestVersion(): Promise<string> {
    return getLatestVersion('vibe-validate');
  },
};

/**
 * Check if vibe-validate version is up to date
 */
async function checkVersion(versionChecker: VersionChecker = defaultVersionChecker): Promise<DoctorCheckResult> {
  try {
    // Get current version from package.json
    const packageJsonPath = new URL('../../package.json', import.meta.url);
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const currentVersion = packageJson.version;

    // Determine context (set by wrapper)
    const context = process.env.VV_CONTEXT ?? 'unknown';

    // Fetch latest version from npm registry
    try {
      const latestVersion = await versionChecker.fetchLatestVersion();

      // Compare versions using semver library (handles prereleases correctly)
      // semver.lt() returns true if currentVersion < latestVersion
      const isOutdated = semver.lt(currentVersion, latestVersion);

      // Build context-aware message
      const contextLabel = getContextLabel(context);

      if (currentVersion === latestVersion) {
        return {
          name: CHECK_VIBE_VALIDATE_VERSION,
          passed: true,
          message: `Current: ${String(currentVersion)}${contextLabel} — up to date with npm`,
        };
      } else if (isOutdated) {
        // Only show suggestion if current version is behind npm
        const cmd = getCommandName();
        return {
          name: CHECK_VIBE_VALIDATE_VERSION,
          passed: true, // Warning only, not a failure
          message: `Current: ${String(currentVersion)}${contextLabel}, Latest: ${String(latestVersion)} available`,
          suggestion: `Upgrade: ${getUpgradeCommand(context)}\n   💡 After upgrade: Run '${cmd} doctor' to verify setup`,
        };
      } else {
        // Current version is ahead of npm (pre-release or unpublished)
        return {
          name: CHECK_VIBE_VALIDATE_VERSION,
          passed: true,
          message: `Current: ${String(currentVersion)}${contextLabel} (ahead of npm: ${String(latestVersion)})`,
        };
      }
    } catch (npmError) {
      // npm registry unavailable - not a critical error
      const errorMessage = npmError instanceof Error ? npmError.message : String(npmError);
      return {
        name: CHECK_VIBE_VALIDATE_VERSION,
        passed: true,
        message: `Current version: ${String(currentVersion)} (unable to check for updates: ${errorMessage})`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_VIBE_VALIDATE_VERSION,
      passed: true,
      message: `Unable to determine version: ${errorMessage}`,
    };
  }
}

/**
 * Check if deprecated state file is in .gitignore
 *
 * Uses findGitRoot() to locate repository root, allowing doctor to work
 * correctly from any subdirectory within the project.
 */
function checkGitignoreStateFile(): DoctorCheckResult {
  // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
  const stateFileName = DEPRECATED_STATE_FILE;

  // Find git root to locate .gitignore
  const gitRoot = findGitRoot();
  if (!gitRoot) {
    return skipped(CHECK_GITIGNORE_STATE_FILE, NOT_IN_GIT);
  }

  const gitignorePath = join(gitRoot, '.gitignore');

  // Check if .gitignore exists
  if (!existsSync(gitignorePath)) {
    return {
      name: CHECK_GITIGNORE_STATE_FILE,
      passed: true,
      message: `.gitignore file not found (${STATE_FILE_UNUSED})`,
    };
  }

  try {
    const gitignoreContent = readFileSync(gitignorePath, 'utf8');

    // Check if deprecated state file is in .gitignore
    if (gitignoreContent.includes(stateFileName)) {
      return {
        name: 'Gitignore state file (deprecated)',
        passed: false,
        // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
        message: `${DEPRECATED_STATE_FILE} in .gitignore (deprecated - can be removed)`,
        // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
        suggestion: `Remove from .gitignore: sed -i.bak '/${DEPRECATED_STATE_FILE}/d' .gitignore && rm .gitignore.bak\n   ℹ️  ${STATE_FILE_UNUSED}`,
      };
    } else {
      return {
        name: CHECK_GITIGNORE_STATE_FILE,
        passed: true,
        message: 'No deprecated state file entries in .gitignore',
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_GITIGNORE_STATE_FILE,
      passed: false,
      message: `.gitignore exists but is unreadable: ${errorMessage}`,
      suggestion: 'Fix file permissions: chmod 644 .gitignore',
    };
  }
}

/**
 * Check if deprecated validation state file exists
 */
function checkValidationState(): DoctorCheckResult {
  // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
  const statePath = DEPRECATED_STATE_FILE;

  // Check if deprecated state file exists
  if (existsSync(statePath)) {
    return {
      name: 'Validation state (deprecated)',
      passed: false,
      // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
      message: `${DEPRECATED_STATE_FILE} found (deprecated file - safe to remove)`,
      // eslint-disable-next-line sonarjs/deprecation -- Intentionally checking deprecated file location for migration guidance
      suggestion: `Remove deprecated state file: rm ${DEPRECATED_STATE_FILE}\n   ℹ️  ${STATE_FILE_UNUSED}`,
    };
  } else {
    return {
      name: 'Validation state',
      passed: true,
      message: 'No deprecated state file found',
    };
  }
}

/**
 * Check if configured main branch exists locally
 */
function checkMainBranch(config: VibeValidateConfig): DoctorCheckResult {
  const mainBranch = getMainBranch(config.git);
  const remoteOrigin = getRemoteOrigin(config.git);

  // Check for local branch first
  const localResult = verifyRef(mainBranch);
  if (localResult) {
    return {
      name: CHECK_GIT_MAIN_BRANCH,
      passed: true,
      message: `Branch '${mainBranch}' exists locally`,
    };
  }

  // Local branch doesn't exist, check for remote branch
  const remoteResult = verifyRef(`${remoteOrigin}/${mainBranch}`);
  if (remoteResult) {
    return {
      name: CHECK_GIT_MAIN_BRANCH,
      passed: true,
      message: `Branch '${mainBranch}' exists on remote '${remoteOrigin}' (fetch-depth: 0 required in CI)`,
    };
  }

  return {
    name: CHECK_GIT_MAIN_BRANCH,
    passed: false,
    message: `Configured main branch '${mainBranch}' does not exist locally or on remote '${remoteOrigin}'`,
    suggestion: `Create branch: git checkout -b ${quoteName(mainBranch)} OR update config to use existing branch (e.g., 'master', 'develop')`,
  };
}

/**
 * Check if configured remote origin exists
 */
function checkRemoteOrigin(config: VibeValidateConfig): DoctorCheckResult {
  const remoteOrigin = getRemoteOrigin(config.git);

  try {
    const result = executeGitCommand(['remote']);
    const remotes = result.success
      ? result.stdout.trim().split('\n').filter(Boolean)
      : [];

    if (remotes.includes(remoteOrigin)) {
      return {
        name: CHECK_GIT_REMOTE_ORIGIN,
        passed: true,
        message: `Remote '${remoteOrigin}' exists`,
      };
    } else {
      const availableRemotes = remotes.join(', ') || '(none)';
      return {
        name: CHECK_GIT_REMOTE_ORIGIN,
        passed: false,
        message: `Configured remote '${remoteOrigin}' does not exist. Available: ${availableRemotes}`,
        suggestion: `Add remote: git remote add ${remoteOrigin} <url> OR update config to use existing remote (e.g., 'origin')`,
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_GIT_REMOTE_ORIGIN,
      passed: false,
      message: `Failed to list git remotes: ${errorMessage}`,
      suggestion: 'Verify git repository is initialized',
    };
  }
}

/**
 * Check if configured main branch exists on remote
 */
function checkRemoteMainBranch(config: VibeValidateConfig): DoctorCheckResult {
  const mainBranch = getMainBranch(config.git);
  const remoteOrigin = getRemoteOrigin(config.git);

  try {
    // First check if remote exists
    const remotesResult = executeGitCommand(['remote']);
    const remotes = remotesResult.success
      ? remotesResult.stdout.trim().split('\n').filter(Boolean)
      : [];

    if (!remotes.includes(remoteOrigin)) {
      return skipped(CHECK_GIT_REMOTE_MAIN_BRANCH, `remote '${remoteOrigin}' not configured`);
    }

    // Check if remote branch exists
    const lsRemoteResult = executeGitCommand(['ls-remote', '--heads', remoteOrigin, mainBranch]);
    if (!lsRemoteResult.success) {
      throw new Error(`Failed to check remote branch: ${lsRemoteResult.stderr}`);
    }
    return {
      name: CHECK_GIT_REMOTE_MAIN_BRANCH,
      passed: true,
      message: `Branch '${mainBranch}' exists on remote '${remoteOrigin}'`,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: CHECK_GIT_REMOTE_MAIN_BRANCH,
      passed: false,
      message: `Branch '${mainBranch}' does not exist on remote '${remoteOrigin}': ${errorMessage}`,
      suggestion: `Push branch: git push ${quoteName(remoteOrigin)} ${quoteName(mainBranch)} OR update config to match remote branch name`,
    };
  }
}


/**
 * Check if secret scanning is configured and tool is available
 */
function checkSecretScanning(config: VibeValidateConfig): DoctorCheckResult {
  const secretScanning = config.hooks?.preCommit?.secretScanning;

  if (!secretScanning) {
    return {
      name: CHECK_PRE_COMMIT_SECRET_SCANNING,
      passed: true,
      message: 'Secret scanning not configured',
      suggestion: 'Recommended: Enable secret scanning to prevent credential leaks\n   • Add to config: hooks.preCommit.secretScanning.enabled=true\n   • Install gitleaks: brew install gitleaks\n   • Or add .secretlintrc.json for npm-based scanning',
    };
  }

  if (secretScanning.enabled === false) {
    return {
      name: CHECK_PRE_COMMIT_SECRET_SCANNING,
      passed: true,
      message: 'Secret scanning disabled in config (user preference)',
    };
  }

  // Detect available tools and what would be run
  const toolsToRun = selectToolsToRun(secretScanning.scanCommand);
  const availableTools = detectSecretScanningTools();

  if (toolsToRun.length === 0) {
    const pm = detectPackageManager(process.cwd());
    const secretlintInstall = getDevInstallCommand(pm, '@secretlint/secretlint-rule-preset-recommend secretlint');

    return {
      name: CHECK_PRE_COMMIT_SECRET_SCANNING,
      passed: true,
      message: 'Secret scanning enabled but no tools available',
      suggestion: `Install a secret scanning tool:\n   • gitleaks: brew install gitleaks\n   • secretlint: ${secretlintInstall}\n   • Or add config files: .gitleaks.toml or .secretlintrc.json`,
    };
  }

  // Build status message
  const toolStatuses = availableTools.map(tool => {
    if (tool.tool === 'gitleaks') {
      if (tool.available && tool.hasConfig) {
        return 'gitleaks (configured, available)';
      } else if (tool.available) {
        return 'gitleaks (available, no config)';
      } else if (tool.hasConfig) {
        return 'gitleaks (configured, NOT available)';
      }
    } else if (tool.tool === 'secretlint') {
      if (tool.hasConfig) {
        return 'secretlint (configured)';
      } else {
        return 'secretlint (available, no config)';
      }
    }
    return null;
  }).filter(Boolean);

  const message = `Secret scanning enabled: ${toolStatuses.join(', ')}`;

  // Check if gitleaks is configured but not available
  const gitleaks = availableTools.find(t => t.tool === 'gitleaks');
  if (gitleaks?.hasConfig && !gitleaks.available) {
    return {
      name: CHECK_PRE_COMMIT_SECRET_SCANNING,
      passed: true,
      message,
      suggestion: 'Install gitleaks for better performance: brew install gitleaks',
    };
  }

  // Check if only secretlint is available (suggest gitleaks for performance)
  const hasGitleaksAvailable = availableTools.some(t => t.tool === 'gitleaks' && t.available);
  if (!hasGitleaksAvailable && toolsToRun.some(t => t.tool === 'secretlint')) {
    return {
      name: CHECK_PRE_COMMIT_SECRET_SCANNING,
      passed: true,
      message,
      suggestion: 'Consider installing gitleaks for faster scanning: brew install gitleaks',
    };
  }

  return {
    name: CHECK_PRE_COMMIT_SECRET_SCANNING,
    passed: true,
    message,
  };
}

/**
 * Check if dependency lock check is configured
 */
function checkDependencyLockCheck(config: VibeValidateConfig, gitRoot: string | null): DoctorCheckResult {
  const depCheckConfig = config.ci?.dependencyLockCheck;

  if (depCheckConfig?.runOn === undefined && depCheckConfig?.command !== undefined) {
    return {
      name: CHECK_DEPENDENCY_LOCK_CHECK,
      passed: true,
      message: `Dependency lock check configured (runOn: pre-commit, the default; command: ${depCheckConfig.command})`,
    };
  }

  if (depCheckConfig?.runOn === undefined) {
    const reason = gitRoot === null ? undefined : nothingToCheck(gitRoot);
    if (reason) return skipped(CHECK_DEPENDENCY_LOCK_CHECK, SKIP_REASONS[reason]);

    return {
      name: CHECK_DEPENDENCY_LOCK_CHECK,
      passed: false,
      message: 'Dependency lock check not configured',
      suggestion: [
        `Set ci.dependencyLockCheck.runOn to 'validate' or 'pre-commit' in vibe-validate.config.yaml`,
        '',
        'This check prevents cache poisoning from stale dependencies',
        'Recommended: runOn: pre-commit (checks before commit)',
        'Alternative: runOn: validate (checks before every validation)',
        'To disable: runOn: disabled',
      ].join('\n   '),
    };
  }

  return {
    name: CHECK_DEPENDENCY_LOCK_CHECK,
    passed: true,
    message: 'Dependency lock check configured (runOn: ' + depCheckConfig.runOn + ')',
  };
}

/**
 * Check if vibe-validate is running inside a parent vibe-validate invocation
 *
 * Reports the nested context when VV_PARENT_CONTEXT is set, and fails if the
 * env var is present but malformed.
 */
function checkParentContext(): DoctorCheckResult {
  try {
    const parentCtx = readParentContext();
    if (parentCtx) {
      return {
        name: CHECK_NESTED_INVOCATION,
        passed: true,
        message: `Running inside parent vibe-validate (runId=${parentCtx.runId}, depth=${String(parentCtx.depth)}, step="${parentCtx.stepName}")`,
      };
    }
    // VV_PARENT_CONTEXT is unset — not nested, nothing to report
    return {
      name: CHECK_NESTED_INVOCATION,
      passed: true,
      message: 'Not running inside a parent vibe-validate invocation',
    };
  } catch (error) {
    return {
      name: CHECK_NESTED_INVOCATION,
      passed: false,
      message: `Invalid ${PARENT_CONTEXT_ENV}: ${error instanceof Error ? error.message : String(error)}`,
      suggestion: `Unset the env var and retry: unset ${PARENT_CONTEXT_ENV}`,
    };
  }
}

/**
 * Run all doctor checks
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const { verbose = false, versionChecker } = options;
  const allChecks: DoctorCheckResult[] = [];

  // Detect project context
  const currentDir = process.cwd();
  const gitRoot = findGitRoot();
  const configPath = findConfigPath();

  const projectContext: ProjectContext = {
    currentDir,
    gitRoot,
    configPath,
  };

  const loaded = await loadConfigWithErrors();
  const { config } = loaded;
  /** Run a check that needs the config, or say why it did not run. */
  const withConfig = (name: string, check: (usable: VibeValidateConfig) => DoctorCheckResult): DoctorCheckResult => {
    if (!config) return skipped(name, loaded.filePath ? 'the config is invalid' : 'no config');
    try {
      return check(config);
    } catch (error) {
      return skipped(name, messageOf(error));
    }
  };

  // Start version check in parallel (slow - hits npm registry)
  // Run other checks while waiting for network response
  const versionCheckPromise = checkVersion(versionChecker);

  // Run all fast checks (no network calls)
  allChecks.push(
    checkCliBuildSync(),
    checkNodeVersion(),
    checkGitInstalled(),
    checkGitRepository(),
    checkConfigFile(),
    checkConfigValid(loaded),
    withConfig(CHECK_PACKAGE_MANAGER, checkPackageManager),
    withConfig(CHECK_GIT_MAIN_BRANCH, checkMainBranch),
    withConfig(CHECK_GIT_REMOTE_ORIGIN, checkRemoteOrigin),
    withConfig(CHECK_GIT_REMOTE_MAIN_BRANCH, checkRemoteMainBranch),
    withConfig(CHECK_GITHUB_ACTIONS_WORKFLOW, checkWorkflowSync),
    withConfig(CHECK_CI_SUITE, (usable) => checkCiSuite(usable, gitRoot)),
    // Without a config file the hook is still expected; an invalid one may have disabled it
    loaded.filePath ? withConfig(CHECK_PRE_COMMIT_HOOK, checkPreCommitHook) : checkPreCommitHook(null),
    withConfig(CHECK_PRE_COMMIT_SECRET_SCANNING, checkSecretScanning),
    withConfig(CHECK_DEPENDENCY_LOCK_CHECK, (usable) => checkDependencyLockCheck(usable, gitRoot)),
    checkParentContext(),
    checkGitignoreStateFile(),
    checkValidationState(),
    checkLedger(),
    checkOldHistory(),
    await checkSubmodules()
  );

  // Wait for version check to complete (network call finishes while other checks ran)
  allChecks.unshift(await versionCheckPromise); // Add to front to maintain display order

  // Collect suggestions from failed checks
  const suggestions: string[] = allChecks
    .filter(c => !c.passed && c.suggestion)
    .map(c => c.suggestion as string);

  const allPassed = allChecks.every(c => c.passed || c.skipped);
  const totalChecks = allChecks.length;
  const skippedChecks = allChecks.filter(c => c.skipped).length;
  const passedChecks = allChecks.filter(c => c.passed).length;

  // In non-verbose mode, show failing checks OR checks with recommendations
  // In verbose mode, always show all checks
  const checks = verbose ? allChecks : allChecks.filter(c => (!c.passed && !c.skipped) || c.suggestion);

  return {
    allPassed,
    checks,
    suggestions,
    verboseMode: verbose,
    totalChecks,
    passedChecks,
    skippedChecks,
    projectContext,
  };
}

function iconOf({ passed, skipped: wasSkipped }: DoctorCheckResult): string {
  if (wasSkipped) return '⏭️ ';
  return passed ? '✅' : '❌';
}

/**
 * Display doctor results in human-friendly format
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Complexity 23 acceptable for display formatting logic (formats multiple check results with context-aware messages, color coding, and actionable suggestions)
function displayDoctorResults(result: DoctorResult): void {
  console.log('🩺 vibe-validate Doctor\n');

  // Show project context if running from subdirectory or if locations differ
  const { currentDir, gitRoot, configPath } = result.projectContext;
  const isSubdirectory = gitRoot && gitRoot !== currentDir;
  const configDir = configPath ? configPath.substring(0, configPath.lastIndexOf('/')) : null;

  if (isSubdirectory || (configDir && configDir !== currentDir && configDir !== gitRoot)) {
    console.log('📍 Project Context');
    console.log(`   Current directory: ${currentDir}`);
    if (gitRoot) {
      console.log(`   Git repository:    ${gitRoot}${isSubdirectory ? ' (project root)' : ''}`);
    }
    if (configPath) {
      console.log(`   Configuration:     ${configPath}`);
    }
    console.log('');
  }

  const modeMessage = result.verboseMode
    ? 'Running diagnostic checks (verbose mode)...\n'
    : 'Running diagnostic checks...\n';
  console.log(modeMessage);

  // Print each check
  for (const check of result.checks) {
    console.log(`${iconOf(check)} ${check.name}`);
    console.log(`   ${check.message}`);
    if (check.suggestion) {
      console.log(`   💡 ${check.suggestion}`);
    }
    console.log('');
  }

  // Summary
  const { passedChecks, skippedChecks, totalChecks } = result;
  const skippedNote = skippedChecks > 0 ? `, ${skippedChecks} skipped` : '';
  console.log(`📊 Results: ${passedChecks}/${totalChecks} checks passed${skippedNote}\n`);

  if (result.allPassed) {
    console.log(`✨ ${skippedChecks > 0 ? 'No check failed.' : 'All checks passed!'} Your vibe-validate setup looks healthy.`);
    if (!result.verboseMode) {
      console.log('   (Use --verbose to see all checks)');
    }
  } else {
    console.log('⚠️  Some checks failed. See suggestions above to fix.');
    if (!result.verboseMode) {
      console.log('   (Use --verbose to see all checks including passing ones)');
    }
  }
}

/**
 * Main command handler for Commander.js
 */
export function doctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Diagnose vibe-validate setup and environment (run after upgrading)')
    .option('--yaml', 'Output YAML only (no human-friendly display)')
    .option('-v, --verbose', 'Show every check, not only failing ones and ones with a recommendation')
    .action(async (options: { yaml?: boolean; verbose?: boolean }) => {
      let result: DoctorResult;
      try {
        result = await runDoctor({ verbose: options.verbose === true });

        if (options.yaml) {
          await outputYamlDocument(result);
        } else {
          displayDoctorResults(result);
        }
      } catch (error) {
        console.error('❌ Doctor check failed:');
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
      if (!result.allPassed) process.exit(1);
    });
}

/**
 * Show verbose help with detailed documentation
 */
export function showDoctorVerboseHelp(): void {
  console.log(`# doctor Command Reference

> Diagnose vibe-validate setup and environment (run after upgrading)

## Overview

The \`doctor\` command performs comprehensive diagnostics of your vibe-validate setup and environment. It checks Node.js version, git repository health, configuration validity, package manager availability, and CI/CD integration status.

## How It Works

1. Checks Node.js version (20+)
2. Verifies git repository exists
3. Checks package manager availability
4. Validates configuration file
5. Checks pre-commit hook setup
6. Verifies GitHub Actions workflow sync, and looks for lines that run \`validate\` without \`--suite\`
7. Checks that the recorded validation history can be read and used

## Options

- \`--yaml\` - Output YAML only (no human-friendly display)
- \`-v, --verbose\` - Show every check, not only failing ones and ones with a recommendation

## Exit Codes

- \`0\` - No critical check failed; a skipped check is no failure
- \`1\` - One or more critical checks failed

## Examples

\`\`\`bash
# Run diagnostics
vibe-validate doctor

# YAML output only
vibe-validate doctor --yaml
\`\`\`

## Common Workflows

### After installing vibe-validate

\`\`\`bash
# Initialize configuration
vibe-validate init

# Verify setup
vibe-validate doctor
\`\`\`

### After upgrading vibe-validate

\`\`\`bash
# Upgrade package (choose your package manager)
npm install -D vibe-validate@latest
# or: pnpm update vibe-validate
# or: yarn upgrade vibe-validate
# or: bun update vibe-validate

# CRITICAL: Always run doctor after upgrade
vibe-validate doctor

# Fix any issues reported
\`\`\`

### Troubleshooting validation issues

\`\`\`bash
# Diagnose environment
vibe-validate doctor

# Fix reported issues

# Retry validation
vibe-validate validate
\`\`\`

## Checks Performed

### Critical Checks (must pass)

- **Node.js version**: >=20.0.0 required
- **Git installed**: git command available
- **Git repository**: Current directory is a git repo
- **Configuration file**: vibe-validate.config.yaml exists
- **Configuration valid**: No syntax or schema errors

### Advisory Checks (warnings only)

- **Package manager**: npm or pnpm available
- **Pre-commit hook**: Husky pre-commit hook configured
- **GitHub Actions workflow**: Workflow in sync with config
- **CI suite**: Each line of a workflow or of an action in \`.github/actions\` that runs \`validate\` without \`--suite\` when \`ci.suite\` is not \`default\`, also with \`ci.disableWorkflowCheck\`
- **Validation history from 0.20 or older**: History that this version does not use; it is deleted once nothing has written to it for 14 days
- **Submodule state**: Why it is unknown, with the path of each submodule entry that \`.gitmodules\` does not name; nothing is cached meanwhile. A working tree that git cannot hash fails this check

A validation history that git cannot read fails the check; an unusually large one is only mentioned.

## Error Recovery

**If Node.js version check fails:**
\`\`\`bash
# Upgrade Node.js to 20+
# Via nvm:
nvm install 20
nvm use 20

# Or download from: https://nodejs.org/
\`\`\`

**If configuration check fails:**
\`\`\`bash
# Reinitialize with template
vibe-validate init --force

# Or manually fix YAML syntax errors
\`\`\`

**If workflow is out of sync:**
\`\`\`bash
# Regenerate workflow
vibe-validate generate-workflow

# Or reinitialize
vibe-validate init --setup-workflow
\`\`\`
`);
}

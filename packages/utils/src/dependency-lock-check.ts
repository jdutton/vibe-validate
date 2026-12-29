/**
 * Dependency Lock File Check
 *
 * Verifies that lock files are in sync with package.json to prevent cache poisoning.
 * Supports npm, pnpm, yarn, and bun package managers with auto-detection.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeExecResult } from './safe-exec.js';

/**
 * Supported package managers
 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/**
 * Skip reasons for dependency check
 */
export type SkipReason = 'env-var' | 'no-package-json' | 'no-lock-file';

/**
 * Result of dependency lock file check
 */
export interface DependencyCheckResult {
  /** Whether the check passed (lock file in sync) */
  passed: boolean;
  /** Whether the check was skipped */
  skipped: boolean;
  /** Reason for skipping the check */
  skipReason?: SkipReason;
  /** Error message if check failed */
  error?: string;
  /** Package manager used for check */
  packageManager?: PackageManager;
  /** Command executed for verification */
  command?: string;
  /** Duration of check in milliseconds */
  duration: number;
}

const PACKAGE_JSON = 'package.json';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces'];

/**
 * Lock file names for each package manager
 * Bun supports both bun.lock (text, v1.2+) and bun.lockb (binary, legacy)
 */
const LOCK_FILES: Record<PackageManager, string[]> = {
  bun: ['bun.lock', 'bun.lockb'],
  yarn: ['yarn.lock'],
  pnpm: ['pnpm-lock.yaml'],
  npm: ['package-lock.json'],
};

/**
 * Priority order for lock file detection (most specific first)
 */
const DETECTION_PRIORITY: PackageManager[] = ['bun', 'yarn', 'pnpm', 'npm'];

/**
 * Detect package manager from git root directory
 *
 * Detection strategy:
 * 1. Check config override first (if provided)
 * 2. Read package.json for packageManager field
 * 3. Check for lock files in priority order (bun → yarn → pnpm → npm)
 *
 * @param gitRoot - Git repository root path
 * @param configPackageManager - Optional package manager from config
 * @returns Detected package manager or null if none found
 *
 * @example
 * const pm = detectPackageManager('/path/to/repo');
 * console.log(pm); // 'pnpm' or 'npm' or null
 *
 * @example
 * // With config override
 * const pm = detectPackageManager('/path/to/repo', 'yarn');
 * console.log(pm); // 'yarn'
 */
export function detectPackageManager(
  gitRoot: string,
  configPackageManager?: PackageManager
): PackageManager | null {
  // 1. Config override takes precedence
  if (configPackageManager) {
    return configPackageManager;
  }

  // 2. Check package.json packageManager field
  const packageJsonPath = join(gitRoot, PACKAGE_JSON);
  if (existsSync(packageJsonPath)) {
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
      if (packageJson.packageManager) {
        // Format: "pnpm@8.6.0" or "npm@9.0.0"
        const match = packageJson.packageManager.match(/^(npm|pnpm|yarn|bun)@/);
        if (match) {
          return match[1] as PackageManager;
        }
      }
    } catch {
      // Ignore parse errors, fall through to lock file detection
    }
  }

  // 3. Check for lock files in priority order
  for (const pm of DETECTION_PRIORITY) {
    if (LOCK_FILES[pm].some(f => existsSync(join(gitRoot, f)))) {
      return pm;
    }
  }

  return null;
}

/** Whether a lock file is needed: the package or a member of its workspace may have dependencies, or it cannot be read. */
function mayHaveDependencies(gitRoot: string): boolean {
  if (existsSync(join(gitRoot, 'pnpm-workspace.yaml'))) return true;
  try {
    const packageJson = JSON.parse(readFileSync(join(gitRoot, PACKAGE_JSON), 'utf8'));
    return DEPENDENCY_FIELDS.some((field) => Object.keys(packageJson[field] ?? {}).length > 0);
  } catch {
    return true;
  }
}

/**
 * Why there is nothing to check, if so
 *
 * @param gitRoot - Git repository root path
 * @param command - The configured command, which can check any kind of lock file
 */
export function nothingToCheck(gitRoot: string, command?: string): Exclude<SkipReason, 'env-var'> | undefined {
  if (command) return undefined;
  if (!existsSync(join(gitRoot, PACKAGE_JSON))) return 'no-package-json';
  const hasLockFile = Object.values(LOCK_FILES).flat().some((file) => existsSync(join(gitRoot, file)));
  return hasLockFile || mayHaveDependencies(gitRoot) ? undefined : 'no-lock-file';
}

/**
 * Build install command for package manager
 *
 * If custom command provided, parses into array format.
 * Otherwise, returns appropriate frozen lockfile command:
 * - npm: npm ci
 * - pnpm: pnpm install --frozen-lockfile
 * - yarn: yarn install --immutable
 * - bun: bun install --frozen-lockfile
 *
 * @param packageManager - Package manager to build command for
 * @param customCommand - Optional custom command string
 * @returns Command array [command, ...args]
 *
 * @example
 * const cmd = buildInstallCommand('npm');
 * console.log(cmd); // ['npm', 'ci']
 *
 * @example
 * const cmd = buildInstallCommand('npm', 'npm ci --legacy-peer-deps');
 * console.log(cmd); // ['npm', 'ci', '--legacy-peer-deps']
 */
export function buildInstallCommand(
  packageManager: PackageManager,
  customCommand?: string
): string[] {
  // Parse custom command if provided
  if (customCommand) {
    return customCommand.trim().split(/\s+/);
  }

  // Return frozen lockfile command for package manager
  switch (packageManager) {
    case 'npm':
      return ['npm', 'ci'];
    case 'pnpm':
      return ['pnpm', 'install', '--frozen-lockfile'];
    case 'yarn':
      return ['yarn', 'install', '--immutable'];
    case 'bun':
      return ['bun', 'install', '--frozen-lockfile'];
  }
}

/**
 * Run dependency lock file verification
 *
 * Checks that lock file is in sync with package.json by running
 * the package manager's install command with frozen lockfile flag.
 *
 * Skip conditions:
 * - VV_SKIP_DEPENDENCY_CHECK env var is set
 * - There is no package.json at the git root, and no command is configured
 * - There is no lock file, package.json names no dependencies, and no command is configured
 *
 * @param gitRoot - Git repository root path
 * @param config - Configuration object
 * @param config.packageManager - Optional package manager override
 * @param config.command - Optional custom verification command; it needs neither package.json nor a package manager
 * @param verbose - Enable verbose output
 * @param env - The package manager's environment; it may work on other repositories
 * @returns Dependency check result
 *
 * @example
 * const result = await runDependencyCheck('/path/to/repo', {}, false);
 * if (!result.passed) {
 *   console.error(result.error);
 * }
 *
 * @example
 * // With custom command
 * const result = await runDependencyCheck('/path/to/repo', {
 *   packageManager: 'npm',
 *   command: 'npm ci --legacy-peer-deps'
 * }, true);
 */
export async function runDependencyCheck(
  gitRoot: string,
  config: {
    packageManager?: PackageManager;
    command?: string;
  },
  verbose: boolean,
  env: NodeJS.ProcessEnv = process.env
): Promise<DependencyCheckResult> {
  const startTime = Date.now();

  const skipReason = process.env.VV_SKIP_DEPENDENCY_CHECK ? 'env-var' : nothingToCheck(gitRoot, config.command);
  if (skipReason) {
    return {
      passed: true,
      skipped: true,
      skipReason,
      duration: Date.now() - startTime,
    };
  }

  // Detect package manager
  const packageManager = detectPackageManager(gitRoot, config.packageManager) ?? undefined;
  if (!packageManager && !config.command) {
    return {
      passed: false,
      skipped: false,
      error: 'No package manager detected (no lock file found)',
      duration: Date.now() - startTime,
    };
  }

  // Verify lock file exists (check all variants, e.g. bun.lock and bun.lockb)
  if (packageManager && !config.command && !LOCK_FILES[packageManager].some(f => existsSync(join(gitRoot, f)))) {
    return {
      passed: false,
      skipped: false,
      error: `No lock file found for detected package manager (${packageManager})`,
      packageManager,
      duration: Date.now() - startTime,
    };
  }

  // Build and execute install command
  // Without a package manager there is a configured command, which replaces that of npm
  const commandArray = buildInstallCommand(packageManager ?? 'npm', config.command);
  const commandString = commandArray.join(' ');

  if (verbose) {
    console.log(`🔍 Verifying lock file with: ${commandString}`);
  }

  const result = safeExecResult(commandArray[0], commandArray.slice(1), {
    cwd: gitRoot,
    encoding: 'utf8',
    env,
  });

  const duration = Date.now() - startTime;

  if (result.status === 0) {
    if (verbose) {
      console.log('✅ Lock file verification passed');
    }
    return {
      passed: true,
      skipped: false,
      packageManager,
      command: commandString,
      duration,
    };
  }

  const cause = result.stderr.toString().trim() || (result.error?.message ?? `exit code ${result.status}`);
  return {
    passed: false,
    skipped: false,
    error: `Lock file verification failed: ${cause}`,
    packageManager,
    command: commandString,
    duration,
  };
}

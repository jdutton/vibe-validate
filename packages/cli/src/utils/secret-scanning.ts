/**
 * Secret Scanning Tool Detection and Execution
 *
 * Handles automatic detection and execution of secret scanning tools:
 * - gitleaks (native binary, fast)
 * - secretlint (npm-based, containerized-friendly)
 */

import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { isToolAvailable, safeExecFromString, toForwardSlash } from '@vibe-validate/utils';
import chalk from 'chalk';

/**
 * Secret scanning tool type
 */
export type SecretScanningTool = 'gitleaks' | 'secretlint';

/**
 * Tool detection result
 */
export interface ToolDetection {
  tool: SecretScanningTool;
  available: boolean;
  hasConfig: boolean;
  defaultCommand: string;
}

const GITLEAKS_CONFIG = '.gitleaks.toml';

/**
 * Check if gitleaks config files exist
 */
export function hasGitleaksConfig(cwd: string = process.cwd()): boolean {
  return (
    existsSync(resolve(cwd, GITLEAKS_CONFIG)) ||
    existsSync(resolve(cwd, '.gitleaksignore'))
  );
}

/**
 * Check if secretlint config exists
 */
export function hasSecretlintConfig(cwd: string = process.cwd()): boolean {
  return existsSync(resolve(cwd, '.secretlintrc.json'));
}

// Default secretlint command for scanning all files
const DEFAULT_SECRETLINT_COMMAND = 'npx secretlint .';

// Command line length limits (Windows is most restrictive at ~8191 chars)
// Use 4000 as safe threshold to leave margin for environment variables
const MAX_COMMAND_LENGTH = 4000;

// Maximum number of files to scan individually (performance threshold)
// Above this, scanning all files may be faster than individual file checks
const MAX_FILE_COUNT = 100;

/**
 * A path that reaches secretlint as itself: safeExecFromString splits the command
 * on whitespace, and secretlint reads its arguments as options and glob patterns.
 * Not parentheses: with one, its glob library compares names with the directory
 * listing, where accents and case can be spelled differently than in git.
 */
const LITERAL_ARGUMENT = /^(?!-)[\p{L}\p{M}\p{N}_./@+~#-]+$/u;

/**
 * Get optimal secretlint command that scans only staged files (pre-commit context).
 * Falls back to scanning all files if:
 * - No staged files
 * - Too many files (>100)
 * - Command would be too long (>4000 chars for Windows compatibility)
 * - A file name cannot be passed literally
 */
function getSecretlintCommandForStaged(stagedFiles: string[]): string {
  if (stagedFiles.length === 0 || stagedFiles.length > MAX_FILE_COUNT || !stagedFiles.every((file) => LITERAL_ARGUMENT.test(file))) {
    return DEFAULT_SECRETLINT_COMMAND;
  }
  const command = `npx secretlint ${stagedFiles.join(' ')}`;
  return command.length > MAX_COMMAND_LENGTH ? DEFAULT_SECRETLINT_COMMAND : command;
}

/**
 * gitleaks diffs the folder it is given and nothing above it, so from a subfolder
 * it is given the top level; it would then look there for its config.
 */
function getGitleaksCommand(cwd: string, above: string): string {
  const command = 'gitleaks protect --staged --verbose';
  if (above === '') return command;
  const config = existsSync(resolve(cwd, GITLEAKS_CONFIG)) ? ` --config ${GITLEAKS_CONFIG}` : '';
  return `${command} --source ${above}${config}`;
}

/** secretlint scans nothing outside its working directory, however it is asked. */
function isOutside(file: string): boolean {
  return toForwardSlash(file).startsWith('../') || isAbsolute(file);
}

function refuseFilesOutside(cwd: string, outside: string[], gitleaks: ToolDetection | undefined): never {
  const useGitleaks = [
    ...(gitleaks?.available ? [] : ['install gitleaks']),
    ...(hasSecretlintConfig(cwd) && !gitleaks?.hasConfig ? [`add a .gitleaksignore, which may be empty, to ${cwd}`] : []),
  ].join(' and ');
  throw new Error(
    `secretlint cannot scan staged files outside ${cwd}: ${outside.join(', ')}\n` +
    `   To have gitleaks scan them, ${useGitleaks}.\n` +
    '   Or move the vibe-validate config to the top of the repository, or set\n' +
    '   hooks.preCommit.secretScanning.scanCommand to a command that scans them.'
  );
}

/**
 * Detect available secret scanning tools and their configurations
 */
export function detectSecretScanningTools(cwd: string = process.cwd(), stagedFiles: string[] = [], above = ''): ToolDetection[] {
  const gitleaksAvailable = isToolAvailable('gitleaks');
  const gitleaksConfigured = hasGitleaksConfig(cwd);
  const secretlintConfigured = hasSecretlintConfig(cwd);

  // Get optimal secretlint command (staged files if available)
  const secretlintCommand = getSecretlintCommandForStaged(stagedFiles);

  return [
    {
      tool: 'gitleaks',
      available: gitleaksAvailable,
      hasConfig: gitleaksConfigured,
      defaultCommand: getGitleaksCommand(cwd, above),
    },
    {
      tool: 'secretlint',
      available: true, // Always available via npx
      hasConfig: secretlintConfigured,
      defaultCommand: secretlintCommand, // Now optimized for staged files!
    },
  ];
}

/**
 * Determine which tools to run based on configuration and availability
 *
 * @param stagedFiles - Relative to `cwd`, with forward slashes; without them secretlint scans all of `cwd`
 * @param above - The way up from `cwd` to the top level, such as `../..`; empty when there is none
 * @returns Nothing when no staged file has content to scan
 * @throws Error if a staged file is out of reach of the scanners that were detected
 */
export function selectToolsToRun(
  scanCommand: string | undefined,
  cwd: string = process.cwd(),
  stagedFiles?: string[],
  above = ''
): { tool: SecretScanningTool; command: string }[] {
  // If explicit scanCommand provided (not "autodetect"), use it
  if (scanCommand && scanCommand !== 'autodetect') {
    // Detect which tool the command is for
    const tool = scanCommand.includes('gitleaks') ? 'gitleaks' : 'secretlint';
    return [{ tool, command: scanCommand }];
  }

  // Autodetect mode
  const inside = stagedFiles?.filter((file) => !isOutside(file));
  const tools = detectSecretScanningTools(cwd, inside, above);
  const toRun: { tool: SecretScanningTool; command: string }[] = [];

  // Check gitleaks
  const gitleaks = tools.find(t => t.tool === 'gitleaks');
  if (gitleaks?.hasConfig) {
    // Config exists - add to run list (will warn during execution if unavailable)
    toRun.push({ tool: 'gitleaks', command: gitleaks.defaultCommand });
  }

  // Check secretlint
  const secretlint = tools.find(t => t.tool === 'secretlint');
  if (secretlint?.hasConfig) {
    toRun.push({ tool: 'secretlint', command: secretlint.defaultCommand });
  }

  // Fallback if no config files present
  if (toRun.length === 0) {
    if (gitleaks?.available) {
      toRun.push({ tool: 'gitleaks', command: gitleaks.defaultCommand });
    } else if (secretlint) {
      // Always fallback to secretlint via npx
      toRun.push({ tool: 'secretlint', command: secretlint.defaultCommand });
    }
  }

  const outside = stagedFiles?.filter((file) => isOutside(file)) ?? [];
  const selected = new Set(toRun.map(({ tool }) => tool));
  const coveredByGitleaks = gitleaks?.available && selected.has('gitleaks');
  if (outside.length > 0 && selected.has('secretlint') && !coveredByGitleaks) refuseFilesOutside(cwd, outside, gitleaks);
  return inside?.length === 0 ? toRun.filter(({ tool }) => tool !== 'secretlint') : toRun;
}

/**
 * Result of a secret scan
 */
export interface ScanResult {
  tool: SecretScanningTool;
  passed: boolean;
  duration: number;
  skipped?: boolean;
  skipReason?: string;
  output?: string;
  error?: string;
}

/**
 * Convert Buffer or string to string, avoiding [object Object] for Buffers
 */
function toSafeString(value: unknown): string {
  // Handle string
  if (typeof value === 'string') {
    return value;
  }

  // Handle Buffer
  if (Buffer.isBuffer(value)) {
    return value.toString('utf-8');
  }

  // Handle null/undefined
  if (value === null || value === undefined) {
    return '';
  }

  // Handle objects (including arrays, dates, etc.) - use JSON.stringify to avoid "[object Object]"
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      // JSON.stringify failed (circular reference, etc.) - return error indicator
      return '[Unable to stringify object]';
    }
  }

  // Handle primitives explicitly to satisfy SonarQube
  // These all have safe toString() implementations
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }

  // Handle symbol
  if (typeof value === 'symbol') {
    return value.toString();
  }

  // Handle function (edge case - shouldn't normally happen)
  if (typeof value === 'function') {
    return '[Function]';
  }

  // Fallback for any other type (shouldn't happen with current JS types)
  return '[Unknown type]';
}

/**
 * Run a secret scanning command
 *
 * @param env - Its environment: a scanner may ask git what is being committed
 */
export function runSecretScan(
  tool: SecretScanningTool,
  command: string,
  verbose: boolean = false,
  env: NodeJS.ProcessEnv = process.env
): ScanResult {
  const startTime = Date.now();

  // Special handling for gitleaks - skip if not installed (native binary, optional)
  // secretlint is ALWAYS available via npx - never skip, always fail loud if error
  if (tool === 'gitleaks' && !isToolAvailable('gitleaks')) {
    return {
      tool,
      passed: true, // Don't fail, just skip
      duration: Date.now() - startTime,
      skipped: true,
      skipReason: 'gitleaks command not available',
    };
  }

  try {
    // Parse and execute scanCommand string
    //
    // SECURITY: scanCommand comes from user config (vibe-validate.config.yaml)
    // Same trust model as npm scripts - users control their own config files.
    //
    // LIMITATIONS:
    // - Simple commands work: "gitleaks protect --staged"
    // - Glob patterns FAIL: "npx secretlint **/*" (prevented by safeExecFromString)
    // - Shell operators FAIL: "cmd1 && cmd2" (prevented by safeExecFromString)
    // - Complex quoting FAILS: nested quotes, escapes (prevented by safeExecFromString)
    //
    // WHY safeExecFromString:
    // - Handles simple quoted args: 'gitleaks protect --config ".gitleaks.toml"'
    // - Fails fast on complex shell syntax (prevents silent bugs)
    // - More robust than naive .split() which breaks with ANY quotes
    //
    // RECOMMENDATION for complex commands (globs, operators, etc):
    // Move to package.json script and reference it:
    //   Bad:  scanCommand: "npx secretlint **/*"  (glob patterns rejected)
    //   Bad:  scanCommand: "cmd1 && cmd2"         (shell operators rejected)
    //   Good: scanCommand: "npm run scan:secrets"
    //         package.json: { "scan:secrets": "npx secretlint '**/*'" }
    const result = safeExecFromString(command, {
      encoding: 'utf8',
      stdio: 'pipe',
      env,
    });

    const duration = Date.now() - startTime;

    return {
      tool,
      passed: true,
      duration,
      output: verbose ? toSafeString(result) : undefined,
    };
  } catch (error: unknown) {
    const duration = Date.now() - startTime;

    if (error && typeof error === 'object' && 'stderr' in error && 'stdout' in error) {
      // Safely convert stderr/stdout to strings (may be Buffer or string from child_process)
      // Handle potential undefined/null values before stringification to avoid [object Object]
      const stderr = toSafeString(error.stderr);
      const stdout = toSafeString(error.stdout);

      return {
        tool,
        passed: false,
        duration,
        output: stdout,
        error: stderr,
      };
    }

    return {
      tool,
      passed: false,
      duration,
      error: String(error),
    };
  }
}

/**
 * Format tool name for display
 */
export function formatToolName(tool: SecretScanningTool): string {
  return tool === 'gitleaks' ? 'gitleaks' : 'secretlint';
}

/**
 * Show performance warning if scan was slow
 */
export function showPerformanceWarning(
  tool: SecretScanningTool,
  duration: number,
  threshold: number,
  hasExplicitCommand: boolean = false
): void {
  if (duration <= threshold) {
    return;
  }

  const seconds = (duration / 1000).toFixed(1);

  console.warn(chalk.yellow(`\n⚠️  Secret scanning took ${seconds}s (${formatToolName(tool)})`));

  if (tool === 'secretlint') {
    console.warn(chalk.gray('   Consider installing gitleaks for faster scanning:'));
    console.warn(chalk.gray('   • macOS: brew install gitleaks'));
    console.warn(chalk.gray('   • Linux: See https://github.com/gitleaks/gitleaks#installation'));
    if (hasExplicitCommand) {
      console.warn(chalk.gray(''));
    } else {
      console.warn(chalk.gray('   • Or add explicit scanCommand in config\n'));
    }
  }
}

/**
 * Show error message when secrets are detected
 */
export function showSecretsDetectedError(results: ScanResult[]): void {
  console.error(chalk.red('\n❌ Secret scanning detected potential secrets in staged files\n'));

  for (const result of results) {
    if (!result.passed) {
      console.error(chalk.yellow(`Tool: ${formatToolName(result.tool)}`));

      if (result.output) {
        console.error(result.output);
      }
      if (result.error) {
        console.error(result.error);
      }
      console.error('');
    }
  }

  console.error(chalk.blue('💡 Fix options:'));
  console.error(chalk.gray('   1. Remove secrets from staged files'));
  console.error(chalk.gray('   2. Use .gitleaksignore to mark false positives (if using gitleaks)'));
  console.error(chalk.gray('   3. Use .secretlintignore to mark false positives (if using secretlint)'));
  console.error(chalk.gray('   4. Disable scanning: set hooks.preCommit.secretScanning.enabled=false'));
}

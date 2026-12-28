/**
 * Process management utilities for validation runner
 *
 * Provides reliable process group cleanup for spawned child processes.
 * Used by validation runner for signal handling and fail-fast behavior.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { join, normalize, resolve } from 'node:path';

import { getRepositoryRoot, stripGitEnv } from '@vibe-validate/git';
import { safeExecSync, toForwardSlash } from '@vibe-validate/utils';

import { ensureDir, createLogFileWrite, createCombinedJsonl } from './fs-utils.js';
import type { CapturedOutput, OutputLine } from './output-capture-schema.js';
import { readParentContext } from './parent-context.js';

/**
 * Get git repository root directory
 *
 * @returns Absolute path to git root, or null if not in a git repository
 */
export function getGitRoot(): string | null {
  try {
    return getRepositoryRoot();
  } catch {
    return null;
  }
}

/**
 * Resolve working directory relative to git root
 *
 * @param cwd - Working directory path (relative to git root)
 * @returns Absolute path to working directory
 * @throws Error if cwd escapes git root (security) or not in git repo
 */
export function resolveGitRelativePath(cwd: string): string {
  let gitRoot: string;
  try {
    gitRoot = getRepositoryRoot();
  } catch (error) {
    throw new Error(`Cannot resolve cwd "${cwd}" relative to the git root: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Normalize git root path (git returns forward slashes on Windows, Node uses backslashes)
  const normalizedGitRoot = normalize(gitRoot);
  const resolved = resolve(normalizedGitRoot, cwd);

  // Security: Prevent directory traversal outside git root
  // Normalize both paths for comparison (handles Windows slash differences)
  const normalizedResolved = normalize(resolved);
  if (!normalizedResolved.startsWith(normalizedGitRoot)) {
    throw new Error(`Invalid cwd: "${cwd}" - must be within git repository`);
  }

  // Convert to forward slashes (git convention) for consistency across platforms
  return toForwardSlash(resolved);
}

/** Commands started here that have not ended, so that a signal can stop them */
const running = new Set<ChildProcess>();

const POLL_MS = 20;
/** npm forwards a Ctrl-C the terminal has already sent, so one key press can arrive twice */
const SAME_KEY_PRESS_MS = 250;

/** One second; less for a vv inside a step, which must be done before the vv around it stops waiting */
function defaultGraceMs(): number {
  return 1000 / (1 + (readParentContext()?.depth ?? 0));
}

/** Poll a condition. @returns Whether it came true in time */
async function comesTrue(condition: () => boolean, withinMs: number): Promise<boolean> {
  const deadline = performance.now() + withinMs;
  while (!condition()) {
    if (performance.now() >= deadline) return false;
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
  }
  return true;
}

/** Signal a process group; signal 0 only asks. @returns Whether there was one to signal */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // macOS says EPERM, not ESRCH, until the last member it killed is really gone
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** End a process and its children on Windows, which offers no gentler way */
function killTree(pid: number): void {
  try {
    safeExecSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // Already gone
  }
}

/**
 * Stop a command started by `spawnCommand`, with its children
 *
 * On Unix its process group gets SIGTERM, and SIGKILL when any member outlives
 * the grace. On Windows `taskkill` ends the process tree at once.
 *
 * @param childProcess - The command to stop
 * @param processName - Named on stderr once it has stopped; left out, nothing is printed
 * @param options - `graceMs`: how long SIGTERM gets before SIGKILL (Unix only; default 1 s, less in a nested vv)
 * @returns Promise that resolves when all of it is gone, or one second after it was killed
 */
export async function stopProcessGroup(
  childProcess: ChildProcess,
  processName?: string,
  { graceMs = defaultGraceMs() }: { graceMs?: number } = {}
): Promise<void> {
  const { pid } = childProcess;
  if (childProcess.killed || !pid) return;

  let stopped: boolean;
  if (process.platform === 'win32') {
    killTree(pid);
    stopped = await comesTrue(() => childProcess.exitCode !== null || childProcess.signalCode !== null, 1000);
  } else {
    const isGone = (): boolean => !signalGroup(pid, 0);
    signalGroup(pid, 'SIGTERM');
    stopped = await comesTrue(isGone, graceMs);
    if (!stopped) {
      signalGroup(pid, 'SIGKILL');
      stopped = await comesTrue(isGone, 1000);
    }
  }
  // stderr: under --yaml, stdout carries only the result document
  if (stopped && processName) console.error(`🛑 ${processName} stopped`);
}

/**
 * Do something that runs commands, so that a signal stops them before it ends vv
 *
 * On SIGINT, SIGTERM or SIGHUP every running command is stopped with its
 * children, then the process exits with 128 + the signal's number. What was
 * going on does not continue, so nothing is reported or recorded. A second
 * signal kills the commands and exits at once.
 */
export async function stoppingOnSignals<T>(work: () => Promise<T>): Promise<T> {
  let firstAt: number | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    const exit = (): never => process.exit(128 + constants.signals[signal]);
    if (firstAt !== undefined) {
      if (performance.now() - firstAt < SAME_KEY_PRESS_MS) return;
      if (process.platform !== 'win32') {
        for (const { pid } of running) if (pid) signalGroup(pid, 'SIGKILL');
      }
      exit();
    }
    firstAt = performance.now();
    console.error(`\n🛑 ${signal}: stopping what is still running`);
    // Whoever waits for these commands now waits for ever, and starts and records nothing more
    for (const child of running) child.removeAllListeners('close');
    Promise.allSettled([...running].map((child) => stopProcessGroup(child))).then(exit, exit);
  };

  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, onSignal);
  try {
    return await work();
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

/**
 * Re-exported from `@vibe-validate/git`, where the hazard knowledge now lives.
 *
 * The blacklist is git-specific (which `GIT_*` vars redirect a child away from
 * the repository it was handed), so it belongs with the rest of this project's
 * git expertise rather than in the process-plumbing layer that happens to be its
 * busiest caller. `core` already depends on `git`, so the move is downward.
 *
 * @public
 */
export { stripGitEnv } from '@vibe-validate/git';

/**
 * Spawn a command with consistent, secure defaults for validation
 *
 * **Key Features:**
 * - **No stdin**: Commands cannot block waiting for user input
 * - **Shell mode**: Supports operators (&&, ||, |) and cross-platform compatibility
 * - **Process groups**: Proper cleanup on Unix (detached mode)
 * - **Captured output**: stdout/stderr piped for extraction
 *
 * **Security:**
 * - Commands from user config files only (same trust as npm scripts)
 * - See SECURITY.md for full threat model
 *
 * @param command - Command string to execute (e.g., "npm test", "tsc --noEmit")
 * @param options - Optional spawn configuration
 * @returns ChildProcess instance for monitoring/cleanup
 *
 * @example
 * ```typescript
 * // Simple command
 * const proc = spawnCommand('npm test');
 *
 * // With custom environment
 * const proc = spawnCommand('npm run build', {
 *   env: { NODE_ENV: 'production' }
 * });
 *
 * // Command with timeout
 * const proc = spawnCommand('npm', {
 *   args: ['install'],
 *   timeout: 30000
 * });
 * ```
 */
export function spawnCommand(
  command: string,
  options?: {
    /** Command arguments (when command is executable name, not shell string) */
    args?: string[];
    /** Timeout in milliseconds */
    timeout?: number;
    /** Run detached (defaults to true on Unix, false on Windows) */
    detached?: boolean;
    /** Environment variables (merged with process.env) */
    env?: Record<string, string>;
    /** Working directory (defaults to current directory) */
    cwd?: string;
    /** Stdio mode. 'pipe' (default) captures stdout/stderr; 'inherit' attaches to parent's streams. */
    stdio?: 'pipe' | 'inherit';
  }
): ChildProcess {
  const stdio: ['ignore', 'pipe' | 'inherit', 'pipe' | 'inherit'] =
    options?.stdio === 'inherit'
      ? ['ignore', 'inherit', 'inherit']
      : ['ignore', 'pipe', 'pipe'];

  // SAFETY: Scrub GIT_* vars from the final spawn env. When vv runs as a git
  // pre-commit hook, git sets GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE on the
  // hook process. Those vars override `cwd` in any child that runs git, which
  // would silently corrupt the parent repository if a step shells out to git
  // against a temp directory. See docs/skills/vibe-validate/git-hook-safety.md.
  //
  // The scrub is applied to the MERGED env (parent ∪ caller-provided), not
  // just the parent: a caller's `options.env` may be a copy of `process.env`,
  // which would put GIT_* back on top of a scrubbed parent.
  const mergedEnv = options?.env
    ? { ...process.env, ...options.env }
    : process.env;
  const scrubbedEnv = stripGitEnv(mergedEnv);
  // SECURITY: shell: true required for shell operators (&&, ||, |) and cross-platform compatibility.
  // Commands from user config files only (same trust as npm scripts). See SECURITY.md for full threat model.
  // NOSONAR - Intentional shell execution of user-defined commands
  // eslint-disable-next-line sonarjs/os-command
  const child = spawn(command, options?.args ?? [], {
    shell: true,
    stdio,
    timeout: options?.timeout,
    // detached: true only on Unix - Windows doesn't pipe stdio correctly when detached
    detached: options?.detached ?? (process.platform !== 'win32'),
    env: scrubbedEnv,
    cwd: options?.cwd,
  });
  running.add(child);
  child.on('close', () => running.delete(child));
  return child;
}

/**
 * Strip ANSI escape codes from text
 *
 * @param text - Text with ANSI codes
 * @returns Clean text without ANSI codes
 */
function stripAnsiCodes(text: string): string {
  // Control character \x1b is intentionally used to match ANSI escape codes
  // eslint-disable-next-line no-control-regex, sonarjs/no-control-regex
  return text.replaceAll(/\x1b\[[0-9;]*m/g, '');
}

/**
 * Options for capturing command output
 */
export interface CaptureCommandOptions {
  /** Command to execute */
  command: string;
  /** Output directory for log files */
  outputDir: string;
  /** Command arguments (optional) */
  args?: string[];
  /** Timeout in milliseconds (optional) */
  timeout?: number;
  /** Environment variables (optional) */
  env?: Record<string, string>;
}

/**
 * Capture command output with organized file structure
 *
 * Executes a command and captures stdout/stderr with proper separation:
 * - stdout.log: Raw stdout with ANSI codes (omitted if empty)
 * - stderr.log: Raw stderr with ANSI codes (omitted if empty)
 * - combined.jsonl: Chronological output with ANSI codes stripped
 *
 * @param options - Capture options
 * @returns Captured output with file paths
 *
 * @example
 * ```typescript
 * const output = await captureCommandOutput({
 *   command: 'npm test',
 *   outputDir: getTempDir('runs')
 * });
 *
 * console.log(output.exitCode); // 0 or 1
 * console.log(output.stdout.file); // Path to stdout.log (if non-empty)
 * console.log(output.combined.file); // Path to combined.jsonl
 * ```
 */
export async function captureCommandOutput(
  options: CaptureCommandOptions
): Promise<CapturedOutput> {
  const { command, outputDir, args, timeout, env } = options;

  const startTime = Date.now();
  const combinedLines: OutputLine[] = [];
  let stdoutRaw = '';
  let stderrRaw = '';

  // Spawn the command
  const proc = spawnCommand(command, { args, timeout, env });

  // Capture stdout
  proc.stdout?.on('data', (data: Buffer) => {
    const chunk = data.toString();
    stdoutRaw += chunk;

    // Add to combined output (ANSI-stripped)
    const lines = chunk.split('\n');
    for (const line of lines) {
      if (line) {
        combinedLines.push({
          ts: new Date().toISOString(),
          stream: 'stdout',
          line: stripAnsiCodes(line),
        });
      }
    }
  });

  // Capture stderr
  proc.stderr?.on('data', (data: Buffer) => {
    const chunk = data.toString();
    stderrRaw += chunk;

    // Add to combined output (ANSI-stripped)
    const lines = chunk.split('\n');
    for (const line of lines) {
      if (line) {
        combinedLines.push({
          ts: new Date().toISOString(),
          stream: 'stderr',
          line: stripAnsiCodes(line),
        });
      }
    }
  });

  // Wait for process to complete
  const exitCode = await new Promise<number>((resolve) => {
    proc.on('close', (code) => {
      resolve(code ?? 1);
    });

    proc.on('error', () => {
      resolve(1);
    });
  });

  const endTime = Date.now();
  const durationSecs = (endTime - startTime) / 1000;

  // Ensure output directory exists
  await ensureDir(outputDir);

  // Write output files using shared utilities
  const writePromises: Promise<void>[] = [];

  // Write stdout.log (only if non-empty)
  const { file: stdoutFile, promise: stdoutPromise } =
    createLogFileWrite(stdoutRaw, outputDir, 'stdout.log');
  if (stdoutPromise) writePromises.push(stdoutPromise);

  // Write stderr.log (only if non-empty)
  const { file: stderrFile, promise: stderrPromise } =
    createLogFileWrite(stderrRaw, outputDir, 'stderr.log');
  if (stderrPromise) writePromises.push(stderrPromise);

  // Write combined.jsonl (always)
  const combinedFile = join(outputDir, 'combined.jsonl');
  const combinedContent = createCombinedJsonl(combinedLines);
  writePromises.push(writeFile(combinedFile, combinedContent, 'utf-8'));

  // Wait for all writes to complete
  await Promise.all(writePromises);

  return {
    stdout: {
      raw: stdoutRaw,
      file: stdoutFile,
    },
    stderr: {
      raw: stderrRaw,
      file: stderrFile,
    },
    combined: {
      lines: combinedLines,
      file: combinedFile,
    },
    exitCode,
    durationSecs,
  };
}

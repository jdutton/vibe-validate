/**
 * Process management utilities for validation runner
 *
 * Provides reliable process group cleanup for spawned child processes.
 * Used by validation runner for signal handling and fail-fast behavior.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join, normalize, resolve } from 'node:path';

import { getRepositoryRoot, stripGitEnv } from '@vibe-validate/git';
import { safeExecSync, toForwardSlash } from '@vibe-validate/utils';

import { ensureDir, createLogFileWrite, createCombinedJsonl } from './fs-utils.js';
import type { CapturedOutput, OutputLine } from './output-capture-schema.js';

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

/** How long a stopped process group gets between SIGTERM and SIGKILL, unless the caller says otherwise */
const DEFAULT_STOP_GRACE_MS = 1000;

/**
 * Stop a child process and its entire process group (cross-platform)
 *
 * **Windows Implementation:**
 * - Uses `taskkill /pid <PID> /T /F` to terminate process tree
 * - /T flag kills child processes
 * - /F flag forces termination
 *
 * - No grace period: /F terminates at once
 *
 * **Unix Implementation:**
 * - Uses negative PID to kill process group (-PID)
 * - Graceful shutdown: SIGTERM to process group
 * - Force kill after the grace (default 1 s; a timeout passes 10 s): SIGKILL to process group
 *
 * @param childProcess - The child process to stop
 * @param processName - Optional name for logging (e.g., "TypeScript", "ESLint")
 * @param options - `graceMs`: how long SIGTERM gets before SIGKILL (Unix only)
 * @returns Promise that resolves when the process exits, or one second after the grace
 *
 * @example
 * ```typescript
 * const proc = spawn('tsc --noEmit', [], { shell: true });
 * await stopProcessGroup(proc, 'TypeScript');
 * ```
 */
export async function stopProcessGroup(
  childProcess: ChildProcess,
  processName: string = 'Process',
  options: { graceMs?: number } = {}
): Promise<void> {
  const graceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS;
  return new Promise((resolve) => {
    if (!childProcess.killed && childProcess.pid) {
      const pid = childProcess.pid;

      childProcess.on('exit', () => {
        // stderr: under --yaml, stdout carries only the result document
        console.error(`🛑 ${processName} stopped`);
        resolve();
      });

      // Platform-specific process termination
      if (process.platform === 'win32') {
        // Windows: Use taskkill to terminate process tree
        // /T - Terminates all child processes
        // /F - Forcefully terminates the process
        try {
          safeExecSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } catch {
          // Process may already be dead, ignore error
        }
      } else {
        // Unix: Kill process group with negative PID
        // This kills the process and all its children
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          // Process may already be dead, ignore error
        }

        // Force kill entire process group after the grace if not stopped
        setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            // Process may already be dead, ignore error
          }
        }, graceMs).unref();
      }

      // Ultimate timeout - resolve one second after the grace regardless
      setTimeout(() => {
        resolve();
      }, graceMs + 1000).unref();
    } else {
      resolve();
    }
  });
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
  return spawn(command, options?.args ?? [], {
    shell: true,
    stdio,
    timeout: options?.timeout,
    // detached: true only on Unix - Windows doesn't pipe stdio correctly when detached
    detached: options?.detached ?? (process.platform !== 'win32'),
    env: scrubbedEnv,
    cwd: options?.cwd,
  });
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

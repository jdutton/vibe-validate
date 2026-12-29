/**
 * Process management utilities for validation runner
 *
 * Provides reliable process group cleanup for spawned child processes.
 * Used by validation runner for signal handling and fail-fast behavior.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { normalize, resolve } from 'node:path';

import { getRepositoryRoot, stripGitEnv } from '@vibe-validate/git';
import { isWithin, safeExecSync, toForwardSlash } from '@vibe-validate/utils';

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
  if (!isWithin(normalizedGitRoot, resolved)) {
    throw new Error(`Invalid cwd: "${cwd}" - must be within git repository`);
  }

  // Convert to forward slashes (git convention) for consistency across platforms
  return toForwardSlash(resolved);
}

/** Commands that have not closed: the run waits for each */
const running = new Set<ChildProcess>();

/**
 * Commands whose processes vv must not leave behind, each with the stop under way, if any
 *
 * A command that ends by itself is dropped when it closes, so what it left in
 * the background lives on. One that vv stops stays until all of it is gone. None
 * stays longer than that: its pid may then be another program's.
 */
const groups = new Map<ChildProcess, Promise<void> | undefined>();

/** When a signal, or output nobody can read, began to end vv */
let interruptedAt: number | undefined;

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

// Whatever ends vv. proper-lockfile frees the lock only after all 'exit' listeners have run
process.on('exit', () => {
  for (const { pid } of groups.keys()) {
    if (!pid) continue;
    if (process.platform === 'win32') killTree(pid);
    else signalGroup(pid, 'SIGKILL');
  }
});

/** @returns Whether all of it is gone */
async function endGroup(childProcess: ChildProcess, pid: number, graceMs: number): Promise<boolean> {
  if (process.platform === 'win32') {
    killTree(pid);
    return comesTrue(() => childProcess.exitCode !== null || childProcess.signalCode !== null, 1000);
  }
  const isGone = (): boolean => !signalGroup(pid, 0);
  signalGroup(pid, 'SIGTERM');
  if (await comesTrue(isGone, graceMs)) return true;
  signalGroup(pid, 'SIGKILL');
  return comesTrue(isGone, 1000);
}

/**
 * Make sure that a command that was stopped also closes
 *
 * It closes only when nobody holds its output any more. A process that got away from the stop, such as one
 * with a group of its own, or on Windows one whose parent is gone, can hold it for as long as it lives.
 */
function letGoOfOutput(child: ChildProcess, processName: string | undefined): void {
  closeAfterStop(child, processName).catch((error: unknown) => { console.error(error); });
}

async function closeAfterStop(child: ChildProcess, processName: string | undefined): Promise<void> {
  const hasClosed = (): boolean => !running.has(child) || interruptedAt !== undefined;
  if (await comesTrue(hasClosed, defaultGraceMs())) return;
  if (processName) console.error(`⚠️  ${processName} left a process running that holds its output; not waiting for it`);
  child.stdout?.destroy();
  child.stderr?.destroy();
  if (await comesTrue(hasClosed, defaultGraceMs())) return;
  // Its end was not seen either
  child.emit('close', child.exitCode, child.signalCode ?? (child.exitCode === null ? 'SIGKILL' : null));
  child.removeAllListeners('close');
}

/**
 * Stop a command started by `spawnCommand`, with its children
 *
 * On Unix its process group gets SIGTERM, and SIGKILL when any member outlives
 * the grace. On Windows `taskkill` ends the process tree at once. A command that
 * has ended is left alone, with whatever it left running. In every case the
 * command closes soon after, whoever still holds its output.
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
  if (!pid) return;
  if (!groups.has(childProcess)) {
    letGoOfOutput(childProcess, processName);
    return;
  }

  const stop = endGroup(childProcess, pid, graceMs).then((stopped) => {
    letGoOfOutput(childProcess, processName);
    if (!stopped) return;
    groups.delete(childProcess);
    // stderr: under --yaml, stdout carries only the result document
    if (processName) console.error(`🛑 ${processName} stopped`);
  });
  groups.set(childProcess, stop);
  await stop;
}

/**
 * Wait for every stop under way: called at the end of a phase, so that neither the next phase nor the release of
 * the lock comes beside a step being stopped. Within a phase, other steps can still start beside one.
 *
 * Once vv is being ended this waits for ever: nothing more is started or recorded.
 */
export async function stopsFinished(): Promise<void> {
  await Promise.allSettled([...groups.values()].filter((stop) => stop !== undefined));
  if (interruptedAt !== undefined) await new Promise<never>(() => {});
}

/**
 * Do something that runs commands, so that vv stops them before it ends early
 *
 * On SIGINT, SIGQUIT, SIGTERM or SIGHUP every running command is stopped with its
 * children, then the process exits with 128 + the signal's number. The same
 * happens, with exit code 1, when stdout or stderr cannot be written, as after
 * `| head`. What was going on does not continue, so nothing is reported or
 * recorded. A second signal kills the commands and exits at once.
 */
export async function stoppingOnSignals<T>(work: () => Promise<T>): Promise<T> {
  const stopAndExit = (why: string, exitCode: number): void => {
    interruptedAt = performance.now();
    console.error(`\n🛑 ${why}: stopping what is still running`);
    // Whoever waits for these commands now waits for ever, and starts and records nothing more
    for (const child of running) child.removeAllListeners('close');
    const exit = (): never => process.exit(exitCode);
    Promise.allSettled([...groups.keys()].map((child) => stopProcessGroup(child))).then(exit, exit);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    const exitCode = 128 + constants.signals[signal];
    if (interruptedAt === undefined) stopAndExit(signal, exitCode);
    else if (performance.now() - interruptedAt >= SAME_KEY_PRESS_MS) process.exit(exitCode);
  };
  // Also while stopping: unheard, the error would end vv before the steps are gone
  const onOutputError = ({ message }: Error): void => {
    if (interruptedAt === undefined) stopAndExit(`Cannot write the output (${message})`, 1);
  };

  const signals = ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'] as const;
  const outputs = [process.stdout, process.stderr];
  for (const signal of signals) process.on(signal, onSignal);
  for (const output of outputs) output.on('error', onOutputError);
  try {
    return await work();
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    for (const output of outputs) output.off('error', onOutputError);
    interruptedAt = undefined;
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
    detached: process.platform !== 'win32',
    env: scrubbedEnv,
    cwd: options?.cwd,
  });
  const { pid } = child;
  if (pid) {
    running.add(child);
    groups.set(child, undefined);
    child.on('exit', () => {
      // From here on, only a member that is left keeps the pid from being reused; on Windows nothing does
      if (process.platform === 'win32' || !signalGroup(pid, 0)) groups.delete(child);
    });
    child.on('close', () => {
      running.delete(child);
      if (!groups.get(child)) groups.delete(child);
    });
  }
  return child;
}

/**
 * Secure Git Command Execution
 *
 * This module provides a centralized, secure way to execute git commands.
 * ALL git command execution in vibe-validate MUST go through this module.
 *
 * Security principles:
 * 1. Use spawnSync with array arguments (never string interpolation)
 * 2. Validate all user-controlled inputs
 * 3. No shell piping or heredocs
 * 4. Explicit argument construction
 *
 * @packageDocumentation
 */

import { spawnSync, type SpawnSyncOptions } from 'node:child_process';

import { stripGitEnv } from './git-env.js';

/**
 * Standard options for git command execution
 */
export const GIT_TIMEOUT = 30000; // 30 seconds

export interface GitExecutionOptions {
  /**
   * Maximum time to wait for git command (ms)
   * @default 30000
   */
  timeout?: number;

  /**
   * Encoding for stdout/stderr
   * @default 'utf8'
   */
  encoding?: BufferEncoding;

  /**
   * Standard input to pass to command. A `Buffer` passes bytes through
   * unchanged, which raw (possibly non-UTF-8) paths need.
   */
  stdin?: string | Buffer;

  /**
   * Byte-exact mode; see {@link GitBinaryExecutionOptions}. Only `true` selects
   * it, through the overload that returns a Buffer stdout.
   */
  binary?: false;

  /**
   * Whether to ignore errors (return empty string instead of throwing)
   * @default false
   */
  ignoreErrors?: boolean;

  /**
   * Whether to suppress stderr
   * @default false
   */
  suppressStderr?: boolean;

  /**
   * Custom environment variables to pass to git command
   * Merged with process.env
   */
  env?: NodeJS.ProcessEnv;

  /**
   * Remove inherited git redirection vars from `process.env` before merging
   * `env` on top of it.
   *
   * **Set this whenever the command must target a caller-supplied `cwd` rather
   * than the ambient repository.** Inside a git hook — and vv itself runs as
   * one — git exports `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_PREFIX` and friends into
   * every child, and those override `cwd` outright. The child then answers
   * confidently about the outer commit's repository instead of the path it was
   * handed. See {@link "./git-env".stripGitEnv}.
   *
   * `env` is merged *after* the scrub and is deliberately not filtered: a caller
   * that sets `GIT_INDEX_FILE` on purpose (as the tree-hash and tree-snapshot
   * paths do) must still be able to.
   *
   * Left off by default: commands that mean "the repository I am in" — which is
   * most of this package — are correct to honour the ambient environment.
   *
   * @default false
   */
  scrubGitEnv?: boolean;

  /**
   * Working directory for git command execution
   * @default process.cwd()
   */
  cwd?: string;

  /**
   * Maximum bytes of stdout/stderr to capture.
   *
   * Exceeding it never yields a short but honest answer. Node raises ENOBUFS and
   * either kills the child (`status: null`) or, when the output was small enough
   * to arrive first, leaves `status: 0` next to a **truncated** stdout — which is
   * why this function treats any spawn-level error as failure regardless of the
   * exit code. Raise it for commands whose output scales with the size of the
   * tree (`ls-files`, `log`), not for commands that return a hash.
   *
   * @default 10485760 (10 MiB)
   */
  maxBuffer?: number;

  /**
   * Trim surrounding whitespace from `stdout` and `stderr`.
   *
   * **Set this to `false` for NUL-delimited (`-z`) listings and for byte-exact
   * content**, where the trim is not cosmetic but lossy. Measured on git 2.50.1:
   *
   * - `git ls-files -z` in a tree containing `" leading-space.md"` returns that
   *   path first, because git sorts by byte value and 0x20 sorts below every
   *   printable character. Trimmed, it comes back as `"leading-space.md"` — a
   *   path that does not exist, so every lookup against it reads as "not there".
   *   (`ls-files -s -z` is unaffected: the mode occupies position 0.)
   * - `git show HEAD:file` returns the blob without its trailing newline.
   *
   * Left on by default because almost every git command here returns one line
   * meant to be read as a value, and every existing caller compares it against
   * an untrimmed string.
   *
   * Does not apply in binary mode ({@link GitBinaryExecutionOptions}), which
   * never trims.
   *
   * @default true
   */
  trimOutput?: boolean;
}

/**
 * Options for byte-exact execution: `stdin` is a Buffer written as given and
 * `stdout` comes back as a Buffer, so non-UTF-8 bytes, CR, trailing spaces and
 * a missing final newline survive (spec 2.6: writers copy every byte).
 *
 * **Interaction with the string options:** binary mode never trims and never
 * decodes stdout, so `trimOutput` and `encoding` do not apply. The type omits
 * them; a caller that passes them anyway (untyped JS, a cast) gets them
 * ignored, never a trimmed or decoded Buffer. `stderr` is still returned as an
 * untrimmed string, for diagnostics only.
 */
export interface GitBinaryExecutionOptions extends Omit<GitExecutionOptions, 'binary' | 'stdin' | 'trimOutput' | 'encoding'> {
  /** Select byte-exact mode. */
  binary: true;
  /** Bytes written to the command's standard input, unchanged. */
  stdin?: Buffer;
}

/**
 * Result of a binary-mode git command: as {@link GitExecutionResult}, with the
 * raw stdout bytes.
 */
export interface GitBinaryExecutionResult extends Omit<GitExecutionResult, 'stdout'> {
  /** Standard output, byte for byte, never trimmed or decoded. */
  stdout: Buffer;
}

/**
 * Result of a git command execution
 */
export interface GitExecutionResult {
  /** Standard output from the command */
  stdout: string;
  /** Standard error from the command */
  stderr: string;
  /** Exit code (0 for success) */
  exitCode: number;
  /** Whether the command succeeded */
  success: boolean;
  /**
   * The spawn-level failure, when git could not run, was killed, or overran
   * `maxBuffer`. Present **independently of `exitCode`** — an ENOBUFS can leave
   * `exitCode: 0` beside a truncated stdout.
   *
   * Reaches the caller on **both** paths, `ignoreErrors` included. Without that,
   * the only way to learn why a command failed was to let it throw, so a caller
   * that inspects the result — which is what `ignoreErrors` is for — could not
   * tell "git is not installed" from "exit 1 is the answer" from "your listing
   * was silently truncated". Those need different handling, and the last one is
   * the reason this field exists at all.
   */
  error?: Error;
}

/**
 * Error thrown when a git command fails
 */
export interface GitCommandError extends Error {
  /** Exit code from the git command */
  exitCode: number;
  /** Standard error output */
  stderr: string;
  /** Standard output */
  stdout: string;
}

/**
 * Decode `spawnSync`'s output buffers into strings, trimming both or neither.
 *
 * Extracted so the trim decision is spelled once rather than twice inline, and
 * so it cannot drift between the two streams: a caller reading a `-z` listing
 * from `stdout` needs `stderr` decoded the same way to report what went wrong.
 * See {@link GitExecutionOptions.trimOutput} for why trimming is lossy.
 */
function decodeOutput(
  result: { stdout?: string | Buffer | null; stderr?: string | Buffer | null },
  trimOutput: boolean
): { stdout: string; stderr: string } {
  const stdout = result.stdout?.toString() ?? '';
  const stderr = result.stderr?.toString() ?? '';

  return trimOutput ? { stdout: stdout.trim(), stderr: stderr.trim() } : { stdout, stderr };
}

/** The result type for an options type: a Buffer stdout exactly when `binary: true`. */
export type GitResultFor<O> = O extends { binary: true } ? GitBinaryExecutionResult : GitExecutionResult;

/**
 * How stdout is captured. Binary mode overrides both string options, whatever
 * the caller passed: it never decodes and never trims.
 */
function resolveOutputMode(options: GitExecutionOptions | GitBinaryExecutionOptions): {
  binary: boolean;
  encoding: BufferEncoding | 'buffer';
  trimOutput: boolean;
} {
  const text = options.binary === true ? undefined : options;
  return {
    binary: text === undefined,
    encoding: text ? (text.encoding ?? 'utf8') : 'buffer',
    trimOutput: text ? (text.trimOutput ?? true) : false,
  };
}

/** stdin is piped only when there is input; stderr is dropped when suppressed. */
function stdioFor(hasStdin: boolean, suppressStderr: boolean): Array<'pipe' | 'ignore'> {
  return [hasStdin ? 'pipe' : 'ignore', 'pipe', suppressStderr ? 'ignore' : 'pipe'];
}

/** spawnSync's stdout as a Buffer (empty when the stream was not captured). */
function toBuffer(output: string | Buffer | null | undefined): Buffer {
  if (Buffer.isBuffer(output)) return output;
  return Buffer.from(output ?? '');
}

/**
 * Execute a git command securely using spawnSync with array arguments
 *
 * This is the ONLY function that should execute git commands. All other
 * git operations must go through this function or higher-level abstractions.
 *
 * @param args - Git command arguments (e.g., ['rev-parse', '--git-dir'])
 * @param options - Execution options. With `binary: true`, stdin is a Buffer,
 *   stdout is returned as an untrimmed Buffer, and `trimOutput`/`encoding` are
 *   ignored (see {@link GitBinaryExecutionOptions}).
 * @returns Execution result
 * @throws Error if command fails and ignoreErrors is false
 *
 * @example
 * ```typescript
 * // Get git directory
 * const result = executeGitCommand(['rev-parse', '--git-dir']);
 * console.log(result.stdout); // ".git"
 *
 * // Add note with stdin
 * executeGitCommand(
 *   ['notes', '--ref=vibe-validate/validate', 'add', '-f', '-F', '-', treeHash],
 *   { stdin: noteContent }
 * );
 *
 * // Execute in specific directory
 * executeGitCommand(['status'], { cwd: '/path/to/repo' });
 * ```
 */
export function executeGitCommand<O extends GitExecutionOptions | GitBinaryExecutionOptions = GitExecutionOptions>(
  args: string[],
  options?: O
): GitResultFor<O> {
  const opts: GitExecutionOptions | GitBinaryExecutionOptions = options ?? {};
  const {
    timeout = GIT_TIMEOUT,
    stdin,
    ignoreErrors = false,
    suppressStderr = false,
    env,
    cwd,
    scrubGitEnv = false,
    maxBuffer = 10 * 1024 * 1024, // 10MB buffer
  } = opts;
  const { binary, encoding, trimOutput } = resolveOutputMode(opts);

  // Validate arguments
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('Git command arguments must be a non-empty array');
  }

  // The scrub applies to the INHERITED base only. Spreading a scrubbed env back
  // over `process.env` would re-inject every variable it just removed — removal
  // here is by omission, not by an explicit unset — so the order matters.
  const baseEnv = scrubGitEnv ? stripGitEnv(process.env) : process.env;

  // Build spawn options
  const spawnOptions: SpawnSyncOptions = {
    encoding,
    timeout,
    maxBuffer,
    env: env ? { ...baseEnv, ...env } : baseEnv,
    cwd,
  };

  // Configure stdio
  spawnOptions.stdio = stdioFor(stdin !== undefined, suppressStderr);
  if (stdin !== undefined) spawnOptions.input = stdin;

  // Execute command
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- git is a standard system command
  const result = spawnSync('git', args, spawnOptions);

  const { stdout, stderr } = decodeOutput(result, trimOutput);
  const exitCode = result.status ?? 1;

  // A spawn-level error makes the result untrustworthy EVEN WHEN THE CHILD
  // EXITED 0. Node reports a maxBuffer overrun as `error: ENOBUFS`, and for
  // output small enough to arrive before the child finishes it leaves
  // `status: 0` alongside a TRUNCATED stdout. Keying on the exit code alone
  // therefore returns a partial answer marked successful — for an enumerating
  // command that is files silently missing from the list, which every caller
  // downstream reads as "not there" rather than "not asked". Larger overruns
  // kill the child and surface as `status: null`, so the same fault reports two
  // different ways; this collapses both onto "failed".
  const spawnError = result.error;
  const success = exitCode === 0 && spawnError === undefined;

  // A spawn-level failure produces no stderr — git never ran, or was killed
  // before it could speak — so without its message the caller cannot tell
  // "git is not installed" (ENOENT) from "output exceeded maxBuffer" (ENOBUFS)
  // from "it timed out" (ETIMEDOUT). It is checked FIRST because on an ENOBUFS
  // the truncated stdout is non-empty and would otherwise become the message.
  // Not `??` — every candidate here is an empty string when absent, not null.
  const spawnMessage = spawnError === undefined ? '' : spawnError.message;

  // Handle errors
  if (success || ignoreErrors) {
    const fields = {
      // Substituted only when git said nothing itself, so a real stderr is never
      // overwritten. This is what makes the diagnostic reach callers that format
      // the failure from `stderr` alone — `withStagedTempIndex` below throws
      // `git add failed: ${stderr}`, which was an empty sentence on exactly the
      // spawn errors this function exists to detect.
      stderr: stderr || spawnMessage,
      exitCode,
      success,
      ...(spawnError === undefined ? {} : { error: spawnError }),
    };
    const executed: GitExecutionResult | GitBinaryExecutionResult = binary
      ? { ...fields, stdout: toBuffer(result.stdout) }
      : { ...fields, stdout };
    // The conditional return type cannot be narrowed by `binary` at compile time;
    // resolveOutputMode makes `binary` true exactly when O has `binary: true`.
    return executed as GitResultFor<O>;
  }

  const errorMessage = spawnMessage || stderr || stdout || 'Git command failed';
  const error = new Error(`Git command failed: git ${args.join(' ')}\n${errorMessage}`) as GitCommandError;
  error.exitCode = exitCode;
  error.stderr = stderr;
  error.stdout = stdout;
  throw error;
}

/**
 * Execute a git command and return stdout, throwing on error
 *
 * Convenience wrapper for the common case of executing a git command
 * and only caring about the stdout result.
 *
 * @param args - Git command arguments
 * @param options - Execution options
 * @returns Command stdout, trimmed
 * @throws Error if command fails
 */
export function execGitCommand(args: string[], options: GitExecutionOptions = {}): string {
  const result = executeGitCommand(args, options);
  return result.stdout;
}

/**
 * Execute a git command and return success status (no throw)
 *
 * Useful for checking if a git operation would succeed without
 * handling exceptions.
 *
 * @param args - Git command arguments
 * @param options - Execution options
 * @returns true if command succeeded, false otherwise
 */
export function tryGitCommand(args: string[], options: GitExecutionOptions = {}): boolean {
  const result = executeGitCommand(args, { ...options, ignoreErrors: true });
  return result.success;
}

/**
 * Validate that a string is safe to use as a git ref
 *
 * Git refs must:
 * - Not contain special shell characters
 * - Not start with a dash (looks like an option)
 * - Not contain path traversal sequences
 * - Match git's ref format rules
 *
 * @param ref - The ref to validate
 * @throws Error if ref is invalid
 */
export function validateGitRef(ref: string): void {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new Error('Git ref must be a non-empty string');
  }

  // Check for shell special characters
  if (/[;&|`$(){}[\]<>!\\"]/.test(ref)) {
    throw new Error(`Invalid git ref: contains shell special characters: ${ref}`);
  }

  // Check for leading dash (looks like an option)
  if (ref.startsWith('-')) {
    throw new Error(`Invalid git ref: starts with dash: ${ref}`);
  }

  // Check for path traversal
  if (ref.includes('..') || ref.includes('//')) {
    throw new Error(`Invalid git ref: contains path traversal: ${ref}`);
  }

  // Check for null bytes
  if (ref.includes('\0')) {
    throw new Error('Invalid git ref: contains null byte');
  }

  // Check for newlines (could break command)
  if (ref.includes('\n') || ref.includes('\r')) {
    throw new Error('Invalid git ref: contains newline');
  }
}

/**
 * Validate that a string is safe to use as a git notes ref
 *
 * Notes refs have additional restrictions beyond normal refs.
 *
 * @param notesRef - The notes ref to validate
 * @throws Error if notes ref is invalid
 */
export function validateNotesRef(notesRef: string): void {
  validateGitRef(notesRef);

  // Notes refs should follow refs/notes/* pattern or short form
  // Short form: 'vibe-validate/validate' → 'refs/notes/vibe-validate/validate'
  // Short form is valid, but must not contain spaces
  if (!notesRef.startsWith('refs/notes/') && notesRef.includes('/') && /\s/.test(notesRef)) {
    throw new Error(`Invalid notes ref: contains whitespace: ${notesRef}`);
  }
}

/**
 * Validate that a string is safe to use as a tree hash
 *
 * Tree hashes can be:
 * - Git native: 40-char SHA-1 hex (or abbreviated 4-39 chars)
 * - Composite: 64-char SHA-256 hex (for repos with submodules)
 *
 * @param treeHash - The tree hash to validate
 * @throws Error if tree hash is invalid
 */
export function validateTreeHash(treeHash: string): void {
  if (typeof treeHash !== 'string' || treeHash.length === 0) {
    throw new Error('Tree hash must be a non-empty string');
  }

  // Must be hex characters only
  if (!/^[0-9a-f]+$/.test(treeHash)) {
    throw new Error(
      `Invalid tree hash: must be hexadecimal (lowercase a-f, 0-9 only), got: "${treeHash}"\n` +
      `Symbolic refs like 'HEAD', 'main', 'origin/main' are not supported.\n` +
      `Use getGitTreeHash() to get the current working tree hash.`
    );
  }

  // Must be reasonable length:
  // - 4-40 chars: Git native hash (abbreviated or full SHA-1)
  // - 64 chars: Composite hash (SHA-256 for repos with submodules)
  if (treeHash.length < 4 || (treeHash.length > 40 && treeHash.length !== 64)) {
    throw new Error(
      `Invalid tree hash: invalid length (must be 4-40 or 64 chars), got: ${treeHash.length} chars\n` +
      `Received: "${treeHash}"`
    );
  }
}

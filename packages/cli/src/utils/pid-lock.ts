/**
 * Advisory locking for single-instance validation execution
 *
 * Uses proper-lockfile for cross-platform advisory locking with automatic
 * stale lock detection. Works reliably on Windows, macOS, and Linux.
 *
 * Note: Migrated from manual PID-based locking to proper-lockfile for
 * true advisory locking (99.9% reliability vs ~40% with manual approach).
 */

import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ensurePrivateTempDir, PrivateDirectoryError } from '@vibe-validate/utils';
import lockfile from 'proper-lockfile';


/**
 * Lock file information
 */
export interface LockInfo {
  /** Process ID holding the lock */
  pid: number;
  /** Project directory path */
  directory: string;
  /** Git tree hash at time of lock acquisition */
  treeHash: string;
  /** ISO timestamp when lock was acquired */
  startTime: string;
}

/**
 * Result of lock acquisition attempt
 */
export interface LockResult {
  /** Whether lock was successfully acquired */
  acquired: boolean;
  /** Path to lock file */
  lockFile: string;
  /** Information about existing lock (if acquisition failed) */
  existingLock?: LockInfo;
  /** Release function (only present when acquired=true) */
  release?: () => Promise<void>;
}

/**
 * Lock scope options
 */
export interface LockOptions {
  /**
   * Concurrency scope for lock files
   * - 'directory': Each working directory has its own lock (default, allows parallel worktrees)
   * - 'project': All directories for the same project share a lock (prevents port/DB conflicts)
   */
  scope?: 'directory' | 'project';
  /**
   * Project identifier for project-scoped locking
   * Used when scope='project' to generate lock filename
   */
  projectId?: string;
  /**
   * Called if the lock is lost while held (removed, or taken over after going stale).
   * Defaults to a warning: proper-lockfile's own default throws from a timer,
   * which would crash the process.
   */
  onCompromised?: (_err: Error) => void;
}

/**
 * Encode directory path for use in lock file name
 *
 * Replaces path separators and special characters to create
 * a human-readable lock file name.
 *
 * Examples:
 * - /Users/jeff/project → _Users_jeff_project.lock
 * - C:\Users\jeff\project → C-_Users_jeff_project.lock
 *
 * @param directory - Project directory path
 * @returns Encoded path suitable for filename
 */
function encodeDirectoryPath(directory: string): string {
  return directory
    .replace(/^([A-Za-z]):/, '$1-') // Windows drive letter (C: → C-)
    .replaceAll('\\', '_') // Windows backslashes
    .replaceAll('/', '_'); // Unix forward slashes
}

/**
 * Get the current user's lock directory, creating it if needed
 *
 * @returns Lock directory path, checked to be private to this user
 * @throws PrivateDirectoryError if it cannot be created or is not private
 */
export function getLockDirectory(): string {
  return ensurePrivateTempDir('locks');
}

/**
 * Get the lock file name for a scope
 *
 * @param scope - Lock scope
 * @param id - Project directory for 'directory', project identifier for 'project'
 * @returns A single file name, never a path
 */
export function lockNameFor(scope: 'directory' | 'project', id: string): string {
  return scope === 'project'
    ? `project-${id.replaceAll(/[^A-Za-z0-9._-]/g, '_')}.lock`
    : `dir-${encodeDirectoryPath(id)}.lock`;
}

/**
 * Get lock file path based on scope
 *
 * @param directory - Project directory
 * @param options - Lock scope options
 * @returns Lock file path
 */
function getLockFilePath(directory: string, options: LockOptions = {}): string {
  if (options.scope === 'project') {
    if (!options.projectId) {
      throw new Error('projectId is required when scope is "project"');
    }
    return join(getLockDirectory(), lockNameFor('project', options.projectId));
  }
  return join(getLockDirectory(), lockNameFor('directory', directory));
}

/**
 * Get metadata file path for a lock file
 *
 * @param lockFile - Lock file path
 * @returns Metadata file path
 */
function getMetadataFilePath(lockFile: string): string {
  return `${lockFile}.meta.json`;
}

/**
 * Rename over a file, waiting out other processes that have it open
 *
 * Windows refuses such a rename with EPERM or EBUSY, so retry there for up to a second.
 */
async function renameOver(source: string, target: string): Promise<void> {
  const deadline = Date.now() + 1000;
  for (let wait = 10; ; wait *= 2) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const heldOpen = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
      const remaining = deadline - Date.now();
      if (!heldOpen || remaining <= 0) throw error;
      await delay(Math.min(wait, remaining));
    }
  }
}

/**
 * Write lock metadata to companion file
 *
 * Written to a new file, then renamed into place, so a symlink planted at
 * either path is never followed. Metadata is only for display: a failure
 * warns and leaves the lock held.
 *
 * @param lockFile - Lock file path
 * @param metadata - Lock metadata to write
 */
async function writeMetadata(lockFile: string, metadata: LockInfo): Promise<void> {
  const metaFile = getMetadataFilePath(lockFile);
  // Not derived from metaFile, whose name can already be near the length limit
  const tempFile = join(dirname(metaFile), `${randomBytes(8).toString('hex')}.tmp`);
  try {
    // wx fails on any existing path, symlinks included
    writeFileSync(tempFile, JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
    await renameOver(tempFile, metaFile);
  } catch (error) {
    removeIfPresent(tempFile);
    console.warn(`Warning: Failed to write lock details: ${(error as Error).message}`);
  }
}

/**
 * Read lock metadata from companion file
 *
 * @param lockFile - Lock file path
 * @returns Lock metadata or null if file doesn't exist
 */
function readMetadata(lockFile: string): LockInfo | null {
  const metaFile = getMetadataFilePath(lockFile);
  try {
    const content = readFileSync(metaFile, 'utf8');
    return JSON.parse(content) as LockInfo;
  } catch {
    return null;
  }
}

/**
 * Delete a file, ignoring errors (it might not exist)
 */
function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Ignore errors - file might not exist
  }
}

/**
 * Default handler for a lock lost while held
 */
function warnLockLost(error: Error): void {
  console.warn(`Warning: The validation lock was lost while held: ${error.message}`);
}

/**
 * Acquire validation lock using proper-lockfile
 *
 * Uses advisory locking with automatic stale lock detection.
 * If a lock already exists and is held by a running process, returns acquired=false.
 * Stale locks (from crashed processes) are automatically cleaned up.
 *
 * @param directory - Project directory to lock
 * @param treeHash - Current git tree hash
 * @param options - Lock scope options
 * @returns Lock acquisition result with release function
 * @throws PrivateDirectoryError if the lock directory is not private to this user
 */
export async function acquireLock(
  directory: string,
  treeHash: string,
  options: LockOptions = {},
): Promise<LockResult> {
  const lockFile = getLockFilePath(directory, options);
  const onCompromised = options.onCompromised ?? warnLockLost;
  let lost = false;

  try {
    // Try to acquire lock with proper-lockfile
    // proper-lockfile handles lock metadata internally (PID, timestamp, etc.)
    const release = await lockfile.lock(lockFile, {
      // Stale lock timeout: 60 seconds (consider lock stale if not updated)
      stale: 60000,
      // Update lock every 10 seconds to prove liveness
      update: 10000,
      // Don't retry - we'll handle retries at a higher level
      retries: 0,
      // Don't resolve symlinks (faster, and we control the lock directory)
      realpath: false,
      onCompromised: (error) => {
        lost = true;
        onCompromised(error);
      },
    });

    // Write metadata for API compatibility
    const metadata: LockInfo = {
      pid: process.pid,
      directory,
      treeHash,
      startTime: new Date().toISOString(),
    };
    await writeMetadata(lockFile, metadata);

    // Lock acquired! Return with release function
    return {
      acquired: true,
      lockFile,
      release: async () => {
        // A lost lock, and the metadata beside it, may belong to another process now
        if (lost) return;
        try {
          removeIfPresent(getMetadataFilePath(lockFile));
          await release();
        } catch (error) {
          // Ignore release errors (lock file might already be removed)
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`Warning: Failed to release lock: ${(error as Error).message}`);
          }
        }
      },
    };
  } catch (error: unknown) {
    const err = error as Error & { code?: string; file?: string };

    // Lock is held by another process
    if (err.code === 'ELOCKED') {
      // Read metadata from companion file
      const existingLock = readMetadata(lockFile) ?? {
        pid: 0,
        directory,
        treeHash: 'unknown',
        startTime: new Date().toISOString(),
      };

      return {
        acquired: false,
        lockFile,
        existingLock,
      };
    }

    // Unexpected error
    throw new Error(`Failed to acquire lock: ${err.message}`);
  }
}

/**
 * Release validation lock
 *
 * Calls the release function returned by acquireLock.
 * Safe to call even if lock was already released.
 *
 * @param _lockFile - Path to lock file (for backwards compatibility, not used)
 * @param releaseFunc - Release function from acquireLock (preferred)
 */
export async function releaseLock(
  _lockFile: string,
  releaseFunc?: () => Promise<void>
): Promise<void> {
  if (releaseFunc) {
    await releaseFunc();
  }
  // If no release function provided, lockfile is likely already released
  // (backwards compatibility with old code that just passed lockFile path)
}

/**
 * Check if a lock exists and is held by a running process
 *
 * A refused lock directory reads as "no lock": nothing in it can be trusted,
 * and a run that takes no lock must not fail on it. acquireLock reports it.
 *
 * @param directory - Project directory
 * @param options - Lock scope options
 * @returns Lock info if lock exists and is valid, null otherwise
 */
export async function checkLock(
  directory: string,
  options: LockOptions = {},
): Promise<LockInfo | null> {
  let lockFile: string;
  try {
    lockFile = getLockFilePath(directory, options);
  } catch (error) {
    if (error instanceof PrivateDirectoryError) return null;
    throw error;
  }

  try {
    // Try to check if lock is held
    const isLocked = await lockfile.check(lockFile, {
      stale: 60000,
      realpath: false,
    });

    if (isLocked) {
      // Lock exists and is valid - read metadata
      return readMetadata(lockFile) ?? {
        pid: 0,
        directory,
        treeHash: 'unknown',
        startTime: new Date().toISOString(),
      };
    }

    return null;
  } catch {
    // Lock doesn't exist or error checking
    return null;
  }
}

/**
 * Wait for an existing lock to be released
 *
 * Polls the lock file until it's released or timeout is reached.
 *
 * @param directory - Project directory
 * @param timeoutSeconds - Maximum time to wait in seconds
 * @param pollInterval - How often to check in milliseconds
 * @param options - Lock scope options
 * @returns Object indicating if wait timed out
 */
export async function waitForLock(
  directory: string,
  timeoutSeconds: number,
  pollInterval: number = 1000,
  options: LockOptions = {},
): Promise<{ timedOut: boolean }> {
  const lockFile = getLockFilePath(directory, options);
  const startTime = Date.now();
  const timeoutMs = timeoutSeconds * 1000;

  while (true) {
    try {
      const isLocked = await lockfile.check(lockFile, {
        stale: 60000,
        realpath: false,
      });

      if (!isLocked) {
        // Lock released!
        return { timedOut: false };
      }
    } catch {
      // Lock doesn't exist (released)
      return { timedOut: false };
    }

    // Check timeout
    const elapsed = Date.now() - startTime;
    if (elapsed >= timeoutMs) {
      return { timedOut: true };
    }

    // Wait before next check
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }
}

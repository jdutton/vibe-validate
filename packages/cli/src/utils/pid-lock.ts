/**
 * One lock per project directory or project id, for this user on this machine.
 *
 * `proper-lockfile` makes the lock, a directory its holder keeps refreshing; a
 * lock not refreshed for a minute may be taken over. A details file beside it
 * says who holds it, and proves to the holder that the lock is still its own.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdir, readFileSync, renameSync, rmdir, rmdirSync, stat, unlinkSync, utimes, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { ensurePrivateTempDir } from '@vibe-validate/utils';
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

/** What the details file holds. */
interface LockDetails extends LockInfo {
  /** Random per acquisition: a pid can come back, and one process can take a lock twice */
  token: string;
}

/**
 * Result of lock acquisition attempt
 */
export type LockResult =
  | {
      acquired: true;
      /** Whether the lock still belongs to this acquisition. Without details that say so, it does not. */
      isMine: () => boolean;
      /** Free the lock, unless it is no longer this acquisition's */
      release: () => Promise<void>;
    }
  | {
      acquired: false;
      /** Who holds it, when that can be read */
      existingLock?: LockInfo;
    };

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

/** What most file systems allow, in bytes */
const MAX_FILE_NAME = 255;
const METADATA_SUFFIX = '.meta.json';

/**
 * Get the lock file name for a scope; a hash stands in for an id that would make it too long
 *
 * @param scope - Lock scope
 * @param id - Project directory for 'directory', project identifier for 'project'
 * @returns A single file name, never a path
 */
export function lockNameFor(scope: 'directory' | 'project', id: string): string {
  const prefix = scope === 'project' ? 'project' : 'dir';
  const readable = scope === 'project' ? id.replaceAll(/[^A-Za-z0-9._-]/g, '_') : encodeDirectoryPath(id);
  const name = `${prefix}-${readable}.lock`;
  if (Buffer.byteLength(name + METADATA_SUFFIX) <= MAX_FILE_NAME) return name;
  return `${prefix}-${createHash('sha256').update(id).digest('hex')}.lock`;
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
  return `${lockFile}${METADATA_SUFFIX}`;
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
 * either path is never followed.
 *
 * @param lockFile - Lock file path
 * @param metadata - Lock metadata to write
 * @throws If it cannot be written
 */
async function writeMetadata(lockFile: string, metadata: LockDetails): Promise<void> {
  const metaFile = getMetadataFilePath(lockFile);
  // Not derived from metaFile, whose name can already be near the length limit
  const tempFile = join(dirname(metaFile), `${randomBytes(8).toString('hex')}.tmp`);
  try {
    // wx fails on any existing path, symlinks included
    writeFileSync(tempFile, JSON.stringify(metadata), { encoding: 'utf8', flag: 'wx' });
    await renameOver(tempFile, metaFile);
  } catch (error) {
    removeIfPresent(tempFile);
    throw new Error(`could not write who holds it: ${(error as Error).message}`);
  }
}

/**
 * Read lock metadata from companion file
 *
 * @param lockFile - Lock file path
 * @returns Lock metadata, or undefined if there is none to read
 */
function readMetadata(lockFile: string): LockDetails | undefined {
  const metaFile = getMetadataFilePath(lockFile);
  try {
    const content = readFileSync(metaFile, 'utf8');
    return JSON.parse(content) as LockDetails;
  } catch {
    return undefined;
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
 * Acquire validation lock using proper-lockfile
 *
 * @param directory - Project directory to lock
 * @param treeHash - Current git tree hash
 * @param options - Lock scope
 * @returns The lock, or who holds it
 * @throws PrivateDirectoryError if the lock directory is not private to this user
 */
export async function acquireLock(
  directory: string,
  treeHash: string,
  options: LockOptions = {},
): Promise<LockResult> {
  const lockFile = getLockFilePath(directory, options);
  const metaFile = getMetadataFilePath(lockFile);
  const token = randomUUID();
  const isMine = (): boolean => existsSync(`${lockFile}.lock`) && readMetadata(lockFile)?.token === token;
  let detailsWritten = false;

  try {
    const release = await lockfile.lock(lockFile, {
      stale: 60000,
      update: 10000,
      // The caller waits and tries again
      retries: 0,
      // The lock file itself never exists, so it has no real path
      realpath: false,
      // Its default throws from a timer; the holder finds out from isMine
      onCompromised: () => {},
      fs: {
        mkdir,
        stat,
        utimes,
        // Also how a stale lock is taken over: its details go first, so its former holder never finds them beside a lock that is not its own
        rmdir: (path: string, callback: (error: NodeJS.ErrnoException | null) => void) => {
          removeIfPresent(metaFile);
          rmdir(path, callback);
        },
        // Called when the process exits, for a lost lock too
        rmdirSync: (path: string) => {
          if (detailsWritten && !isMine()) return;
          removeIfPresent(metaFile);
          rmdirSync(path);
        },
      },
    });

    try {
      await writeMetadata(lockFile, { pid: process.pid, directory, treeHash, startTime: new Date().toISOString(), token });
      detailsWritten = true;
    } catch (error) {
      // A lock that cannot be shown to be ours later is no use
      await release();
      throw error;
    }

    return {
      acquired: true,
      isMine,
      release: async () => {
        if (!isMine()) return;
        try {
          await release();
        } catch (error) {
          console.warn(`Warning: Failed to release lock: ${(error as Error).message}`);
        }
      },
    };
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;

    // Lock is held by another process
    if (err.code === 'ELOCKED') {
      return { acquired: false, existingLock: readMetadata(lockFile) };
    }

    throw new Error(`Failed to acquire lock: ${err.message}`);
  }
}

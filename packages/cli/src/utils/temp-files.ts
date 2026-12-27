/**
 * Temporary file management utilities
 *
 * Provides organized temp directory structure for vibe-validate output files:
 * - <private temp folder>/runs/{YYYY-MM-DD}/{shortHash-HH-mm-ss}-{stream}.{ext}
 * - Cleanup utilities for old temp files
 * - Storage size calculation
 */

import type { Dirent } from 'node:fs';
import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

import { getTempDir } from '@vibe-validate/core';
import { ensurePrivateTempDir } from '@vibe-validate/utils';

/**
 * Get the daily output directory for runs
 * @returns Path like /tmp/vibe-validate-501/runs/2026-02-05/
 */
export function getRunOutputDir(): string {
  return getTempDir('runs');
}

/**
 * Ensure a directory exists (create if needed)
 * Re-exports shared utility from @vibe-validate/core
 */
export { ensureDir } from '@vibe-validate/core';

/**
 * Get the size of a directory recursively (in bytes)
 */
async function getDirectorySize(dirPath: string): Promise<number> {
  let totalSize = 0;

  try {
    const entries = await readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);

      if (entry.isDirectory()) {
        totalSize += await getDirectorySize(fullPath);
      } else if (entry.isFile()) {
        const stats = await lstat(fullPath);
        totalSize += stats.size;
      }
    }
  } catch (err: unknown) {
    // Ignore errors (directory might not exist or be inaccessible)
    if (err && typeof err === 'object' && 'code' in err && err.code !== 'ENOENT') {
      // Log unexpected errors but don't throw
      console.warn(`Warning: Could not read directory ${dirPath}:`, err);
    }
  }

  return totalSize;
}

/**
 * Options for cleaning up temp files
 */
export interface CleanupOptions {
  /** Delete files older than this many days (default: 7) */
  olderThanDays?: number;
  /** Dry run: show what would be deleted without actually deleting */
  dryRun?: boolean;
  /** Delete all temp files regardless of age */
  deleteAll?: boolean;
}

/**
 * Result of cleanup operation
 */
export interface CleanupResult {
  /** Number of output files and run directories deleted */
  deletedCount: number;
  /** Number of bytes freed */
  freedBytes: number;
  /** Paths that were deleted (or would be deleted in dry run) */
  deletedPaths: string[];
  /** Errors encountered during cleanup */
  errors: Array<{ path: string; error: string }>;
}

/**
 * Is this entry of a date directory run output?
 *
 * `vv run` writes files directly there; older releases made a directory per run.
 * A symlink is neither, so it is left alone.
 */
function isRunOutput(entry: Dirent): boolean {
  return entry.isFile() || entry.isDirectory();
}

/**
 * Process a single date directory during cleanup
 *
 * @param dateDirPath - Path to the date directory
 * @param cutoffDate - Files older than this date should be deleted
 * @param deleteAll - Whether to delete all runs
 * @param dryRun - Whether this is a dry run (no actual deletion)
 * @param result - Accumulator for cleanup results
 */
async function processDateDirectory(
  dateDirPath: string,
  cutoffDate: Date,
  deleteAll: boolean,
  dryRun: boolean,
  result: CleanupResult
): Promise<void> {
  const entries = await readdir(dateDirPath, { withFileTypes: true });

  for (const entry of entries) {
    if (!isRunOutput(entry)) continue;

    const entryPath = join(dateDirPath, entry.name);

    try {
      await processRunOutput(entryPath, cutoffDate, deleteAll, dryRun, result);
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      result.errors.push({ path: entryPath, error: errorMsg });
    }
  }

  // Try to remove empty date directories
  if (!dryRun) {
    await cleanupEmptyDirectory(dateDirPath);
  }
}

/**
 * Process a single output file or run directory during cleanup
 *
 * @param path - Path to the file or directory
 * @param cutoffDate - Files older than this date should be deleted
 * @param deleteAll - Whether to delete all runs
 * @param dryRun - Whether this is a dry run (no actual deletion)
 * @param result - Accumulator for cleanup results
 */
async function processRunOutput(
  path: string,
  cutoffDate: Date,
  deleteAll: boolean,
  dryRun: boolean,
  result: CleanupResult
): Promise<void> {
  const stats = await lstat(path);
  const shouldDelete = deleteAll || stats.mtime < cutoffDate;

  if (!shouldDelete) return;

  const size = stats.isDirectory() ? await getDirectorySize(path) : stats.size;

  if (!dryRun) {
    // On a symlink, rm removes the link, never its target
    await rm(path, { recursive: true, force: true });
  }

  result.deletedCount++;
  result.freedBytes += size;
  result.deletedPaths.push(path);
}

/**
 * Remove a directory if it's empty
 *
 * @param dirPath - Path to the directory
 */
async function cleanupEmptyDirectory(dirPath: string): Promise<void> {
  try {
    await rmdir(dirPath);
  } catch {
    // Not empty (rmdir refuses), or already gone
  }
}

/**
 * Count the output files and run directories
 */
async function countRunOutputs(runsDir: string): Promise<number> {
  let count = 0;

  try {
    const dateDirs = await readdir(runsDir, { withFileTypes: true });

    for (const dateDir of dateDirs) {
      if (dateDir.isDirectory()) {
        const dateDirPath = join(runsDir, dateDir.name);
        const entries = await readdir(dateDirPath, { withFileTypes: true });
        count += entries.filter(isRunOutput).length;
      }
    }
  } catch (err: unknown) {
    // Ignore errors (directory might not exist)
    if (err && typeof err === 'object' && 'code' in err && err.code !== 'ENOENT') {
      console.warn(`Warning: Could not count run output:`, err);
    }
  }

  return count;
}

/**
 * Get temp file storage information
 *
 * @throws PrivateDirectoryError if the runs folder is not private to this user
 */
export async function getTempStorageInfo(): Promise<{
  sizeBytes: number;
  runCount: number;
  path: string;
}> {
  const runsDir = ensurePrivateTempDir('runs');

  const [sizeBytes, runCount] = await Promise.all([
    getDirectorySize(runsDir),
    countRunOutputs(runsDir),
  ]);

  return {
    sizeBytes,
    runCount,
    path: runsDir,
  };
}

/**
 * Format bytes as human-readable size
 */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

/**
 * Clean up old temporary files in the per-user private temp folder
 *
 * The runs folder is checked before anything is deleted, and only real
 * directories below it are entered, so no symlink is followed.
 *
 * @throws PrivateDirectoryError if the runs folder is not private to this user
 */
export async function cleanupOldTempFiles(
  options: CleanupOptions = {}
): Promise<CleanupResult> {
  const {
    olderThanDays = 7,
    dryRun = false,
    deleteAll = false,
  } = options;

  const result: CleanupResult = {
    deletedCount: 0,
    freedBytes: 0,
    deletedPaths: [],
    errors: [],
  };

  const runsDir = ensurePrivateTempDir('runs');

  try {
    const dateDirs = await readdir(runsDir, { withFileTypes: true });
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

    for (const dateDir of dateDirs) {
      if (!dateDir.isDirectory()) continue;

      const dateDirPath = join(runsDir, dateDir.name);

      try {
        await processDateDirectory(dateDirPath, cutoffDate, deleteAll, dryRun, result);
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        result.errors.push({ path: dateDirPath, error: errorMsg });
      }
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    result.errors.push({ path: runsDir, error: errorMsg });
  }

  return result;
}

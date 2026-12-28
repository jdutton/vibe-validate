/**
 * Temporary file management utilities
 *
 * Provides organized temp directory structure for vibe-validate output files:
 * - <private temp folder>/runs/{YYYY-MM-DD}/{shortHash-HH-mm-ss}-{stream}.{ext}
 * - <private temp folder>/steps/{YYYY-MM-DD}/{run}/{step}/, one {run} per validation, with validation.log for --debug
 * - Cleanup utilities for old temp files
 * - Storage size calculation
 */

import { lstatSync, type Dirent } from 'node:fs';
import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ensureDirSync, getTempDir } from '@vibe-validate/core';
import { privateTempRootPath } from '@vibe-validate/utils';

import { messageOf } from './ledger-answer.js';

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

const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;

/** The start of a tree hash, or what stands in for one, and the time: every name but that of a validation starts so. */
const HASH_AND_TIME = /^(?:[0-9a-f]{6}|unknow|nogit-)-\d{2}-\d{2}-\d{2}(?=-|$)/;

/** The rest for a file of `vv run`, and up to 0.19.4 of a validation, with the name of the step. */
const FILE_REST = /^[a-z0-9-]*-(?:stdout\.log|stderr\.log|stdout\.txt|stderr\.txt|combined\.jsonl)$/;

/** The rest for a folder: before 0.19 there was one for each command and, with its name, each step. */
const FOLDER_REST = /^[a-z0-9-]*$/;

const VALIDATION_FOLDER = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:[0-9a-f]{8}|unknown)(?:$|-pid\d+$)/;

/**
 * The folders of command and validation output that exist, each checked before use.
 *
 * VV_TEMP_DIR may be a link, because the user chose it; nothing that vv makes below it may be.
 *
 * @throws Error if one is a link or not a directory, or in the private temp folder not private to this user
 */
function outputFolders(): string[] {
  const folders = ['runs', 'steps'].map((base) => dirname(getTempDir(base)));
  const root = dirname(folders[0]);
  const existing = [root, ...folders].filter((folder) => {
    const stats = lstatSync(folder, { throwIfNoEntry: false });
    if (stats && root === privateTempRootPath()) ensureDirSync(folder);
    if (stats?.isSymbolicLink()) throw new Error(`${folder} is a link; nothing was deleted`);
    if (stats && !stats.isDirectory()) throw new Error(`${folder} is not a directory; nothing was deleted`);
    return stats !== undefined;
  });
  return existing.filter((folder) => folder !== root);
}

/**
 * Whether the validation that writes this folder is still going on: its name ends in the pid.
 *
 * Asks with signal 0, which works on Windows too, and takes anything but "no
 * such process" for a yes: `isProcessRunning` starts a `tasklist` per call
 * there, and answers no when that fails.
 */
function isBeingWritten(runFolder: string): boolean {
  const pid = /-pid(\d+)$/.exec(runFolder)?.[1];
  if (pid === undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Is this entry of a date directory run output? Only by a name that vv gives, and a link never is.
 */
function isRunOutput(entry: Dirent): boolean {
  if (entry.isDirectory() && VALIDATION_FOLDER.test(entry.name)) return true;
  const start = HASH_AND_TIME.exec(entry.name)?.[0];
  if (start === undefined) return false;
  const rest = entry.name.slice(start.length);
  return entry.isFile() ? FILE_REST.test(rest) : entry.isDirectory() && FOLDER_REST.test(rest);
}

async function listRunOutput(dateFolder: string): Promise<string[]> {
  const entries = await readdir(dateFolder, { withFileTypes: true });
  return entries.filter(isRunOutput).map(({ name }) => join(dateFolder, name));
}

/** What every validation up to 0.20 wrote in the private folder itself, also with VV_TEMP_DIR set. */
const OLD_RUN_LOG = /^validation-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.log$/;

async function listOldRunLogs(): Promise<string[]> {
  const root = privateTempRootPath();
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  try {
    ensureDirSync(root);
  } catch {
    // Not this user's own folder. Without VV_TEMP_DIR, outputFolders() has refused it already
    return [];
  }
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && OLD_RUN_LOG.test(entry.name)).map(({ name }) => join(root, name));
}

async function listDateFolders(outputFolder: string): Promise<string[]> {
  const entries = await readdir(outputFolder, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && DATE_FOLDER.test(entry.name)).map(({ name }) => join(outputFolder, name));
}

/** Size of a file, or of a directory with all it holds; links are not followed. */
async function getSize(path: string): Promise<number> {
  const stats = await lstat(path);
  return stats.isDirectory() ? getDirectorySize(path) : stats.size;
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
async function cleanDateDirectory(
  dateDirPath: string,
  cutoffDate: Date,
  deleteAll: boolean,
  dryRun: boolean,
  result: CleanupResult
): Promise<void> {
  let paths: string[];
  try {
    paths = await listRunOutput(dateDirPath);
  } catch (err: unknown) {
    result.errors.push({ path: dateDirPath, error: messageOf(err) });
    return;
  }

  await cleanPaths(paths, cutoffDate, deleteAll, dryRun, result);

  // Try to remove empty date directories
  if (!dryRun) {
    await cleanupEmptyDirectory(dateDirPath);
  }
}

/** Process each path; one that fails is reported and does not keep the others */
async function cleanPaths(
  paths: readonly string[],
  cutoffDate: Date,
  deleteAll: boolean,
  dryRun: boolean,
  result: CleanupResult
): Promise<void> {
  for (const path of paths) {
    try {
      await processRunOutput(path, cutoffDate, deleteAll, dryRun, result);
    } catch (err: unknown) {
      result.errors.push({ path, error: messageOf(err) });
    }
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

  if (!shouldDelete || isBeingWritten(path)) return;

  const size = await getSize(path);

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
 * Get temp file storage information, of the same output that cleanup deletes
 *
 * @throws Error if an output folder is refused
 */
export async function getTempStorageInfo(): Promise<{
  sizeBytes: number;
  runCount: number;
}> {
  const info = { sizeBytes: 0, runCount: 0 };
  const count = async (paths: readonly string[]): Promise<void> => {
    for (const path of paths) {
      info.sizeBytes += await getSize(path);
      info.runCount++;
    }
  };
  const folders = outputFolders();
  await count(await listOldRunLogs());
  for (const folder of folders) {
    try {
      for (const dateFolder of await listDateFolders(folder)) {
        await count(await listRunOutput(dateFolder));
      }
    } catch (err: unknown) {
      console.warn(`Warning: Could not count the output in ${folder}: ${messageOf(err)}`);
    }
  }
  return info;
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
 * Clean up the output of old commands and validations, where vv writes it
 *
 * The folders are checked before anything is deleted, and only real
 * directories below them are entered, so no symlink is followed. The output of
 * a validation that is still going on stays, also with `deleteAll`.
 *
 * @throws Error if an output folder is refused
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

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);

  const folders = outputFolders();
  await cleanPaths(await listOldRunLogs(), cutoffDate, deleteAll, dryRun, result);
  for (const folder of folders) {
    try {
      for (const dateFolder of await listDateFolders(folder)) {
        await cleanDateDirectory(dateFolder, cutoffDate, deleteAll, dryRun, result);
      }
    } catch (err: unknown) {
      result.errors.push({ path: folder, error: messageOf(err) });
    }
  }

  return result;
}

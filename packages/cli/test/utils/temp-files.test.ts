/**
 * Tests for cleanup of vv's output files. Cleanup deletes recursively, so it
 * must stay inside the checked private temp folder whatever is planted there.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ensurePrivateTempDir, mkdirSyncReal, normalizedTmpdir, PrivateDirectoryError, privateTempRootPath } from '@vibe-validate/utils';
import { plantDirectoryLink, useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupOldTempFiles, getTempStorageInfo } from '../../src/utils/temp-files.js';

let tempRoot: string;

/** A `<runs>/<date>/<run>/combined.jsonl` tree; returns the file */
function createRunFile(runsDir: string): string {
  const runDir = join(runsDir, '2020-01-01', 'abc123-10-00-00');
  mkdirSyncReal(runDir, { recursive: true });
  const file = join(runDir, 'combined.jsonl');
  writeFileSync(file, 'output');
  return file;
}

/** A file as `vv run` writes it, directly in `<runs>/<date>/`; returns its path */
function createFlatRunFile(date: string, ageDays: number): string {
  const file = join(ensurePrivateTempDir('runs', date), 'abc123-10-00-00-combined.jsonl');
  writeFileSync(file, 'output');
  const modified = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(file, modified, modified);
  return file;
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-temp-files-'));
  useTempDirectory(vi, tempRoot);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('cleanupOldTempFiles', () => {
  it('should delete runs in the private temp folder', async () => {
    const file = createRunFile(ensurePrivateTempDir('runs'));

    const result = await cleanupOldTempFiles({ deleteAll: true });

    expect(result).toMatchObject({ deletedCount: 1, errors: [] });
    expect(existsSync(file)).toBe(false);
  });

  it('should leave the old shared folder alone', async () => {
    const file = createRunFile(join(tempRoot, 'vibe-validate', 'runs'));

    const result = await cleanupOldTempFiles({ deleteAll: true });

    expect(result.deletedCount).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  it('should refuse a link planted at runs and delete nothing through it', async () => {
    const outside = join(tempRoot, 'outside');
    const file = createRunFile(outside);
    plantDirectoryLink(join(ensurePrivateTempDir(), 'runs'), outside);

    await expect(cleanupOldTempFiles({ deleteAll: true })).rejects.toBeInstanceOf(PrivateDirectoryError);
    await expect(getTempStorageInfo()).rejects.toBeInstanceOf(PrivateDirectoryError);
    expect(existsSync(file)).toBe(true);
  });

  it('should refuse a link planted at the root and delete nothing through it', async () => {
    const outside = join(tempRoot, 'outside');
    const file = createRunFile(join(outside, 'runs'));
    plantDirectoryLink(privateTempRootPath(), outside);

    await expect(cleanupOldTempFiles({ deleteAll: true })).rejects.toBeInstanceOf(PrivateDirectoryError);
    expect(existsSync(file)).toBe(true);
  });

  it('should not follow links planted at a date or a run', async () => {
    const outside = join(tempRoot, 'outside');
    const file = createRunFile(outside);
    const runs = ensurePrivateTempDir('runs');
    plantDirectoryLink(join(runs, '2020-01-01'), join(outside, '2020-01-01'));
    mkdirSyncReal(join(runs, '2020-01-02'));
    plantDirectoryLink(join(runs, '2020-01-02', 'linked'), join(outside, '2020-01-01', 'abc123-10-00-00'));

    const result = await cleanupOldTempFiles({ deleteAll: true });

    expect(result.deletedCount).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  describe('files written directly in a date folder', () => {
    it('should delete an old one with its emptied date folder, and keep a recent one', async () => {
      const old = createFlatRunFile('2020-01-01', 8);
      const recent = createFlatRunFile('2020-01-02', 1);

      const result = await cleanupOldTempFiles({ olderThanDays: 7 });

      expect(result).toMatchObject({ deletedCount: 1, freedBytes: 6, deletedPaths: [old], errors: [] });
      expect(existsSync(dirname(old))).toBe(false);
      expect(existsSync(recent)).toBe(true);
      expect(await getTempStorageInfo()).toMatchObject({ runCount: 1, sizeBytes: 6 });
    });

    it('should delete all of them with deleteAll', async () => {
      const files = [createFlatRunFile('2020-01-01', 8), createFlatRunFile('2020-01-02', 1)];

      const result = await cleanupOldTempFiles({ deleteAll: true });

      expect(result).toMatchObject({ deletedCount: 2, freedBytes: 12, errors: [] });
      expect(files.map(file => existsSync(dirname(file)))).toEqual([false, false]);
      expect(await getTempStorageInfo()).toMatchObject({ runCount: 0, sizeBytes: 0 });
    });

    it('should only report them on a dry run', async () => {
      const file = createFlatRunFile('2020-01-01', 8);

      const result = await cleanupOldTempFiles({ dryRun: true });

      expect(result).toMatchObject({ deletedCount: 1, freedBytes: 6 });
      expect(existsSync(file)).toBe(true);
    });

    // Creating a file symlink needs a privilege Windows CI may not grant
    it.skipIf(process.platform === 'win32')('should not follow a file link', async () => {
      const victim = join(tempRoot, 'victim.txt');
      writeFileSync(victim, 'precious');
      symlinkSync(victim, join(ensurePrivateTempDir('runs', '2020-01-01'), 'linked.jsonl'));

      const result = await cleanupOldTempFiles({ deleteAll: true });

      expect(result).toMatchObject({ deletedCount: 0, freedBytes: 0 });
      expect(readFileSync(victim, 'utf8')).toBe('precious');
    });
  });
});

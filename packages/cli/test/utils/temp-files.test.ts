/**
 * Tests for cleanup of vv's output files. Cleanup deletes recursively, so it
 * must stay inside the checked private temp folder whatever is planted there.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getTempFilename } from '@vibe-validate/core';
import { ensurePrivateTempDir, mkdirSyncReal, normalizedTmpdir, PrivateDirectoryError, privateTempRootPath } from '@vibe-validate/utils';
import { plantDirectoryLink, useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupOldTempFiles, getTempStorageInfo } from '../../src/utils/temp-files.js';

const STEP_RUN = '2020-01-01T10-00-00-000Z-abc12345';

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

/** A `<root>/steps/<date>/<run>/<step>/stdout.txt` as a validation writes it; returns the folder of the run */
function createStepOutput(root: string, run: string, ageDays = 8): string {
  const runDir = join(root, 'steps', '2020-01-01', run);
  mkdirSyncReal(join(runDir, 'Unit'), { recursive: true });
  writeFileSync(join(runDir, 'Unit', 'stdout.txt'), 'output');
  const modified = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(runDir, modified, modified);
  return runDir;
}

/** A run log as versions up to 0.20 wrote it; returns its path */
function createRunLog(name: string, ageDays = 8): string {
  const file = join(ensurePrivateTempDir(), name);
  writeFileSync(file, 'output');
  const modified = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(file, modified, modified);
  return file;
}

/** A pid that no process has: the one of a child that has ended. */
function endedPid(): number {
  return spawnSync(process.execPath, ['--version']).pid;
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-temp-files-'));
  useTempDirectory(vi, tempRoot);
  // Stubbed first, so vi.unstubAllEnvs() restores it
  vi.stubEnv('VV_TEMP_DIR', '');
  delete process.env.VV_TEMP_DIR;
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

  describe('the output of validations', () => {
    it('should delete an old one with its emptied date folder, and keep a recent one', async () => {
      const root = ensurePrivateTempDir();
      ensurePrivateTempDir('steps');
      const old = createStepOutput(root, '2020-01-01T10-00-00-000Z-abc12345');
      expect(await getTempStorageInfo()).toMatchObject({ runCount: 1, sizeBytes: 6 });

      expect(await cleanupOldTempFiles()).toMatchObject({ deletedCount: 1, freedBytes: 6, deletedPaths: [old], errors: [] });
      expect(existsSync(dirname(old))).toBe(false);

      const recent = createStepOutput(root, '2020-01-02T10-00-00-000Z-abc12345', 1);
      expect(await cleanupOldTempFiles()).toMatchObject({ deletedCount: 0 });
      expect(existsSync(recent)).toBe(true);
    });

    it('should keep that of a validation that is still going on, whatever its age', async () => {
      const root = ensurePrivateTempDir();
      ensurePrivateTempDir('steps');
      const running = createStepOutput(root, `2020-01-01T10-00-00-000Z-abc12345-pid${process.pid}`);
      const ended = createStepOutput(root, `2020-01-01T10-00-00-000Z-abc12345-pid${endedPid()}`);

      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedPaths: [ended], errors: [] });
      expect(await cleanupOldTempFiles()).toMatchObject({ deletedCount: 0 });
      expect(existsSync(running)).toBe(true);
    });

    it('should refuse a link planted at steps before it deletes anything', async () => {
      const outside = join(tempRoot, 'outside');
      const victim = createStepOutput(outside, STEP_RUN);
      const file = createRunFile(ensurePrivateTempDir('runs'));
      plantDirectoryLink(join(ensurePrivateTempDir(), 'steps'), join(outside, 'steps'));

      await expect(cleanupOldTempFiles({ deleteAll: true })).rejects.toBeInstanceOf(PrivateDirectoryError);
      expect([victim, file].map((path) => existsSync(path))).toEqual([true, true]);
    });
  });

  describe.each(['', 'chosen'])('run logs that earlier versions left in the private folder, with VV_TEMP_DIR "%s"', (chosen) => {
    const NAME = 'validation-2020-01-01T10-00-00-000Z.log';

    beforeEach(() => {
      if (chosen) vi.stubEnv('VV_TEMP_DIR', join(tempRoot, chosen));
    });

    it('should delete and count an old one, and keep a recent one', async () => {
      const old = createRunLog(NAME);
      const recent = createRunLog('validation-2020-01-02T10-00-00-000Z.log', 1);

      expect(await getTempStorageInfo()).toEqual({ runCount: 2, sizeBytes: 12 });
      expect(await cleanupOldTempFiles({ dryRun: true })).toMatchObject({ deletedPaths: [old], freedBytes: 6, errors: [] });
      expect(existsSync(old)).toBe(true);
      expect(await cleanupOldTempFiles()).toMatchObject({ deletedPaths: [old], freedBytes: 6, errors: [] });
      expect([old, recent].map((path) => existsSync(path))).toEqual([false, true]);
      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedPaths: [recent] });
    });

    it('should leave what has another name or kind', async () => {
      const others = [`my-${NAME}`, `${NAME}.txt`, 'validation-notes.log', 'validation-2020-01-01.log'].map((name) => createRunLog(name));
      const folder = join(ensurePrivateTempDir(), NAME);
      mkdirSyncReal(folder);

      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedPaths: [], errors: [] });
      expect([...others, folder].every((path) => existsSync(path))).toBe(true);
    });
  });

  describe('with VV_TEMP_DIR', () => {
    it("should clean only vv's own folders in it, and not the private folder", async () => {
      const chosen = join(tempRoot, 'chosen');
      vi.stubEnv('VV_TEMP_DIR', chosen);
      const own = join(chosen, 'vibe-validate');
      const ours = [dirname(createRunFile(join(own, 'runs'))), createStepOutput(own, STEP_RUN)];
      const theirs = [
        createRunFile(join(chosen, 'runs')),
        createStepOutput(chosen, STEP_RUN),
        createRunFile(join(own, 'other')),
        join(own, 'runs', 'notes.txt'),
        createRunFile(ensurePrivateTempDir('runs')),
      ];
      writeFileSync(join(own, 'runs', 'notes.txt'), 'mine');

      const result = await cleanupOldTempFiles({ deleteAll: true });

      expect(result.errors).toEqual([]);
      expect(result.deletedPaths).toEqual(ours);
      expect(theirs.map((path) => existsSync(path))).toEqual(theirs.map(() => true));
    });

    it.each([
      ['steps', (own: string, victim: string) => plantDirectoryLink(join(own, 'steps'), join(victim, 'steps'))],
      ['vibe-validate', (own: string, victim: string) => plantDirectoryLink(own, victim)],
    ])('should refuse a link at %s, and neither delete nor count what is behind it', async (name, plant) => {
      const chosen = join(tempRoot, 'chosen');
      vi.stubEnv('VV_TEMP_DIR', chosen);
      const own = join(chosen, 'vibe-validate');
      const victim = join(tempRoot, 'victim');
      const files = [createStepOutput(victim, STEP_RUN), join(victim, 'steps', '2020-01-01', 'tax.pdf')];
      writeFileSync(files[1] ?? '', 'precious');
      if (name === 'steps') files.push(createRunFile(join(own, 'runs')));
      else mkdirSyncReal(chosen);
      plant(own, victim);

      await expect(cleanupOldTempFiles({ deleteAll: true })).rejects.toThrow(`${name} is a link`);
      await expect(getTempStorageInfo()).rejects.toThrow(`${name} is a link`);
      expect(files.map((path) => existsSync(path))).toEqual(files.map(() => true));
    });

    it('should refuse a file in place of a folder', async () => {
      vi.stubEnv('VV_TEMP_DIR', tempRoot);
      const file = createRunFile(join(tempRoot, 'vibe-validate', 'runs'));
      writeFileSync(join(tempRoot, 'vibe-validate', 'steps'), '');

      await expect(cleanupOldTempFiles({ deleteAll: true })).rejects.toThrow('steps is not a directory');
      expect(existsSync(file)).toBe(true);
    });

    it('should clean in a folder that the user reaches through a link', async () => {
      const chosen = join(tempRoot, 'chosen');
      plantDirectoryLink(chosen, join(tempRoot, 'target'));
      vi.stubEnv('VV_TEMP_DIR', chosen);
      const run = createStepOutput(join(chosen, 'vibe-validate'), STEP_RUN);

      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedPaths: [run], errors: [] });
    });

    it('should create nothing where vv has written nothing', async () => {
      const chosen = join(tempRoot, 'chosen');
      vi.stubEnv('VV_TEMP_DIR', chosen);
      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedCount: 0, errors: [] });
      expect(existsSync(chosen)).toBe(false);
    });
  });

  describe.each(['the private folder', 'VV_TEMP_DIR'])('names in %s', (where) => {
    const date = '2020-01-01';
    let root: string;

    beforeEach(() => {
      if (where === 'VV_TEMP_DIR') vi.stubEnv('VV_TEMP_DIR', tempRoot);
      root = where === 'VV_TEMP_DIR' ? join(tempRoot, 'vibe-validate') : ensurePrivateTempDir();
      for (const base of ['runs', 'steps']) mkdirSyncReal(join(root, base, date), { recursive: true, mode: 0o700 });
      if (where !== 'VV_TEMP_DIR') ensurePrivateTempDir('runs');
    });

    const addFile = (path: string): string => {
      writeFileSync(join(root, path), 'output');
      return join(root, path);
    };
    const addFolder = (path: string): string => {
      mkdirSyncReal(join(root, path));
      return dirname(addFile(join(path, 'stdout.log')));
    };

    it('should delete and count every shape that a release of vv wrote', async () => {
      const hash = 'abc123def456';
      const written = [
        addFile(join('runs', date, getTempFilename(hash, 'log', 'stdout'))),
        addFile(join('runs', date, getTempFilename(hash, 'log', 'stderr'))),
        addFile(join('runs', date, getTempFilename('unknown', 'jsonl', 'combined'))),
        addFile(join('runs', date, getTempFilename('nogit-1700000000000', 'jsonl', 'combined'))),
        addFolder(join('runs', date, 'abc123-10-00-00')),
        addFile(join('steps', date, getTempFilename(hash, 'txt', 'Type Check!-stdout'))),
        addFile(join('steps', date, getTempFilename(hash, 'jsonl', 'Type Check!-combined'))),
        addFolder(join('steps', date, 'abc123-10-00-00-type-check-')),
        addFolder(join('steps', date, STEP_RUN)),
        addFolder(join('steps', date, '2020-01-01T10-00-00-000Z-unknown')),
      ];

      expect(await getTempStorageInfo()).toEqual({ runCount: written.length, sizeBytes: written.length * 'output'.length });
      const { deletedPaths, errors } = await cleanupOldTempFiles({ deleteAll: true });
      expect(errors).toEqual([]);
      expect(new Set(deletedPaths)).toEqual(new Set(written));
    });

    it('should neither delete nor count what has another name or kind', async () => {
      const others = [
        addFile(join('runs', date, 'notes.txt')),
        addFile(join('runs', date, 'abc123-10-00-00-notes.txt')),
        addFile(join('runs', date, 'my-abc123-10-00-00-stdout.log')),
        addFile(join('runs', date, 'abc123-10-00-00')),
        addFolder(join('runs', date, 'abc123-10-00-00-combined.jsonl')),
        addFolder(join('steps', date, 'mine')),
        addFolder(join('steps', date, `${STEP_RUN}-copy`)),
      ];

      expect(await getTempStorageInfo()).toEqual({ runCount: 0, sizeBytes: 0 });
      expect(await cleanupOldTempFiles({ deleteAll: true })).toMatchObject({ deletedPaths: [], errors: [] });
      expect(others.map((path) => existsSync(path))).toEqual(others.map(() => true));
    });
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

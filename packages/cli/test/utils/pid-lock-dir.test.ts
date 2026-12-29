/**
 * Tests for the lock directory, lock names and the metadata writes.
 *
 * The folder checks themselves are tested in packages/utils/test/private-temp.test.ts.
 */

import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { ensurePrivateTempDir, normalizedTmpdir, PrivateDirectoryError, privateTempRootPath } from '@vibe-validate/utils';
import { plantDirectoryLink, useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acquireLock,
  getLockDirectory,
  lockNameFor,
  type LockOptions,
} from '../../src/utils/pid-lock.js';

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof fs>('node:fs');
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});
const realFs = await vi.importActual<typeof fs>('node:fs');

const PROJECT_DIR = '/Users/test/my-project';
const isWindows = process.platform === 'win32';
const realPlatform = process.platform;

let tempRoot: string;
let releases: Array<() => Promise<void>>;

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function metaFileFor(scope: 'directory' | 'project', id: string): string {
  return join(getLockDirectory(), `${lockNameFor(scope, id)}.meta.json`);
}

/** Acquire a lock that must succeed; it is released after the test */
async function acquireHeld(treeHash: string, options?: LockOptions): Promise<string> {
  return acquireFor(PROJECT_DIR, treeHash, options);
}

/** @returns The file that says who holds the lock */
async function acquireFor(directory: string, treeHash: string, options: LockOptions = {}): Promise<string> {
  const result = await acquireLock(directory, treeHash, options);
  if (!result.acquired) throw new Error('the lock is held');
  releases.push(result.release);
  const { scope = 'directory', projectId = directory } = options;
  return metaFileFor(scope, projectId);
}

/** A lock whose details cannot be written is not taken: nothing could show later that it is ours. */
async function expectRefused(why: string): Promise<void> {
  await expect(acquireLock(PROJECT_DIR, 'hash')).rejects.toThrow(why);
  expect(fs.existsSync(join(getLockDirectory(), `${lockNameFor('directory', PROJECT_DIR)}.lock`))).toBe(false);
}

function readTreeHash(metaFile: string): string {
  return (JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { treeHash: string }).treeHash;
}

function leftoverTempFiles(): string[] {
  return fs.readdirSync(getLockDirectory()).filter(name => name.endsWith('.tmp'));
}

function silenceWarnings(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

function renameFailure(code: string): () => never {
  return () => {
    throw Object.assign(new Error(`${code}: rename refused`), { code });
  };
}

beforeEach(() => {
  releases = [];
  tempRoot = fs.mkdtempSync(join(normalizedTmpdir(), 'vv-lock-dir-'));
  useTempDirectory(vi, tempRoot);
});

afterEach(async () => {
  vi.mocked(fs.renameSync).mockImplementation(realFs.renameSync);
  vi.mocked(fs.writeFileSync).mockImplementation(realFs.writeFileSync);
  for (const release of releases) await release();
  stubPlatform(realPlatform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('getLockDirectory', () => {
  it('should be locks/ in the private temp folder', () => {
    expect(getLockDirectory()).toBe(join(privateTempRootPath(), 'locks'));
  });

  it('should refuse a link and write no lock through it', async () => {
    const target = plantDirectoryLink(join(ensurePrivateTempDir(), 'locks'), join(tempRoot, 'link-target'));

    await expect(acquireLock(PROJECT_DIR, 'hash')).rejects.toBeInstanceOf(PrivateDirectoryError);
    expect(fs.readdirSync(target)).toEqual([]);
  });
});

describe('lockNameFor', () => {
  it('should keep the existing name for each scope', () => {
    expect(lockNameFor('directory', '/Users/jeff/app')).toBe('dir-_Users_jeff_app.lock');
    expect(lockNameFor('directory', String.raw`C:\Users\jeff`)).toBe('dir-C-_Users_jeff.lock');
    expect(lockNameFor('directory', '/Users/my user/@app')).toBe('dir-_Users_my user_@app.lock');
    expect(lockNameFor('project', 'my-app_1.0')).toBe('project-my-app_1.0.lock');
  });

  it.each([
    ['directory', `/${'d'.repeat(300)}`],
    // Few characters, but a file name is limited in bytes
    ['directory', `/${'\u00E9'.repeat(130)}`],
    ['project', 'p'.repeat(300)],
  ] as const)('should shorten a long %s, and still tell two apart', async (scope, id) => {
    const metaFile = await acquireFor(PROJECT_DIR, 'hash', { scope: 'project', projectId: id });
    expect(readTreeHash(metaFile)).toBe('hash');
    const name = lockNameFor(scope, id);
    expect(name).toMatch(/^(dir|project)-[0-9a-f]{64}\.lock$/);
    expect(lockNameFor(scope, id)).toBe(name);
    expect(lockNameFor(scope, `${id}x`)).not.toBe(name);
  });

  it.each(['../../etc/passwd', 'a/b', String.raw`a\..\b`, '..', 'c:d', 'a\0b'])(
    'should keep project id %j as one name',
    async id => {
      const name = lockNameFor('project', id);
      expect(name).toMatch(/^project-[A-Za-z0-9._-]+\.lock$/);

      const metaFile = await acquireHeld('hash', { scope: 'project', projectId: id });
      expect(dirname(metaFile)).toBe(getLockDirectory());
      expect(basename(metaFile)).toBe(`${name}.meta.json`);
    },
  );
});

describe('lock metadata writes', () => {
  // Creating a file symlink needs a privilege Windows CI may not grant
  describe.skipIf(isWindows)('with a planted symlink', () => {
    let victim: string;

    beforeEach(() => {
      victim = join(tempRoot, 'victim.txt');
      fs.writeFileSync(victim, 'precious');
    });

    it('should replace a symlink at the metadata path, not write through it', async () => {
      const metaFile = metaFileFor('directory', PROJECT_DIR);
      fs.symlinkSync(victim, metaFile);

      await acquireHeld('new-hash');

      expect(fs.readFileSync(victim, 'utf8')).toBe('precious');
      expect(fs.lstatSync(metaFile).isSymbolicLink()).toBe(false);
      expect(readTreeHash(metaFile)).toBe('new-hash');
    });

    it('should not follow a symlink at the temp name', async () => {
      const planted: string[] = [];
      vi.mocked(fs.writeFileSync).mockImplementation((path, data, options) => {
        planted.push(String(path));
        fs.symlinkSync(victim, String(path));
        realFs.writeFileSync(path, data, options);
      });

      await expectRefused('EEXIST');

      expect(planted).toHaveLength(1);
      expect(planted[0]).toMatch(/[/\\][0-9a-f]{16}\.tmp$/);
      expect(fs.readFileSync(victim, 'utf8')).toBe('precious');
    });
  });

  it('should write metadata when the lock name is near the file name limit', async () => {
    const warn = silenceWarnings();
    // dir-<path>.lock.meta.json comes to 249 of the usual 255 characters
    const directory = `/${'d'.repeat(229)}`;

    const metaFile = await acquireFor(directory, 'hash');

    expect(basename(metaFile)).toHaveLength(249);
    expect(readTreeHash(metaFile)).toBe('hash');
    expect(warn).not.toHaveBeenCalled();
  });

  it('should leave no temp file behind', async () => {
    await acquireHeld('hash');

    expect(leftoverTempFiles()).toEqual([]);
  });

  describe('when another process holds the metadata file open on Windows', () => {
    let metaFile: string;

    beforeEach(() => {
      stubPlatform('win32');
      metaFile = metaFileFor('directory', PROJECT_DIR);
      fs.writeFileSync(metaFile, JSON.stringify({ treeHash: 'old-hash' }));
    });

    it.each(['EPERM', 'EBUSY'])('should retry %s until the file is free', async code => {
      const warn = silenceWarnings();
      vi.mocked(fs.renameSync)
        .mockImplementationOnce(renameFailure(code))
        .mockImplementationOnce(renameFailure(code));

      await acquireHeld('new-hash');

      expect(readTreeHash(metaFile)).toBe('new-hash');
      expect(warn).not.toHaveBeenCalled();
    });

    it('should give up after a second, and leave the lock free', async () => {
      vi.mocked(fs.renameSync).mockImplementation(renameFailure('EPERM'));

      const started = Date.now();
      await expectRefused('EPERM');

      // Lower bound has slack for timer rounding; the upper one only rules out an unbounded retry
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(leftoverTempFiles()).toEqual([]);
    });
  });

  it('should not retry a failed rename off Windows', async () => {
    stubPlatform('linux');
    const rename = vi.mocked(fs.renameSync);
    rename.mockClear();
    rename.mockImplementation(renameFailure('EPERM'));

    await expectRefused('EPERM');

    expect(rename).toHaveBeenCalledTimes(1);
  });
});

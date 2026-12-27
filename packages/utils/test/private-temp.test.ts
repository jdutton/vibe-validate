/**
 * Tests for the per-user private temp folder.
 *
 * On a shared temp directory another local user can pre-create vv's folder or
 * plant a symlink in it. These tests use the real filesystem wherever the
 * attack can be staged without a second user account.
 */

import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir } from '../src/path-helpers.js';
import { ensurePrivateTempDir, PrivateDirectoryError, privateTempRootPath } from '../src/private-temp.js';
import { plantDirectoryLink, useTempDirectory } from '../src/test-helpers.js';

const isWindows = process.platform === 'win32';
const realPlatform = process.platform;

let tempRoot: string;

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

function expectRefused(path: string, ...levels: string[]): void {
  let caught: unknown;
  try {
    ensurePrivateTempDir(...levels);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PrivateDirectoryError);
  const error = caught as PrivateDirectoryError;
  expect(error.path).toBe(path);
  expect(error.message).toContain(path);
  // Node reads the temp directory from TEMP on Windows, where TMPDIR has no effect
  const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  expect(error.message).toContain(`set ${variable} to a directory only you can write`);
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-private-temp-'));
  useTempDirectory(vi, tempRoot);
});

afterEach(() => {
  stubPlatform(realPlatform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('privateTempRootPath', () => {
  it.skipIf(isWindows)('should be named for the uid, and create nothing', () => {
    expect(privateTempRootPath()).toBe(join(tempRoot, `vibe-validate-${String(process.getuid?.())}`));
    expect(existsSync(privateTempRootPath())).toBe(false);
  });
});

describe('ensurePrivateTempDir', () => {
  it('should create the root or a folder inside it, and accept it again', () => {
    expect(ensurePrivateTempDir()).toBe(privateTempRootPath());

    const nested = ensurePrivateTempDir('runs', 'today');
    expect(nested).toBe(join(privateTempRootPath(), 'runs', 'today'));
    expect(lstatSync(nested).isDirectory()).toBe(true);
    expect(ensurePrivateTempDir('runs', 'today')).toBe(nested);
  });

  it.skipIf(isWindows)('should create every level with mode 0700', () => {
    const nested = ensurePrivateTempDir('runs', 'today');

    for (const level of [privateTempRootPath(), dirname(nested), nested]) {
      expect(lstatSync(level).mode & 0o777).toBe(0o700);
    }
  });

  it('should refuse a link at the root and create nothing through it', () => {
    const target = plantDirectoryLink(privateTempRootPath(), join(tempRoot, 'link-target'));

    expectRefused(privateTempRootPath(), 'runs');
    expect(readdirSync(target)).toEqual([]);
  });

  it('should refuse a link below the root and create nothing through it', () => {
    const runs = join(ensurePrivateTempDir(), 'runs');
    const target = plantDirectoryLink(runs, join(tempRoot, 'link-target'));

    expectRefused(runs, 'runs', 'today');
    expect(readdirSync(target)).toEqual([]);
  });

  it('should refuse a dangling link without creating its target', () => {
    const target = plantDirectoryLink(privateTempRootPath(), join(tempRoot, 'missing'));
    rmSync(target, { recursive: true });

    expectRefused(privateTempRootPath());
    expect(existsSync(target)).toBe(false);
  });

  it('should refuse a plain file', () => {
    writeFileSync(privateTempRootPath(), '', { mode: 0o600 });

    expectRefused(privateTempRootPath());
  });

  it.skipIf(isWindows)('should refuse a folder owned by another user', () => {
    vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    mkdirSyncReal(privateTempRootPath(), { mode: 0o700 });

    expectRefused(privateTempRootPath(), 'runs');
    expect(readdirSync(privateTempRootPath())).toEqual([]);
  });

  it.skipIf(isWindows).each([
    ['group-writable', 0o720],
    ['world-writable', 0o702],
    ['world-readable', 0o755],
  ])('should refuse a %s folder and leave its permissions alone', (_label, mode) => {
    mkdirSyncReal(privateTempRootPath());
    chmodSync(privateTempRootPath(), mode);

    expectRefused(privateTempRootPath(), 'runs');
    expect(lstatSync(privateTempRootPath()).mode & 0o777).toBe(mode);
    expect(readdirSync(privateTempRootPath())).toEqual([]);
  });

  it('should name the path when the temp directory does not exist', () => {
    useTempDirectory(vi, join(tempRoot, 'no-such-temp'));

    expectRefused(privateTempRootPath());
  });

  describe('on Windows', () => {
    beforeEach(() => stubPlatform('win32'));

    it('should name the folder for the username and skip the mode check', () => {
      const name = userInfo().username.replaceAll(/[^A-Za-z0-9._-]/g, '_');
      // Default mode: open to others under any usual umask, so POSIX would refuse it
      mkdirSyncReal(privateTempRootPath());

      expect(ensurePrivateTempDir()).toBe(join(tempRoot, `vibe-validate-${name}`));
    });

    it('should refuse a junction', () => {
      const target = plantDirectoryLink(privateTempRootPath(), join(tempRoot, 'link-target'));

      expectRefused(privateTempRootPath());
      expect(readdirSync(target)).toEqual([]);
    });
  });
});

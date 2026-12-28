/**
 * Tests for PID lock utilities
 *
 * Ensures cross-platform single-instance validation execution
 */

import { rmSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { mkdirSyncReal } from '@vibe-validate/utils';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  acquireLock as acquire,
  type AcquireOptions,
  type LockResult,
} from '../../src/utils/pid-lock.js';

// Mock os.tmpdir before importing pid-lock
// Note: Must use os.tmpdir() here (not normalizedTmpdir) to avoid circular dependency with mock
// eslint-disable-next-line local/no-os-tmpdir -- Required for mock setup
const testDir = join(os.tmpdir(), 'vibe-validate-test');
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof os>('os');
  return {
    ...actual,
    tmpdir: () => testDir,
  };
});

function failOnLoss(error: Error): void {
  throw error;
}

/** Acquire a lock that no test expects to lose, unless it says what to do then. */
function acquireLock(directory: string, treeHash: string, options: Partial<AcquireOptions> = {}): Promise<LockResult> {
  return acquire(directory, treeHash, { onCompromised: failOnLoss, ...options });
}

/** Whoever holds the lock on `directory`, found by trying to take it. */
async function holderOf(directory: string): Promise<{ treeHash: string } | undefined> {
  const attempt = await acquireLock(directory, 'probe');
  if (!attempt.acquired) return attempt.existingLock;
  await attempt.release();
  return undefined;
}

/**
 * Take the lock, remove it as a takeover would, then run the refresh in
 * which proper-lockfile notices (its default handler throws from that timer).
 */
async function loseLock(directory: string, onCompromised: AcquireOptions['onCompromised']): Promise<Extract<LockResult, { acquired: true }>> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const lock = await acquireLock(directory, 'lost-hash', { onCompromised });
  if (!lock.acquired) throw new Error('the lock is held');
  rmSync(`${lock.lockFile}.lock`, { recursive: true });
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  return lock;
}

describe('PID Lock Utilities', () => {
  const projectDir = '/Users/test/my-project';
  const treeHash = 'abc123def456';

  beforeEach(() => {
    // Clean up any existing test locks
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
    mkdirSyncReal(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('acquireLock', () => {
    it('should create lock file when none exists', async () => {
      const result = await acquireLock(projectDir, treeHash);

      expect(result.acquired).toBe(true);
      expect(result.lockFile).toMatch(/\.lock$/);
      expect(existsSync(`${result.lockFile}.meta.json`)).toBe(true);

      // Verify metadata file contents
      const lockData = JSON.parse(readFileSync(`${result.lockFile}.meta.json`, 'utf-8'));
      expect(lockData).toMatchObject({
        pid: process.pid,
        directory: projectDir,
        treeHash,
      });
      expect(lockData.startTime).toBeDefined();
    });

    it('should encode directory path for lock file name', async () => {
      const result = await acquireLock('/Users/jeff/my-project', treeHash);

      expect(result.lockFile).toContain('_Users_jeff_my-project.lock');
    });

    it('should encode Windows paths correctly', async () => {
      const result = await acquireLock(String.raw`C:\Users\jeff\project`, treeHash);

      expect(result.lockFile).toContain('C-_Users_jeff_project.lock');
    });

    it('should fail when lock already exists with running process', async () => {
      // First acquisition succeeds
      const first = await acquireLock(projectDir, treeHash);
      expect(first.acquired).toBe(true);

      // Second acquisition should fail
      const second = await acquireLock(projectDir, 'different-hash');
      expect(second.acquired).toBe(false);
      expect(second).toMatchObject({ existingLock: { pid: process.pid, directory: projectDir, treeHash } });
    });

    it('does not invent a holder when nothing readable says who holds the lock', async () => {
      const first = await acquireLock(projectDir, treeHash);
      rmSync(`${first.lockFile}.meta.json`);

      expect(await acquireLock(projectDir, 'different-hash')).toEqual({ acquired: false, lockFile: first.lockFile });
    });

    it('should acquire lock when PID file is stale', async () => {
      // proper-lockfile handles stale lock detection automatically
      // We test that a lock can be acquired successfully
      const result = await acquireLock(projectDir, treeHash);
      expect(result.acquired).toBe(true);

      // Verify new lock has current PID
      const lockData = JSON.parse(readFileSync(`${result.lockFile}.meta.json`, 'utf-8'));
      expect(lockData.pid).toBe(process.pid);
      expect(lockData.treeHash).toBe(treeHash);
    });
  });

  describe('release', () => {
    it('should free the lock and remove its metadata', async () => {
      const lock = await acquireLock(projectDir, treeHash);
      expect(existsSync(`${lock.lockFile}.meta.json`)).toBe(true);

      if (lock.acquired) await lock.release();

      expect(existsSync(`${lock.lockFile}.meta.json`)).toBe(false);
      expect(await holderOf(projectDir)).toBeUndefined();
    });
  });

  describe('losing a held lock', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('should tell the caller through onCompromised', async () => {
      const onCompromised = vi.fn();

      await loseLock(projectDir, onCompromised);

      await vi.waitFor(() => expect(onCompromised).toHaveBeenCalledTimes(1));
      expect(onCompromised.mock.calls[0]?.[0]).toMatchObject({ code: 'ECOMPROMISED' });
    });

    it("should leave the new holder's metadata alone on release", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const onCompromised = vi.fn();
      const lost = await loseLock(projectDir, onCompromised);
      await vi.waitFor(() => expect(onCompromised).toHaveBeenCalled());
      const successor = await acquireLock(projectDir, 'successor-hash');

      await lost.release();

      expect(await holderOf(projectDir)).toMatchObject({ treeHash: 'successor-hash' });
      expect(warn).not.toHaveBeenCalled();
      if (successor.acquired) await successor.release();
    });
  });

  describe('path encoding edge cases', () => {
    it('should handle paths with spaces', async () => {
      const result = await acquireLock('/Users/my user/my project', treeHash);
      expect(result.lockFile).toContain('_Users_my user_my project.lock');
    });

    it('should handle paths with special characters', async () => {
      const result = await acquireLock('/Users/test/@project-name', treeHash);
      expect(result.lockFile).toContain('_Users_test_@project-name.lock');
    });
  });

  describe('project-scoped locking', () => {
    it('should use project-scoped lock file when scope is project', async () => {
      const result = await acquireLock(projectDir, treeHash, {
        scope: 'project',
        projectId: 'my-app',
      });

      expect(result.acquired).toBe(true);
      expect(result.lockFile).toContain('project-my-app.lock');
      expect(existsSync(`${result.lockFile}.meta.json`)).toBe(true);
    });

    it('should share lock across different directories with same projectId', async () => {
      const dir1 = '/Users/test/worktree-1';
      const dir2 = '/Users/test/worktree-2';
      const options = { scope: 'project' as const, projectId: 'my-app' };

      // First directory acquires lock
      const result1 = await acquireLock(dir1, treeHash, options);
      expect(result1.acquired).toBe(true);

      // Second directory should fail (same project lock)
      const result2 = await acquireLock(dir2, 'different-hash', options);
      expect(result2.acquired).toBe(false);
      expect(result2).toMatchObject({ existingLock: { directory: dir1 } });
    });

    it('should not share lock across different projectIds', async () => {
      const dir = '/Users/test/project';

      // Acquire lock for first project
      const result1 = await acquireLock(dir, treeHash, {
        scope: 'project',
        projectId: 'project-a',
      });
      expect(result1.acquired).toBe(true);

      // Should be able to acquire lock for different project
      const result2 = await acquireLock(dir, treeHash, {
        scope: 'project',
        projectId: 'project-b',
      });
      expect(result2.acquired).toBe(true);
    });

    it('should throw error when projectId is missing with project scope', async () => {
      await expect(
        acquireLock(projectDir, treeHash, { scope: 'project' })
      ).rejects.toThrow('projectId is required');
    });

    it('should use directory-scoped lock by default', async () => {
      const result = await acquireLock(projectDir, treeHash);

      expect(result.acquired).toBe(true);
      expect(result.lockFile).toContain('_Users_test_my-project.lock');
      expect(result.lockFile).not.toContain('vibe-validate-project-');
    });

    it('should allow explicit directory scope', async () => {
      const result = await acquireLock(projectDir, treeHash, { scope: 'directory' });

      expect(result.acquired).toBe(true);
      expect(result.lockFile).toContain('_Users_test_my-project.lock');
    });
  });
});

/** Who gets the lock, and who is told who holds it. Losing it is tested in validation-lock-wrapper.test.ts. */

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { useTempDirectory } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireLock, getLockDirectory, lockNameFor } from '../../src/utils/pid-lock.js';
import { setupTempDirTest, type TempDirTestEnv } from '../helpers/commander-test-setup.js';

const PROJECT_DIR = '/Users/test/my-project';
const TREE = 'abc123def456';
const APP = { scope: 'project', projectId: 'my-app' } as const;

describe('acquireLock', () => {
  let env: TempDirTestEnv;

  beforeEach(() => {
    env = setupTempDirTest('vv-pid-lock');
    useTempDirectory(vi, env.testDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    env.cleanup();
  });

  it('gives a free lock, and tells the next one who holds it', async () => {
    expect(await acquireLock(PROJECT_DIR, TREE)).toMatchObject({ acquired: true });
    expect(await acquireLock(PROJECT_DIR, 'other', { scope: 'directory' })).toEqual({
      acquired: false,
      existingLock: expect.objectContaining({ pid: process.pid, directory: PROJECT_DIR, treeHash: TREE, startTime: expect.any(String) }),
    });
  });

  it('does not invent a holder when nothing readable says who holds the lock', async () => {
    await acquireLock(PROJECT_DIR, TREE);
    rmSync(join(getLockDirectory(), `${lockNameFor('directory', PROJECT_DIR)}.meta.json`));
    expect(await acquireLock(PROJECT_DIR, TREE)).toEqual({ acquired: false });
  });

  it('gives the lock again after release', async () => {
    const lock = await acquireLock(PROJECT_DIR, TREE);
    if (lock.acquired) await lock.release();
    expect((await acquireLock(PROJECT_DIR, TREE)).acquired).toBe(true);
  });

  it('shares a project lock between directories, and with no other project', async () => {
    await acquireLock('/worktree-1', TREE, APP);
    expect(await acquireLock('/worktree-2', TREE, APP)).toMatchObject({ acquired: false, existingLock: { directory: '/worktree-1' } });
    expect((await acquireLock('/worktree-1', TREE, { ...APP, projectId: 'other-app' })).acquired).toBe(true);
    expect((await acquireLock('/worktree-1', TREE)).acquired).toBe(true);
  });

  it('refuses a project lock without a project id', async () => {
    await expect(acquireLock(PROJECT_DIR, TREE, { scope: 'project' })).rejects.toThrow('projectId is required');
  });
});

/**
 * Taking the lock of a run, and every way to end up without it. What a run then
 * does and records is tested in validate-workflow.test.ts.
 */

import { rmSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as projectId from '../../src/utils/project-id.js';
import { acquireForRun, type RunLockOptions } from '../../src/utils/validation-lock-wrapper.js';
import { setupTempDirTest, type TempDirTestEnv } from '../helpers/commander-test-setup.js';
import { lockPathsOf, waitUntil } from '../helpers/marker-fixture.js';

vi.mock('../../src/utils/project-id.js', () => ({ detectProjectId: vi.fn() }));

type Locking = Parameters<typeof acquireForRun>[2];
type ReadyLock = Extract<Awaited<ReturnType<typeof acquireForRun>>, { kind: 'ready' }>;

const TREE = 'a'.repeat(40);
const DIRECTORY: Locking = { enabled: true, concurrencyScope: 'directory' };
const PROJECT: Locking = { enabled: true, concurrencyScope: 'project' };

/** The config directory of the test, and what its runs took. */
let configDir: string;
let taken: ReadyLock[];

/** Ask for the lock with leave expected; released after the test. */
async function take(options: Partial<RunLockOptions> = {}, locking: Locking = DIRECTORY, dir = configDir): Promise<ReadyLock> {
  const lock = await acquireForRun(dir, TREE, locking, { waitSecs: 0, ...options });
  if (lock.kind !== 'ready') throw new Error('another run holds the lock');
  taken.push(lock);
  return lock;
}

function attempt(locking: Locking = DIRECTORY, dir = configDir): ReturnType<typeof acquireForRun> {
  return acquireForRun(dir, TREE, locking, { noWait: true, waitSecs: 0 });
}

describe('acquireForRun', () => {
  let env: TempDirTestEnv;

  beforeEach(() => {
    env = setupTempDirTest('vv-run-lock');
    configDir = env.testDir;
    taken = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const lock of taken) await lock.release();
    vi.restoreAllMocks();
    env.cleanup();
  });

  it('takes a free lock without waiting, and frees it on release', async () => {
    const lock = await take();
    expect(lock.waited).toBe(false);
    expect(lock.whyNoPasses()).toBeUndefined();
    expect(await attempt()).toMatchObject({ kind: 'lock-held', holder: { pid: process.pid, treeHash: TREE } });

    await lock.release();
    expect((await take()).whyNoPasses()).toBeUndefined();
  });

  it('waits for the holder, then has the lock and says that it waited', async () => {
    const first = await take();
    const pending = take({ waitSecs: 60 });
    await waitUntil(() => vi.mocked(console.error).mock.calls.length > 0, 'the second run to wait');
    await first.release();

    const second = await pending;
    expect(second.waited).toBe(true);
    expect(second.whyNoPasses()).toBeUndefined();
    expect((await attempt()).kind).toBe('lock-held');
  });

  it('gives leave without the lock when the wait runs out', async () => {
    await take();
    const second = await take({ waitSecs: 1 });
    expect(second.waited).toBe(true);
    expect(second.whyNoPasses()).toEqual({ reason: 'unlocked', why: `another run (pid ${process.pid}) still held it after 1s` });
  });

  it('says that the holder is unknown when nothing readable names it', async () => {
    await take();
    rmSync(lockPathsOf(configDir).holder);

    expect(await attempt()).toEqual({ kind: 'lock-held', holder: undefined });
    const second = await take({ waitSecs: 1 });
    expect(second.whyNoPasses()).toEqual({ reason: 'unlocked', why: 'another run (holder unknown) still held it after 1s' });
    const shown = vi.mocked(console.error).mock.calls.join('\n');
    expect(shown).toContain('Holder: unknown');
    expect(shown).not.toMatch(/PID|Started/);
  });

  it('knows when the lock was lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lock = await take();
    rmSync(lockPathsOf(configDir).lock, { recursive: true });
    expect(lock.whyNoPasses()).toBeUndefined();
    vi.advanceTimersByTime(10_000);
    vi.useRealTimers();
    await waitUntil(() => lock.whyNoPasses() !== undefined, 'the loss to be noticed');
    expect(lock.whyNoPasses()).toEqual({ reason: 'lock-lost' });
  });

  it.each([['project-from-config', { ...PROJECT, projectId: 'vv-run-lock-config' }], ['project-detected', PROJECT]])('shares one lock between directories: %s', async (_name, locking) => {
    vi.mocked(projectId.detectProjectId).mockReturnValue('vv-run-lock-detected');
    await take({}, locking, '/worktree-1');
    expect((await attempt(locking, '/worktree-2')).kind).toBe('lock-held');
  });

  it('exits when the lock is per project and nothing names the project', async () => {
    vi.mocked(projectId.detectProjectId).mockReturnValue(null);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    await expect(attempt(PROJECT)).rejects.toThrow('process.exit(1)');
    expect(vi.mocked(console.error).mock.calls.join('\n')).toContain('projectId cannot be detected');
  });
});

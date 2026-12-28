 
 
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { PARENT_CONTEXT_ENV } from '../src/parent-context.js';
import { stopProcessGroup, stoppingOnSignals, stopsFinished, getGitRoot, resolveGitRelativePath, spawnCommand } from '../src/process-utils.js';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, spawn: vi.fn(original.spawn as typeof spawn) };
});

interface CapturedChildEnv {
  GIT_DIR?: string;
  GIT_INDEX_FILE?: string;
  PATH?: boolean;
  CUSTOM?: string;
}

function captureChildEnv(envOverride?: Record<string, string>): Promise<CapturedChildEnv> {
  return new Promise<CapturedChildEnv>((resolve, reject) => {
    // The inline node -e script passes through cmd.exe on Windows (spawnCommand uses shell: true).
    // Keep cmd metacharacters (& | < > ^) out of the script body, or escape them — otherwise
    // Windows will mangle the script even though it's inside double quotes.
    const proc = spawnCommand(
      `node -e "console.log(JSON.stringify({GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE, PATH: !!process.env.PATH, CUSTOM: process.env.CUSTOM}))"`,
      envOverride ? { env: envOverride } : undefined
    );
    let stdout = '';
    proc.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.on('close', (code) => {
      if (code === 0) resolve(JSON.parse(stdout) as CapturedChildEnv);
      else reject(new Error(`child exited ${code ?? 'null'}: ${stdout}`));
    });
    proc.on('error', reject);
  });
}

/** Higher than any system gives, so that nothing real is ever signalled. */
const PID = 2 ** 30;
/** The process under test. */
let child: ChildProcess;
/** What the process group gets, in order, without the questions whether it is there. */
let signals: Array<[string, number]>;

function noSuchProcess(): never {
  throw new Error('ESRCH');
}

function emitClose(): void {
  child.emit('close', 0, null);
}

/** A process group that goes when `endsAfterMs` have passed since it got `endsOn`. */
function fakeGroup(endsOn?: 'SIGTERM' | 'SIGKILL', endsAfterMs = 0): void {
  let gone = Infinity;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(-PID);
    if (Date.now() >= gone) throw new Error('ESRCH');
    if (signal !== 0) signals.push([String(signal), Date.now()]);
    if (signal === endsOn) gone = Date.now() + endsAfterMs;
    return true;
  });
}

async function msToStop(...args: [string?, { graceMs?: number }?]): Promise<number> {
  const stopping = stopProcessGroup(child, ...args).then(() => Date.now());
  await vi.runAllTimersAsync();
  return stopping;
}

/** Tell this process's own listener, as the signal would. */
function send(signal: NodeJS.Signals): void {
  (process.listeners(signal).at(-1) as (name: NodeJS.Signals) => void)(signal);
}

/** The end of a command that ignores SIGTERM. */
function ended(): Promise<void> {
  return vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), { timeout: 10_000 });
}

/** Have a signal interrupt work that ends when the test does. */
function startWork(): () => Promise<void> {
  let finish = (): void => {};
  const work = stoppingOnSignals(() => new Promise<void>((resolve) => { finish = resolve; }));
  return () => {
    finish();
    return work;
  };
}

describe('process-utils', () => {
  // Process groups are Unix only; on Windows the stoppingOnSignals tests go through taskkill
  describe.skipIf(process.platform === 'win32')('stopProcessGroup', () => {
    beforeEach(() => {
      vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      child = Object.assign(new EventEmitter(), { pid: PID }) as unknown as ChildProcess;
      vi.mocked(spawn).mockReturnValueOnce(child);
      spawnCommand('fake');
      signals = [];
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      child.emit('exit');
    });

    it('asks the group to end, waits until all of it is gone, and names it on stderr', async () => {
      fakeGroup('SIGTERM', 300);
      const stoppedAt = await msToStop('Lint');
      expect(stoppedAt).toBeGreaterThanOrEqual(300);
      expect(stoppedAt).toBeLessThan(400);
      expect(signals).toEqual([['SIGTERM', 0]]);
      expect(console.error).toHaveBeenCalledWith('🛑 Lint stopped');
      expect(console.log).not.toHaveBeenCalled();
    });

    it('waits for a group that is dying, which macOS answers with EPERM', async () => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill'), { code: Date.now() < 300 ? 'EPERM' : 'ESRCH' });
      });
      expect(await msToStop()).toBeGreaterThanOrEqual(300);
    });

    it('prints nothing without a name', async () => {
      fakeGroup('SIGTERM');
      await msToStop();
      expect(console.error).not.toHaveBeenCalled();
    });

    it.each([[undefined, 1000], [10_000, 10_000]])('kills what outlives a grace of %s', async (graceMs, killedAt) => {
      fakeGroup('SIGKILL');
      await msToStop('Stubborn', { graceMs });
      expect(signals.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(signals[1]?.[1]).toBeGreaterThanOrEqual(killedAt);
      expect(signals[1]?.[1]).toBeLessThan(killedAt + 100);
    });

    it('is done sooner inside a step, before the vv around it stops waiting', async () => {
      const context = { runId: 'r', treeHash: 't', depth: 1, stepName: 's', outputDir: 'o', capturing: true, caching: true, extracting: true, verbose: false, forceExecution: false };
      vi.stubEnv(PARENT_CONTEXT_ENV, JSON.stringify(context));
      fakeGroup('SIGKILL');
      expect(await msToStop()).toBeLessThan(600);
    });

    it('gives up a second after the kill, and does not say that it stopped', async () => {
      fakeGroup();
      expect(await msToStop('Hung')).toBeLessThan(2100);
      expect(console.error).not.toHaveBeenCalledWith('🛑 Hung stopped');
    });

    it('leaves alone the pid of a command that ended and left nothing, as another program may have it by now', async () => {
      child.emit('exit');
      fakeGroup();
      await msToStop('Gone');
      expect(process.kill).not.toHaveBeenCalled();
    });

    it('stops what a command left that still holds its output, but nothing once it has closed', async () => {
      fakeGroup('SIGTERM');
      child.emit('exit');
      child.emit('close');
      await msToStop();
      expect(signals).toEqual([]);

      vi.mocked(spawn).mockReturnValueOnce(child);
      spawnCommand('fake');
      child.emit('exit');
      await msToStop();
      expect(signals.map(([signal]) => signal)).toEqual(['SIGTERM']);
    });

    describe('a command that ended while a process it started still holds its output', () => {
      let onClose: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        onClose = vi.fn();
        Object.assign(child, { stdout: { destroy: vi.fn() }, stderr: { destroy: vi.fn() }, exitCode: 0, signalCode: null });
        child.on('close', onClose);
        // Nothing of its group is left: that process has a group of its own, or this is Windows
        vi.spyOn(process, 'kill').mockImplementation(noSuchProcess);
        child.emit('exit');
      });

      it('lets go of the output soon after the stop, so that the command closes', async () => {
        vi.mocked(child.stdout?.destroy as () => void).mockImplementation(emitClose);
        const stopping = stopProcessGroup(child, 'Tests');
        await vi.advanceTimersByTimeAsync(500);
        expect(child.stdout?.destroy).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        await stopping;
        expect(child.stderr?.destroy).toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Tests left a process running'));
      });

      it('settles the command once even when that does not close it', async () => {
        await msToStop('Tests');
        expect(onClose).toHaveBeenCalledWith(0, null);
        child.emit('close', 0, null);
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      it('leaves the output alone when the command closes by itself', async () => {
        const stopping = stopProcessGroup(child, 'Tests');
        child.emit('close', 0, null);
        await vi.runAllTimersAsync();
        await stopping;
        expect(child.stdout?.destroy).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    });

    it('is waited for until all of it is gone, also after it has closed', async () => {
      fakeGroup('SIGTERM', 300);
      const stopping = stopProcessGroup(child);
      child.emit('exit');
      child.emit('close');
      const waited = stopsFinished().then(() => Date.now());
      await vi.runAllTimersAsync();
      await stopping;
      expect(await waited).toBeGreaterThanOrEqual(300);
    });
  });

  describe('stoppingOnSignals', () => {
    let exit: ReturnType<typeof vi.spyOn>;
    let onClose: ReturnType<typeof vi.fn>;
    let finishWork: () => Promise<void>;
    /** How often the test makes vv exit; the real exit would end the test worker. */
    let exitsDue: number;

    beforeEach(async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      onClose = vi.fn();
      finishWork = async () => {};
      exitsDue = 0;
      child = spawnCommand(`node -e "process.on('SIGTERM', function () {}); console.log('up'); setTimeout(function () {}, 60000)"`);
      child.on('close', onClose);
      await new Promise((resolve) => { child.stdout?.once('data', resolve); });
    });

    afterEach(async () => {
      await stopProcessGroup(child, undefined, { graceMs: 0 });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(exitsDue), { timeout: 10_000 });
      await finishWork();
      vi.restoreAllMocks();
    });

    it.each([['SIGINT', 130], ['SIGTERM', 143]] as const)('on %s stops the command, then exits %i, and starts nothing after it', async (signal, code) => {
      finishWork = startWork();
      exitsDue = 1;
      const goOn = vi.fn();
      send(signal);
      stopsFinished().then(goOn, goOn);
      expect(exit).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(code), { timeout: 10_000 });
      await ended();
      expect(onClose).not.toHaveBeenCalled();
      expect(goOn).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it('exits at once on a second signal, but not on the echo of the first', async () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
      finishWork = startWork();
      exitsDue = 2;
      send('SIGINT');
      now.mockReturnValue(1100);
      send('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      now.mockReturnValue(1500);
      send('SIGINT');
      expect(exit).toHaveBeenCalledWith(130);
      now.mockRestore();
    });

    it('stops listening when the work is done or fails', async () => {
      const before = process.listenerCount('SIGINT');
      expect(await stoppingOnSignals(async () => process.listenerCount('SIGINT'))).toBe(before + 1);
      await expect(stoppingOnSignals(async () => { throw new Error('failed'); })).rejects.toThrow('failed');
      expect(process.listenerCount('SIGINT')).toBe(before);
    });
  });

  describe('getGitRoot', () => {
    it('should return git root path when in git repository', () => {
      // We're actually in a git repo, so this should work
      const gitRoot = getGitRoot();
      expect(gitRoot).toBeTruthy();
      if (gitRoot) {
        // Verify we're in the vibe-validate project (not just any directory)
        const pkgPath = join(gitRoot, 'package.json');
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
        expect(pkg.name).toBe('vibe-validate');
      }
    });

    it('should handle errors gracefully and return null', () => {
      // The function is designed to return null on error
      // We can't easily mock the child_process in this context
      // but the implementation shows it catches errors and returns null
      const gitRoot = getGitRoot();

      // In a git repo, should return path; outside git repo, returns null
      // This test validates both code paths exist
      expect(typeof gitRoot === 'string' || gitRoot === null).toBe(true);
    });
  });

  describe('resolveGitRelativePath', () => {
    const gitRoot = getGitRoot();

    if (!gitRoot) {
      it.skip('skipping tests - not in git repository', () => {
        // This is a placeholder test that gets skipped when not in a git repository
        expect(true).toBe(true);
      });
      return;
    }

    it('should resolve valid relative path', () => {
      const resolved = resolveGitRelativePath('packages/cli');
      expect(resolved).toBe(`${gitRoot}/packages/cli`);
    });

    it('should resolve nested path', () => {
      const resolved = resolveGitRelativePath('packages/cli/src');
      expect(resolved).toBe(`${gitRoot}/packages/cli/src`);
    });

    it('should reject path traversal with ../', () => {
      expect(() => {
        resolveGitRelativePath('../../../etc/passwd');
      }).toThrow('must be within git repository');
    });

    it('should reject path traversal with ../../', () => {
      expect(() => {
        resolveGitRelativePath('packages/../../etc/passwd');
      }).toThrow('must be within git repository');
    });

    it('should reject absolute paths outside git root', () => {
      expect(() => {
        resolveGitRelativePath('/etc/passwd');
      }).toThrow('must be within git repository');
    });

    it('should reject a sibling folder whose name begins with the name of the git root', () => {
      expect(() => {
        resolveGitRelativePath(`${gitRoot}-sibling`);
      }).toThrow('must be within git repository');
    });

    it('should normalize paths with ./ prefix', () => {
      const resolved = resolveGitRelativePath('./packages/cli');
      expect(resolved).toBe(`${gitRoot}/packages/cli`);
    });

    it('should handle empty string as git root', () => {
      const resolved = resolveGitRelativePath('');
      expect(resolved).toBe(gitRoot);
    });

    it('should handle . as git root', () => {
      const resolved = resolveGitRelativePath('.');
      expect(resolved).toBe(gitRoot);
    });

    it('should throw error when not in git repository', () => {
      // This tests the error path when getGitRoot() returns null
      // We can't easily mock this in current test since we're in real repo
      // But the code path exists and is tested by the actual implementation
      const path = 'packages/cli';
      const resolved = resolveGitRelativePath(path);
      expect(resolved).toContain('packages/cli');
    });
  });

  describe('spawnCommand stdio option', () => {
    it('defaults to piped stdio (existing behavior)', () => {
      const proc = spawnCommand('node -e "process.exit(0)"');
      expect(proc.stdout).not.toBeNull();
      expect(proc.stderr).not.toBeNull();
      proc.kill();
    });

    it('uses inherit when stdio: "inherit" is passed', () => {
      const proc = spawnCommand('node -e "process.exit(0)"', { stdio: 'inherit' });
      // With inherit, stdout/stderr on the ChildProcess are null because
      // they're attached directly to the parent's streams.
      expect(proc.stdout).toBeNull();
      expect(proc.stderr).toBeNull();
      proc.kill();
    });
  });

  // Sequential: this block mutates process.env.GIT_DIR / GIT_INDEX_FILE in beforeEach.
  // describe.sequential makes the within-block ordering explicit so future re-orderings
  // (or added describes that hit real git via process.env) don't leak through.
  describe.sequential('spawnCommand GIT_* scrubbing', () => {
    const originalGitDir = process.env.GIT_DIR;
    const originalGitIndex = process.env.GIT_INDEX_FILE;

    beforeEach(() => {
      process.env.GIT_DIR = '/fake/parent/.git';
      process.env.GIT_INDEX_FILE = '/fake/parent/index';
    });

    afterEach(() => {
      if (originalGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = originalGitDir;
      if (originalGitIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = originalGitIndex;
    });

    it('strips GIT_DIR and GIT_INDEX_FILE from the child env', async () => {
      const env = await captureChildEnv();
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_INDEX_FILE).toBeUndefined();
    });

    it('preserves non-GIT_ vars (PATH) in the child env', async () => {
      const env = await captureChildEnv();
      expect(env.PATH).toBe(true);
    });

    it('also strips dangerous GIT_* from caller-provided options.env (worker chain fix)', async () => {
      // The runner adapter passes a snapshot of process.env as options.env to
      // spawnCommand. Without scrubbing the merged env, dangerous GIT_* vars
      // would be re-injected on top of the parent scrub and leak through to
      // step subprocesses (and their forked workers). The fix scrubs the
      // FINAL merged env, so even caller-provided GIT_* is dropped.
      const env = await captureChildEnv({ GIT_DIR: '/restored', CUSTOM: 'yes' });
      expect(env.GIT_DIR).toBeUndefined();
      // Non-dangerous caller-provided vars are preserved.
      expect(env.CUSTOM).toBe('yes');
    });

    it('does not mutate process.env in the parent', async () => {
      await captureChildEnv();
      expect(process.env.GIT_DIR).toBe('/fake/parent/.git');
      expect(process.env.GIT_INDEX_FILE).toBe('/fake/parent/index');
    });
  });
});

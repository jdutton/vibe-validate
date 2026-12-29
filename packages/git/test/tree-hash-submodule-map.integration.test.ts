/**
 * The tree hash's submodule map is complete or explicitly `unknown`, never a
 * silent subset (spec 2.2). vv caches verdicts per tree hash, so a map that
 * drops a submodule keys two different trees the same and replays a pass for a
 * tree nobody validated.
 *
 * Real repositories throughout: every behaviour here depends on what git
 * itself does with gitlinks, `.gitmodules` and the temporary index.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stripGitEnv } from '../src/git-env.js';
import * as gitExecutor from '../src/git-executor.js';
import { getGitTreeHash } from '../src/tree-hash.js';

// Call-through spy, so the spawn count of a real hash can be read.
vi.mock('../src/git-executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof gitExecutor>();
  return { ...actual, executeGitCommand: vi.fn(actual.executeGitCommand) };
});

const { executeGitCommand } = gitExecutor;

const SUBMODULE_TIMEOUT_MS = 120_000;

let tempRoot: string;
let originalCwd: string;
let savedGitEnv: Record<string, string>;

/** Run git for fixture setup, never against a repository an outer hook exported. */
function git(cwd: string, ...args: string[]): string {
  return executeGitCommand(
    ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args],
    { cwd, scrubGitEnv: true, suppressStderr: true },
  ).stdout;
}

/** A fresh repository under the test's temp root, with one commit holding `files`. */
function createRepo(name: string, files: Record<string, string> = { 'file.txt': `${name}\n` }): string {
  const dir = join(tempRoot, name);
  mkdirSyncReal(dir, { recursive: true });
  git(dir, 'init', '-q');
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  git(dir, 'add', '--all');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Outer repository with submodule `b`, which has its own submodule `c` (`b/c`). */
function createNestedFixture(): string {
  const leaf = createRepo('leaf', { 'c.txt': 'c\n' });
  const middle = createRepo('middle', { 'b.txt': 'b\n' });
  git(middle, 'submodule', 'add', '-q', leaf, 'c');
  git(middle, 'commit', '-q', '-m', 'add c');
  const outer = createRepo('outer');
  git(outer, 'submodule', 'add', '-q', middle, 'b');
  git(outer, 'submodule', 'update', '--init', '--recursive', '-q');
  git(outer, 'commit', '-q', '-m', 'add b');
  return outer;
}

/** Outer repository with one initialized submodule `b`. */
function createSingleSubmoduleFixture(): string {
  const sub = createRepo('sub', { 's.txt': 's\n' });
  const outer = createRepo('outer');
  git(outer, 'submodule', 'add', '-q', sub, 'b');
  git(outer, 'commit', '-q', '-m', 'add b');
  return outer;
}

async function hashIn(dir: string): ReturnType<typeof getGitTreeHash> {
  process.chdir(dir);
  return getGitTreeHash();
}

beforeEach(() => {
  originalCwd = process.cwd();
  tempRoot = mkdtempSync(join(normalizedTmpdir(), 'vv-submodule-map-'));
  // An outer hook's GIT_DIR would point every ambient hash at another repository.
  const kept = stripGitEnv(process.env);
  savedGitEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !(key in kept)) {
      savedGitEnv[key] = value;
      delete process.env[key];
    }
  }
  vi.mocked(executeGitCommand).mockClear();
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE']) delete process.env[key];
  Object.assign(process.env, savedGitEnv);
  rmSync(tempRoot, { recursive: true, force: true });
});

/** Submodule `b` with its folder still filled, which git calls uninitialized all the same. */
function createUnregisteredFixture(): string {
  const outer = createSingleSubmoduleFixture();
  git(outer, 'config', '--remove-section', 'submodule.b');
  expect(git(outer, 'submodule', 'status')).toMatch(/^-/);
  return outer;
}

describe('tree hash submodule map', () => {
  it('embedded repo staged by git add --all with no .gitmodules makes the map unknown', async () => {
    const outer = createRepo('outer');
    createRepo(join('outer', 'emb'), { 'inner.txt': 'inner\n' });

    // The gitlink exists only in the temporary index: the real index reads clean,
    // so a check against it would wrongly report no submodules.
    expect(git(outer, 'ls-files', '--stage')).not.toContain('160000');
    expect(executeGitCommand(['submodule', 'status'], { cwd: outer, scrubGitEnv: true, ignoreErrors: true }).exitCode).toBe(0);

    const result = await hashIn(outer);

    expect(result.submodules).toBe('unknown');
    expect(result.submoduleUnknownCause).toContain('emb');
    expect(result.submoduleHashes).toBeUndefined();
  });

  it('a failed git submodule status makes the map unknown even with a .gitmodules present', async () => {
    // With a .gitmodules the listing runs, and the unmapped gitlink makes it
    // exit 128. Reading that exit as "no submodules" would drop `b` as well.
    const outer = createSingleSubmoduleFixture();
    createRepo(join('outer', 'emb'));

    const result = await hashIn(outer);

    expect(result.submodules).toBe('unknown');
    expect(result.submoduleUnknownCause).toContain("'emb'");
    // `b` is mapped in .gitmodules, so it is not named as unmapped.
    expect(result.submoduleUnknownCause).not.toContain("'b'");
    expect(result.submoduleHashes).toBeUndefined();
  }, SUBMODULE_TIMEOUT_MS);

  it('two embedded repos with no .gitmodules: the cause names both paths', async () => {
    const outer = createRepo('outer');
    createRepo(join('outer', 'emb-one'));
    createRepo(join('outer', 'vendor', 'emb-two'));

    const result = await hashIn(outer);

    expect(result.submodules).toBe('unknown');
    expect(result.submoduleUnknownCause).toBe(
      "unmapped gitlink (mode 160000) with no .gitmodules entry at 'emb-one', 'vendor/emb-two'",
    );
  });

  it('nested submodule appears under its full path', async () => {
    const outer = createNestedFixture();

    const before = await hashIn(outer);
    expect(before.submodules).not.toBe('unknown');
    const beforeMap = before.submodules as Record<string, string>;
    expect(Object.keys(beforeMap).sort((a, b) => a.localeCompare(b))).toEqual(['b', 'b/c']);
    expect(before.submoduleHashes).toEqual(beforeMap);

    writeFileSync(join(outer, 'b', 'c', 'c.txt'), 'edited inside the nested submodule\n');
    const after = await hashIn(outer);
    const afterMap = after.submodules as Record<string, string>;

    expect(afterMap['b']).toBe(beforeMap['b']);
    expect(afterMap['b/c']).not.toBe(beforeMap['b/c']);
  }, SUBMODULE_TIMEOUT_MS);

  it('uninitialized submodule maps to its recorded gitlink', async () => {
    const outer = createSingleSubmoduleFixture();
    git(outer, 'submodule', 'deinit', '-q', '-f', 'b');
    const recorded = git(outer, 'rev-parse', 'HEAD:b').trim();

    const result = await hashIn(outer);

    expect(result.submodules).toEqual({ b: recorded });
    expect(result.submoduleHashes).toEqual({ b: recorded });
  }, SUBMODULE_TIMEOUT_MS);

  it('hashes an uninitialized submodule that is checked out all the same', async () => {
    const outer = createUnregisteredFixture();
    const before = await hashIn(outer);
    writeFileSync(join(outer, 'b', 's.txt'), 'edited\n');
    const after = await hashIn(outer);

    expect(Object.keys(before.submodules ?? {})).toEqual(['b']);
    expect(Object.keys(after.submodules ?? {})).toEqual(['b']);
    expect(after.submodules).not.toEqual(before.submodules);
  }, SUBMODULE_TIMEOUT_MS);

  it('an uninitialized submodule that holds files but no repository makes the map unknown', async () => {
    const outer = createUnregisteredFixture();
    rmSync(join(outer, 'b', '.git'), { recursive: true });

    const result = await hashIn(outer);

    expect(result.submodules).toBe('unknown');
    expect(result.submoduleUnknownCause).toBe("submodule 'b' is not initialized, but its folder is not empty: s.txt");
  }, SUBMODULE_TIMEOUT_MS);

  it('an uninitialized submodule without a folder maps to its recorded gitlink', async () => {
    const outer = createUnregisteredFixture();
    const recorded = git(outer, 'rev-parse', 'HEAD:b').trim();
    rmSync(join(outer, 'b'), { recursive: true });
    git(outer, 'update-index', '--skip-worktree', 'b');

    expect((await hashIn(outer)).submodules).toEqual({ b: recorded });
  }, SUBMODULE_TIMEOUT_MS);

  // An unreadable untracked file inside the submodule fails the submodule's own
  // `git add --all`, while the parent's add, write-tree and `git submodule status`
  // never read it and succeed. File modes do not deny reads on Windows or to root,
  // so the fixture cannot be built there; tree-hash.test.ts covers the same rule
  // with a mocked failure on every platform.
  const cannotDenyRead = process.platform === 'win32' || process.getuid?.() === 0;
  it.skipIf(cannotDenyRead)('a submodule whose hash fails makes the whole map unknown', async () => {
    const outer = createSingleSubmoduleFixture();
    const locked = join(outer, 'b', 'locked.txt');
    writeFileSync(locked, 'unreadable\n');
    chmodSync(locked, 0o000);

    try {
      const result = await hashIn(outer);

      expect(result.submodules).toBe('unknown');
      expect(result.submoduleUnknownCause).toContain("submodule 'b'");
      expect(result.submoduleUnknownCause).toContain('locked.txt');
      expect(result.submoduleHashes).toBeUndefined();
    } finally {
      chmodSync(locked, 0o644);
    }
  }, SUBMODULE_TIMEOUT_MS);

  it('no submodules gives {}', async () => {
    const outer = createRepo('outer');

    const result = await hashIn(outer);

    expect(result.submodules).toEqual({});
    expect(result.submoduleUnknownCause).toBeUndefined();
    expect(result.submoduleHashes).toBeUndefined();
  });

  it('topLevel equals git rev-parse --show-toplevel', async () => {
    const outer = createRepo('outer');
    const subdir = join(outer, 'nested', 'dir');
    mkdirSyncReal(subdir, { recursive: true });

    const result = await hashIn(subdir);

    expect(result.topLevel).toBe(git(outer, 'rev-parse', '--show-toplevel').trim());
  });

  it('GIT_DIR exported inside a hook: the hash names that repository', async () => {
    const named = createRepo('named', { 'named.txt': 'the repository the hook names\n' });
    const expected = await hashIn(named);
    expect(expected.submodules).toEqual({});

    // The process stands in a different repository, one whose own map is unknown
    // (an unmapped gitlink), so both the hash and the submodule listing must
    // follow the exported GIT_DIR rather than the cwd.
    const elsewhere = createRepo('elsewhere');
    createRepo(join('elsewhere', 'emb'));
    process.chdir(elsewhere);
    process.env.GIT_DIR = join(named, '.git');
    process.env.GIT_WORK_TREE = named;

    const result = await getGitTreeHash();

    expect(result.hash).toBe(expected.hash);
    expect(result.topLevel).toBe(expected.topLevel);
    expect(result.submodules).toEqual({});
  });

  it('a hash costs four git spawns, the fourth listing submodules on the temporary index', async () => {
    const outer = createRepo('outer');
    process.chdir(outer);
    vi.mocked(executeGitCommand).mockClear();

    await getGitTreeHash();

    const calls = vi.mocked(executeGitCommand).mock.calls;
    expect(calls.map(([args]) => args[0])).toEqual(['rev-parse', 'add', 'write-tree', 'submodule']);
    const [statusArgs, statusOptions] = calls[3] ?? [];
    expect(statusArgs).toEqual(['submodule', 'status']);
    expect(statusOptions?.env?.GIT_INDEX_FILE).toMatch(/vibe-validate-temp-index-\d+$/);
  });
});

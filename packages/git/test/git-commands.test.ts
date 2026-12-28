/**
 * Tests for Git Command Utilities
 *
 * Tests the high-level git command wrappers that build on git-executor.
 */

import { existsSync } from 'node:fs';
import type * as nodeFs from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  isGitRepository,
  getGitDir,
  getRepositoryRoot,
  getCurrentBranch,
  getRemoteUrl,
  verifyRef,
  verifyRefOrThrow,
  isMergeInProgress,
  isRebaseInProgress,
  getDiffStats,
  getCommitCount,
} from '../src/git-commands.js';
import * as gitExecutor from '../src/git-executor.js';

// Mock git-executor
vi.mock('../src/git-executor.js', async () => {
  const actual = await vi.importActual('../src/git-executor.js');
  return {
    ...actual,
    executeGitCommand: vi.fn(),
    execGitCommand: vi.fn(),
    tryGitCommand: vi.fn(),
  };
});

// Mock node:fs for filesystem-based checks (e.g. .git/rebase-merge directory)
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>();
  return {
    ...actual,
    existsSync: vi.fn(),
  };
});

describe('git-commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isGitRepository', () => {
    it('should return true when inside a git repository', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = isGitRepository();

      expect(gitExecutor.tryGitCommand).toHaveBeenCalledWith(['rev-parse', '--is-inside-work-tree']);
      expect(result).toBe(true);
    });

    it('should return false when not inside a git repository', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(false);

      const result = isGitRepository();

      expect(result).toBe(false);
    });
  });

  describe('getGitDir', () => {
    it('should return the .git directory path', () => {
      const mockPath = '/path/to/repo/.git';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockPath);

      const result = getGitDir();

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['rev-parse', '--git-dir']);
      expect(result).toBe(mockPath);
    });
  });

  describe('getRepositoryRoot', () => {
    it('should return the repository root path', () => {
      const mockRoot = '/path/to/repo';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockRoot);

      const result = getRepositoryRoot();

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['rev-parse', '--show-toplevel']);
      expect(result).toBe(mockRoot);
    });
  });

  describe('getCurrentBranch', () => {
    const answers = (answer: Partial<gitExecutor.GitExecutionResult>): void => {
      vi.mocked(gitExecutor.executeGitCommand).mockReturnValue({ success: false, exitCode: 1, stdout: '', stderr: '', ...answer });
    };

    it('is the whole name of the branch, and empty on a detached HEAD', () => {
      answers({ success: true, exitCode: 0, stdout: 'refs/heads/feature/test' });
      expect(getCurrentBranch()).toBe('feature/test');
      answers({});
      expect(getCurrentBranch()).toBe('');
    });

    it.each([
      ['git fails', { exitCode: 128, stderr: 'fatal: not a git repository' }],
      ['git does not start', { stderr: 'spawnSync git ENOENT', error: new Error('ENOENT') }],
    ])('throws when %s', (_name, answer) => {
      answers(answer);
      expect(() => getCurrentBranch()).toThrow(answer.stderr);
    });
  });

  describe('getRemoteUrl', () => {
    it('should return the URL of origin remote by default', () => {
      const mockUrl = 'git@github.com:owner/repo.git';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockUrl);

      const result = getRemoteUrl();

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['remote', 'get-url', 'origin']);
      expect(result).toBe(mockUrl);
    });

    it('should return the URL of a specified remote', () => {
      const mockUrl = 'git@github.com:owner/repo.git';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockUrl);

      const result = getRemoteUrl('upstream');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['remote', 'get-url', 'upstream']);
      expect(result).toBe(mockUrl);
    });
  });

  describe('verifyRef', () => {
    it('should return true when reference exists', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = verifyRef('main');

      expect(gitExecutor.tryGitCommand).toHaveBeenCalledWith(['rev-parse', '--verify', 'main']);
      expect(result).toBe(true);
    });

    it('should return false when reference does not exist', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(false);

      const result = verifyRef('nonexistent-branch');

      expect(result).toBe(false);
    });

    it('should verify commit SHAs', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = verifyRef('abc123');

      expect(result).toBe(true);
    });
  });

  describe('verifyRefOrThrow', () => {
    it('should return SHA when reference exists', () => {
      const mockSha = 'abc123def456';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockSha);

      const result = verifyRefOrThrow('main');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['rev-parse', '--verify', 'main']);
      expect(result).toBe(mockSha);
    });

    it('should throw when reference does not exist', () => {
      vi.mocked(gitExecutor.execGitCommand).mockImplementation(() => {
        throw new Error('fatal: Needed a single revision');
      });

      expect(() => {
        verifyRefOrThrow('nonexistent');
      }).toThrow();
    });
  });

  describe('isMergeInProgress', () => {
    it('should return true when merge is in progress', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = isMergeInProgress();

      expect(gitExecutor.tryGitCommand).toHaveBeenCalledWith(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
      expect(result).toBe(true);
    });

    it('should return false when no merge is in progress', () => {
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(false);

      const result = isMergeInProgress();

      expect(result).toBe(false);
    });
  });

  describe('isRebaseInProgress', () => {
    const GIT_DIR = '/path/to/repo/.git';
    // Production uses path.join, which produces backslash separators on Windows.
    // Build comparison paths the same way so the mock matches on every platform.
    const REBASE_MERGE_PATH = join(GIT_DIR, 'rebase-merge');
    const REBASE_APPLY_PATH = join(GIT_DIR, 'rebase-apply');
    const MERGE_HEAD_PATH = join(GIT_DIR, 'MERGE_HEAD');
    const REBASE_STASH_PATH = join(GIT_DIR, 'rebase-stash');

    beforeEach(() => {
      // Inside a git repo by default; the "no repo" test overrides this.
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(GIT_DIR);
    });

    it('should return true when .git/rebase-merge directory exists (interactive rebase)', () => {
      vi.mocked(existsSync).mockImplementation((p) => p === REBASE_MERGE_PATH);

      expect(isRebaseInProgress()).toBe(true);
    });

    it('should return true when .git/rebase-apply directory exists (am-based rebase)', () => {
      vi.mocked(existsSync).mockImplementation((p) => p === REBASE_APPLY_PATH);

      expect(isRebaseInProgress()).toBe(true);
    });

    it('should return true when both rebase directories exist', () => {
      vi.mocked(existsSync).mockReturnValue(true);

      expect(isRebaseInProgress()).toBe(true);
    });

    it('should return false when no rebase is in progress', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      expect(isRebaseInProgress()).toBe(false);
    });

    it('should not be confused by a similarly-named file (only checks rebase-merge/rebase-apply)', () => {
      vi.mocked(existsSync).mockImplementation((p) =>
        p === MERGE_HEAD_PATH || p === REBASE_STASH_PATH
      );

      expect(isRebaseInProgress()).toBe(false);
    });

    it('should return false (not throw) when outside a git repository', () => {
      // Outside a repo, isRebaseInProgress short-circuits via isGitRepository
      // before ever calling getGitDir, matching isMergeInProgress's contract.
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(false);

      expect(() => isRebaseInProgress()).not.toThrow();
      expect(isRebaseInProgress()).toBe(false);
    });
  });

  describe('getDiffStats', () => {
    it('should return diff statistics between refs', () => {
      const mockStats = '5\t3\tfile1.ts\n2\t1\tfile2.ts';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockStats);

      const result = getDiffStats('origin/main');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['diff', '--numstat', 'origin/main...HEAD']);
      expect(result).toBe(mockStats);
    });

    it('should use custom head ref', () => {
      const mockStats = '5\t3\tfile1.ts';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockStats);

      getDiffStats('origin/main', 'feature/test');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['diff', '--numstat', 'origin/main...feature/test']);
    });
  });

  describe('getCommitCount', () => {
    it('should return commit count between refs', () => {
      const mockCount = '5';
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue(mockCount);

      const result = getCommitCount('origin/main');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['rev-list', '--count', 'origin/main...HEAD']);
      expect(result).toBe(mockCount);
    });

    it('should use custom head ref', () => {
      vi.mocked(gitExecutor.execGitCommand).mockReturnValue('3');

      getCommitCount('origin/main', 'feature/test');

      expect(gitExecutor.execGitCommand).toHaveBeenCalledWith(['rev-list', '--count', 'origin/main...feature/test']);
    });
  });
});

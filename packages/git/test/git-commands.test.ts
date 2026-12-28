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
  operationsInProgress,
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

const GIT_DIR = '/path/to/repo/.git';

/** @param present - What the git directory holds, git's own names */
function operationsWith(present: string[], success = true) {
  vi.mocked(gitExecutor.executeGitCommand).mockReturnValue({ success, stdout: success ? GIT_DIR : '', stderr: '', exitCode: success ? 0 : 128 });
  const paths = new Set(present.map((name) => join(GIT_DIR, name)));
  vi.mocked(existsSync).mockImplementation((path) => paths.has(String(path)));
  return operationsInProgress();
}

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

  describe('operationsInProgress', () => {
    it.each([
      [['MERGE_HEAD'], { merge: true, rebase: false }],
      [['rebase-merge'], { merge: false, rebase: true }],
      [['rebase-apply'], { merge: false, rebase: true }],
      [['rebase-merge', 'MERGE_HEAD'], { merge: true, rebase: true }],
      [['rebase-stash'], { merge: false, rebase: false }],
      [[], { merge: false, rebase: false }],
    ])('with %j in the git directory', (present, expected) => {
      expect(operationsWith(present)).toEqual(expected);
    });

    it('is neither outside a git repository', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      expect(operationsWith([], false)).toEqual({ merge: false, rebase: false });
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

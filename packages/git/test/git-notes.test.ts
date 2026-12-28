import { describe, it, expect, vi, beforeEach } from 'vitest';

import * as gitExecutor from '../src/git-executor.js';
import {
  addNote,
  readNote,
  listNotesRefs,
  removeNotesRefs,
} from '../src/git-notes.js';
import type { TreeHash, NotesRef } from '../src/types.js';

// Mock git-executor
vi.mock('../src/git-executor.js', () => ({
  executeGitCommand: vi.fn(),
  tryGitCommand: vi.fn(),
  validateNotesRef: vi.fn(),
  validateTreeHash: vi.fn(),
}));

/**
 * Valid test tree hash (40 character hexadecimal)
 */
const VALID_HASH = 'abc123def456789012345678901234567890abcd' as TreeHash;

/**
 * Test notes ref for standard tests
 */
const TEST_REF = 'vibe-validate/test' as NotesRef;

/**
 * Setup mock to validate tree hashes and reject symbolic refs
 */
function mockTreeHashValidation(): void {
  vi.mocked(gitExecutor.validateTreeHash).mockImplementation((hash) => {
    if (!/^[0-9a-f]{4,40}$/.test(hash)) {
      throw new Error('Invalid tree hash: must be hexadecimal');
    }
  });
}

/**
 * Setup mocks for successful git operations (no validation errors)
 */
function mockSuccessfulValidation(): void {
  vi.mocked(gitExecutor.validateNotesRef).mockImplementation(() => {});
  vi.mocked(gitExecutor.validateTreeHash).mockImplementation(() => {});
}

/**
 * Mock executeGitCommand to return successful result
 * @param stdout - Command output
 * @returns Mocked function
 */
function mockSuccessfulCommand(stdout = ''): void {
  vi.mocked(gitExecutor.executeGitCommand).mockReturnValue({
    success: true,
    stdout,
    stderr: '',
    exitCode: 0,
  });
}

/**
 * Mock executeGitCommand to return failed result
 * @param stderr - Error output
 * @param exitCode - Exit code (default: 1)
 */
function mockFailedCommand(stderr = '', exitCode = 1): void {
  vi.mocked(gitExecutor.executeGitCommand).mockReturnValue({
    success: false,
    stdout: '',
    stderr,
    exitCode,
  });
}

describe('git-notes - error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('addNote', () => {
    it('should reject symbolic refs like HEAD', () => {
      mockTreeHashValidation();

      expect(() => addNote(TEST_REF, 'HEAD' as TreeHash, 'content'))
        .toThrow('must be hexadecimal');
    });

    it('should reject branch names', () => {
      mockTreeHashValidation();

      expect(() => addNote(TEST_REF, 'main' as TreeHash, 'content'))
        .toThrow('must be hexadecimal');
      expect(() => addNote(TEST_REF, 'feature/foo' as TreeHash, 'content'))
        .toThrow('must be hexadecimal');
    });

    it('writes the note over the one that may be there', () => {
      mockSuccessfulValidation();
      mockSuccessfulCommand();

      expect(addNote(TEST_REF, VALID_HASH, 'content')).toBe(true);
      expect(gitExecutor.executeGitCommand).toHaveBeenCalledTimes(1);
      expect(gitExecutor.executeGitCommand).toHaveBeenCalledWith(
        ['notes', '--ref=vibe-validate/test', 'add', '-f', '-F', '-', VALID_HASH],
        expect.objectContaining({ stdin: 'content' })
      );
    });

    it('returns false when git cannot write it', () => {
      mockSuccessfulValidation();
      mockFailedCommand('error: Permission denied');

      expect(addNote(TEST_REF, VALID_HASH, 'content')).toBe(false);
    });
  });

  describe('readNote', () => {
    it('should reject symbolic refs like HEAD', () => {
      mockTreeHashValidation();

      expect(() => readNote(TEST_REF, 'HEAD' as TreeHash))
        .toThrow('must be hexadecimal');
    });

    it('should return note content for valid hash', () => {
      mockSuccessfulValidation();
      mockSuccessfulCommand('note content');

      const result = readNote(TEST_REF, VALID_HASH);
      expect(result).toBe('note content');
      expect(gitExecutor.executeGitCommand).toHaveBeenCalledWith(
        ['notes', '--ref=vibe-validate/test', 'show', VALID_HASH],
        expect.objectContaining({ ignoreErrors: true, suppressStderr: true })
      );
    });

    it('should return null when note does not exist', () => {
      mockSuccessfulValidation();
      mockFailedCommand('error: no note found');

      const result = readNote(TEST_REF, VALID_HASH);
      expect(result).toBeNull();
    });
  });

  describe('listNotesRefs', () => {
    it('should return empty array when no refs exist', () => {
      mockFailedCommand();

      const result = listNotesRefs('refs/notes/vibe-validate/run');
      expect(result).toEqual([]);
    });

    it('should return list of refs', () => {
      mockSuccessfulCommand('refs/notes/vibe-validate/run/abc123\nrefs/notes/vibe-validate/run/def456');

      const result = listNotesRefs('refs/notes/vibe-validate/run');
      expect(result).toEqual([
        'refs/notes/vibe-validate/run/abc123',
        'refs/notes/vibe-validate/run/def456',
      ]);
    });

    it('should normalize path without refs/ prefix', () => {
      mockSuccessfulCommand('refs/notes/vibe-validate/run/abc123');

      listNotesRefs('vibe-validate/run');
      expect(gitExecutor.executeGitCommand).toHaveBeenCalledWith(
        ['for-each-ref', '--format=%(refname)', 'refs/notes/vibe-validate/run'],
        expect.any(Object)
      );
    });
  });

  describe('removeNotesRefs', () => {
    it('should reject non-vibe-validate refs', () => {
      expect(() => removeNotesRefs('refs/notes/other/path'))
        .toThrow('Refusing to delete refs outside vibe-validate namespace');
    });

    it('should delete all refs under path', () => {
      mockSuccessfulCommand('refs/notes/vibe-validate/run/abc123\nrefs/notes/vibe-validate/run/def456');
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = removeNotesRefs('refs/notes/vibe-validate/run/abc123');
      expect(result).toBe(2);
      expect(gitExecutor.tryGitCommand).toHaveBeenCalledTimes(2);
      expect(gitExecutor.tryGitCommand).toHaveBeenCalledWith(
        ['update-ref', '--no-deref', '-d', 'refs/notes/vibe-validate/run/abc123'], expect.any(Object)
      );
    });

    it('should skip refs outside vibe-validate namespace', () => {
      mockSuccessfulCommand('refs/notes/vibe-validate/run/abc123\nrefs/notes/other/def456');
      vi.mocked(gitExecutor.tryGitCommand).mockReturnValue(true);

      const result = removeNotesRefs('refs/notes/vibe-validate/run');
      expect(result).toBe(1); // Only vibe-validate ref deleted
    });
  });
});

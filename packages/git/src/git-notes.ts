/**
 * Git Notes Operations
 *
 * High-level abstraction for git notes operations. All notes-related
 * commands in vibe-validate must use these functions.
 *
 * @packageDocumentation
 */

import { toForwardSlash } from '@vibe-validate/utils';

import {
  executeGitCommand,
  tryGitCommand,
  validateNotesRef,
  validateTreeHash,
} from './git-executor.js';
import type { TreeHash, NotesRef } from './types.js';

/**
 * Add a git note, or replace the one that is there
 *
 * @param notesRef - The notes reference (e.g., 'vibe-validate/run/abc/key')
 * @param object - The git tree hash to attach the note to (must be from getGitTreeHash())
 * @param content - The note content
 * @returns true if the note was written
 */
export function addNote(notesRef: NotesRef, object: TreeHash, content: string): boolean {
  validateNotesRef(notesRef);
  validateTreeHash(object);

  return executeGitCommand(['notes', `--ref=${notesRef}`, 'add', '-f', '-F', '-', object], {
    stdin: content,
    ignoreErrors: true,
    suppressStderr: true,
  }).success;
}

/**
 * Read a git note
 *
 * @param notesRef - The notes reference
 * @param object - The git tree hash to read the note from (must be from getGitTreeHash())
 * @returns The note content, or null if no note exists
 *
 * @example
 * ```typescript
 * const treeHash = await getGitTreeHash();
 * const note = readNote('vibe-validate/validate', treeHash);
 * if (note) {
 *   console.log('Note content:', note);
 * }
 * ```
 */
export function readNote(notesRef: NotesRef, object: TreeHash): string | null {
  validateNotesRef(notesRef);
  validateTreeHash(object);

  const result = executeGitCommand(['notes', `--ref=${notesRef}`, 'show', object], {
    ignoreErrors: true,
    suppressStderr: true,
  });

  return result.success ? result.stdout : null;
}

/**
 * List all refs under a notes namespace
 *
 * This is useful for finding all notes under a particular path,
 * such as all run cache entries under refs/notes/vibe-validate/run/
 *
 * @param notesPath - The notes path (e.g., 'refs/notes/vibe-validate/run')
 * @returns Array of full ref names
 *
 * @example
 * ```typescript
 * const refs = listNotesRefs('refs/notes/vibe-validate/run');
 * for (const ref of refs) {
 *   console.log('Found note ref:', ref);
 * }
 * ```
 */
export function listNotesRefs(notesPath: string): string[] {
  // Normalize path
  const fullPath = toForwardSlash(notesPath).startsWith('refs/') ? notesPath : `refs/notes/${notesPath}`;

  const result = executeGitCommand(
    ['for-each-ref', '--format=%(refname)', fullPath],
    { ignoreErrors: true, suppressStderr: true }
  );

  if (!result.success || !result.stdout) {
    return [];
  }

  return result.stdout.split('\n').filter(Boolean);
}

/**
 * Remove all notes refs under a namespace
 *
 * This is used for bulk cleanup operations, such as pruning all
 * run cache entries under a tree hash.
 *
 * SECURITY: This function validates each ref before deletion to prevent
 * accidental deletion of non-notes refs.
 *
 * @param notesPath - The notes path (e.g., 'refs/notes/vibe-validate/run/abc123')
 * @returns Number of refs deleted
 *
 * @example
 * ```typescript
 * const deleted = removeNotesRefs('refs/notes/vibe-validate/run/abc123');
 * console.log(`Deleted ${deleted} refs`);
 * ```
 */
export function removeNotesRefs(notesPath: string): number {
  // Normalize path
  const fullPath = toForwardSlash(notesPath).startsWith('refs/') ? notesPath : `refs/notes/${notesPath}`;

  // Security: Only allow deletion under refs/notes/vibe-validate/
  if (!toForwardSlash(fullPath).startsWith('refs/notes/vibe-validate/')) {
    throw new Error(
      `Refusing to delete refs outside vibe-validate namespace: ${fullPath}`
    );
  }

  // Get list of refs
  const refs = listNotesRefs(fullPath);

  let deleted = 0;
  for (const ref of refs) {
    // Double-check each ref is under the expected namespace
    if (!toForwardSlash(ref).startsWith('refs/notes/vibe-validate/')) {
      console.warn(`Skipping ref outside vibe-validate namespace: ${ref}`);
      continue;
    }

    const success = tryGitCommand(['update-ref', '--no-deref', '-d', ref], {
      suppressStderr: true,
    });

    if (success) {
      deleted++;
    }
  }

  return deleted;
}

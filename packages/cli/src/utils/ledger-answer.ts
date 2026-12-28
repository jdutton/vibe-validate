/**
 * The question every command asks before anything else: what does the ledger
 * already answer of this suite, on this tree (spec 2.4)?
 */

import { declaredSuites, type VibeValidateConfig } from '@vibe-validate/config';
import { getGitTreeHash, readLedgerNote, type NoteRead, type TreeHash, type TreeHashResult } from '@vibe-validate/git';
import { decide, type Decision } from '@vibe-validate/history';
import chalk from 'chalk';

import { buildRequest, type BuiltRequest } from './request.js';

export interface LedgerAnswer {
  request: BuiltRequest;
  decision: Decision;
  /** Whether the tree is known to have a ledger note. */
  exists: boolean;
  /** Why git could not read the note, if it could not. */
  readError?: string;
}

type Note = NoteRead | { kind: 'not-read'; error: string };

const NO_NOTE: Note = { kind: 'missing' };

/** The working tree a command answers for. */
export type WorkingTree = TreeHashResult & {
  /** Why git could not hash it; its hash is then `unknown`, as outside a repository. */
  hashError?: string;
};

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Hash the working tree. Never throws: without a hash there is no cache, and the steps can still run. */
export async function hashWorkingTree(): Promise<WorkingTree> {
  try {
    return await getGitTreeHash();
  } catch (error) {
    return { hash: 'unknown' as TreeHash, hashError: messageOf(error) };
  }
}

/** Whether the tree has a hash. Without one there is nothing to look up or record. */
export function isHashed(tree: Pick<WorkingTree, 'hash'>): boolean {
  return tree.hash !== 'unknown';
}

/** A note git cannot read answers nothing: the steps run, which is always safe. */
async function readNote(hash: TreeHashResult): Promise<Note> {
  if (!isHashed(hash)) return NO_NOTE;
  try {
    return await readLedgerNote(hash.hash);
  } catch (error) {
    const readError = `Could not read the validation ledger: ${messageOf(error)}`;
    console.error(chalk.yellow(`⚠️  ${readError}`));
    return { kind: 'not-read', error: readError };
  }
}

function answerFrom(note: Note, request: BuiltRequest): LedgerAnswer {
  const decision = decide(request.decision, note);
  if (note.kind === 'not-read') return { request, decision, exists: false, readError: note.error };
  return { request, decision, exists: note.kind !== 'missing' };
}

/**
 * @param options.ignoreRecorded - Ask as if nothing were recorded (`--force`)
 * @throws When the suite selects no steps, or is not declared
 */
export async function askLedger(
  config: VibeValidateConfig,
  configDir: string,
  suite: string,
  hash: TreeHashResult,
  { ignoreRecorded = false }: { ignoreRecorded?: boolean } = {},
): Promise<LedgerAnswer> {
  const request = buildRequest(config, configDir, suite, hash);
  return answerFrom(ignoreRecorded ? NO_NOTE : await readNote(hash), request);
}

/** The answer for each declared suite, from one read of the ledger. */
export async function askLedgerForEverySuite(config: VibeValidateConfig, configDir: string, hash: TreeHashResult): Promise<Map<string, LedgerAnswer>> {
  const note = await readNote(hash);
  return new Map(declaredSuites(config).map((suite) => [suite, answerFrom(note, buildRequest(config, configDir, suite, hash))]));
}

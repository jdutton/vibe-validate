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
  /** Whether the tree has a ledger note at all. */
  exists: boolean;
}

const NO_NOTE: NoteRead = { kind: 'missing' };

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
function readNote(hash: TreeHashResult): NoteRead {
  if (!isHashed(hash)) return NO_NOTE;
  try {
    return readLedgerNote(hash.hash);
  } catch (error) {
    console.error(chalk.yellow(`⚠️  Could not read the validation ledger: ${messageOf(error)}`));
    return NO_NOTE;
  }
}

function answerFrom(note: NoteRead, request: BuiltRequest): LedgerAnswer {
  return { request, decision: decide(request.decision, note), exists: note.kind !== 'missing' };
}

/**
 * @param options.ignoreRecorded - Ask as if nothing were recorded (`--force`)
 * @throws When the suite selects no steps, or is not declared
 */
export function askLedger(
  config: VibeValidateConfig,
  configDir: string,
  suite: string,
  hash: TreeHashResult,
  { ignoreRecorded = false }: { ignoreRecorded?: boolean } = {},
): LedgerAnswer {
  const request = buildRequest(config, configDir, suite, hash);
  return answerFrom(ignoreRecorded ? NO_NOTE : readNote(hash), request);
}

/** The answer for each declared suite, from one read of the ledger. */
export function askLedgerForEverySuite(config: VibeValidateConfig, configDir: string, hash: TreeHashResult): Map<string, LedgerAnswer> {
  const note = readNote(hash);
  return new Map(declaredSuites(config).map((suite) => [suite, answerFrom(note, buildRequest(config, configDir, suite, hash))]));
}

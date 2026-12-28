/**
 * What `doctor` says of the recorded history, the submodules and the suite CI
 * runs. Only a ledger git cannot read fails; the others are for information.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_SUITE, type VibeValidateConfig } from '@vibe-validate/config';
import { LEDGER_REF } from '@vibe-validate/git';
import { checkLedgerHealth, listOldRefs } from '@vibe-validate/history';

import type { DoctorCheckResult } from '../commands/doctor.js';

import { getCommandName } from './command-name.js';
import { hashWorkingTree, isHashed, messageOf } from './ledger-answer.js';
import { detectPackageManager, getValidateCommand } from './package-manager-commands.js';
import { findValidateWithoutSuite } from './workflow-suite.js';

export const CHECK_CI_SUITE = 'CI suite';
const CHECK_VALIDATION_HISTORY = 'Validation history';
const CHECK_OLD_HISTORY = 'Validation history from 0.20 or older';
const CHECK_SUBMODULES = 'Submodule state';
const LIST_ITEM = '\n     ';

export function checkLedger(): DoctorCheckResult {
  const { totalNotes, shouldWarn, readError } = checkLedgerHealth();
  if (readError !== undefined) {
    return {
      name: CHECK_VALIDATION_HISTORY,
      passed: false,
      message: `${LEDGER_REF} cannot be read: ${readError}`,
      suggestion: `To discard it and start a new history: ${getCommandName()} history prune --all`,
    };
  }
  return {
    name: CHECK_VALIDATION_HISTORY,
    passed: true,
    message: `${totalNotes} tree hashes tracked${shouldWarn ? '' : ', history is healthy'}`,
    ...(shouldWarn ? { suggestion: `Prune old history: ${getCommandName()} history prune --older-than 90` } : {}),
  };
}

export function checkOldHistory(): DoctorCheckResult {
  const result = { name: CHECK_OLD_HISTORY, passed: true };
  try {
    const recent = listOldRefs().filter(({ idle }) => !idle);
    if (recent.length === 0) return { ...result, message: 'None written recently' };
    return {
      ...result,
      message: recent.map(({ ref, ageDays }) => `a worktree or clone on 0.20.x wrote ${ref} ${ageDays} days ago`).join(LIST_ITEM),
      suggestion: 'Upgrade vibe-validate there: this version neither reads nor writes that history, and removes it once it is idle',
    };
  } catch (error) {
    return { ...result, message: `Skipped: ${messageOf(error)}` };
  }
}

export async function checkSubmodules(): Promise<DoctorCheckResult> {
  const result = { name: CHECK_SUBMODULES, passed: true };
  const tree = await hashWorkingTree();
  if (!isHashed(tree)) return { ...result, message: `Skipped (${tree.hashError ?? 'not in git repository'})` };
  if (tree.submodules !== 'unknown') return { ...result, message: 'Known' };
  return {
    ...result,
    message: `Unknown, so no pass is recorded and vv run caches nothing: ${tree.submoduleUnknownCause ?? 'cause unknown'}`,
    suggestion: 'Check: git submodule status. Name each submodule in .gitmodules, or remove its entry: git rm --cached <path>',
  };
}

/** Whether the workflows run `ci.suite`; vv may not have generated them, so this does not depend on the sync check. */
export function checkCiSuite({ ci }: VibeValidateConfig, gitRoot: string | null): DoctorCheckResult {
  const result = { name: CHECK_CI_SUITE, passed: true };
  const suite = ci?.suite ?? DEFAULT_SUITE;
  const directory = join(gitRoot ?? '', '.github', 'workflows');
  if (suite === DEFAULT_SUITE || gitRoot === null || !existsSync(directory)) return { ...result, message: `CI runs suite ${suite}` };

  const lines = readdirSync(directory)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) =>
      findValidateWithoutSuite(readFileSync(join(directory, file), 'utf8')).map(({ line, command }) => `.github/workflows/${file}:${line}: ${command}`),
    );
  if (lines.length === 0) return { ...result, message: `CI runs suite ${suite}` };
  return {
    ...result,
    message: [`ci.suite is ${suite}, but these lines run the default suite:`, ...lines].join(LIST_ITEM),
    suggestion: `Name the suite: ${getValidateCommand(detectPackageManager(gitRoot), suite)}`,
  };
}

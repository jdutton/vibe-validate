/**
 * What `doctor` says of the recorded history, the submodules and the suite CI
 * runs. Only what git cannot read fails; the others are for information.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_SUITE, type VibeValidateConfig } from '@vibe-validate/config';
import { LEDGER_REF } from '@vibe-validate/git';
import { checkLedgerHealth, listOldRefs, OLD_REF_IDLE_DAYS } from '@vibe-validate/history';

import type { DoctorCheckResult } from '../commands/doctor.js';

import { getCommandName } from './command-name.js';
import { hashWorkingTree, isHashed, messageOf } from './ledger-answer.js';
import { findValidateWithoutSuite } from './workflow-suite.js';

export const CHECK_CI_SUITE = 'CI suite';
const CHECK_VALIDATION_HISTORY = 'Validation history';
const CHECK_OLD_HISTORY = 'Validation history from 0.20 or older';
const CHECK_SUBMODULES = 'Submodule state';
const LIST_ITEM = '\n     ';

/** A check that did not run. */
export function skipped(name: string, reason: string): DoctorCheckResult {
  return { name, passed: false, skipped: true, message: `Skipped (${reason})` };
}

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
      message: recent.map(({ ref, ageDays }) => `0.20 or older wrote ${ref} ${ageDays} days ago; this version does not use it`).join(LIST_ITEM),
      suggestion: `Nothing to do if you upgraded after that: it is deleted once nothing has written to it for ${OLD_REF_IDLE_DAYS} days. Otherwise a worktree of this clone, or a global installation, still runs the old version: upgrade it`,
    };
  } catch (error) {
    return skipped(CHECK_OLD_HISTORY, messageOf(error));
  }
}

export async function checkSubmodules(): Promise<DoctorCheckResult> {
  const result = { name: CHECK_SUBMODULES, passed: true };
  const tree = await hashWorkingTree();
  if (tree.hashError !== undefined) {
    return { ...result, passed: false, message: `The working tree cannot be hashed, so nothing is recorded: ${tree.hashError}` };
  }
  if (!isHashed(tree)) return skipped(CHECK_SUBMODULES, 'not in git repository');
  if (tree.submodules !== 'unknown') return { ...result, message: 'Known' };
  return {
    ...result,
    message: `Unknown, so no pass is recorded and vv run caches nothing: ${tree.submoduleUnknownCause ?? 'cause unknown'}`,
    suggestion: 'Check: git submodule status. Name each submodule in .gitmodules, or remove its entry: git rm --cached <path>',
  };
}

/** The workflow files, and the actions they can use, that exist in `gitRoot`. */
function workflowFiles(gitRoot: string): string[] {
  const list = (directory: string): string[] => {
    const path = join(gitRoot, directory);
    return existsSync(path) ? readdirSync(path).map((name) => `${directory}/${name}`) : [];
  };
  const actions = list('.github/actions').flatMap((action) => [`${action}/action.yml`, `${action}/action.yaml`]);
  return [...list('.github/workflows').filter((file) => /\.ya?ml$/.test(file)), ...actions.filter((file) => existsSync(join(gitRoot, file)))];
}

/** Whether the project's own `validate` script passes a suite to vv. */
function scriptNamesSuite(gitRoot: string): boolean {
  const path = join(gitRoot, 'package.json');
  if (!existsSync(path)) return false;
  const { scripts } = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: Record<string, string> };
  return /\s--suite[\s=]/.test(scripts?.['validate'] ?? '');
}

/** Whether a workflow line leaves out `ci.suite`; vv may not have generated it, so this does not depend on the sync check. */
export function checkCiSuite({ ci }: VibeValidateConfig, gitRoot: string | null): DoctorCheckResult {
  const suite = ci?.suite ?? DEFAULT_SUITE;
  if (gitRoot === null) return skipped(CHECK_CI_SUITE, 'not in git repository');
  if (suite === DEFAULT_SUITE) return skipped(CHECK_CI_SUITE, `ci.suite is ${DEFAULT_SUITE}`);
  const files = workflowFiles(gitRoot);
  if (files.length === 0) return skipped(CHECK_CI_SUITE, 'no workflow files');

  const isScriptFine = scriptNamesSuite(gitRoot);
  const found = files
    .flatMap((file) => findValidateWithoutSuite(readFileSync(join(gitRoot, file), 'utf8')).map((line) => ({ file, ...line })))
    .filter(({ isScript }) => !(isScript && isScriptFine));
  const result = { name: CHECK_CI_SUITE, passed: true };
  if (found.length === 0) return { ...result, message: 'No workflow line runs validate without --suite (scripts they call are not checked, except validate)' };
  return {
    ...result,
    message: [`ci.suite is ${suite}, but these lines run the default suite:`, ...found.map(({ file, line, command }) => `${file}:${line}: ${command}`)].join(LIST_ITEM),
    suggestion: `Name the suite: ${[...new Set(found.map(({ withSuite }) => withSuite(suite)))].join(LIST_ITEM)}`,
  };
}

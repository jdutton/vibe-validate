/**
 * `vv validate --check`: what the ledger already answers of a suite, without
 * running anything.
 */

import chalk from 'chalk';

import { displayCoverage } from './display-cached-result.js';
import { askLedger, hashWorkingTree, isHashed, type LedgerAnswer, type WorkingTree } from './ledger-answer.js';
import type { RequestedProject } from './requested-project.js';
import { buildResultDocument } from './result-document.js';
import { stateCommandFor, validateCommandFor } from './suite-option.js';
import { checkExitCodeFor, outcomeOf, verdictLineOf, verdictReasons, type Outcome } from './verdict.js';
import { outputYamlResult } from './yaml-output.js';

function checkOutcome(tree: WorkingTree, { request, decision }: LedgerAnswer): Outcome {
  if (tree.hashError !== undefined) return { kind: 'tree-not-hashed', cause: tree.hashError };
  return isHashed(tree) ? outcomeOf(request.decision.required, decision) : { kind: 'not-a-git-repository' };
}

/**
 * Report whether the current tree is covered.
 *
 * @param loadProject - Loads the config and the suite, after the tree is hashed
 * @returns The exit code: 0 covered, 1 a recorded failure, 2 no answer
 */
export async function checkValidationStatus(
  loadProject: () => Promise<RequestedProject>,
  { yaml = false }: { yaml?: boolean } = {},
): Promise<0 | 1 | 2> {
  const hash = await hashWorkingTree();
  const { config, configDir, suite } = await loadProject();
  const answer = await askLedger(config, configDir, suite, hash);
  const { request, decision, exists } = answer;
  const outcome = checkOutcome(hash, answer);
  const document = buildResultDocument({ command: 'check', request, decision, outcome, exists });

  if (yaml) {
    await outputYamlResult(document);
  } else {
    if (isHashed(hash)) displayCoverage(request, decision, { nothingExecuted: true });
    // The lines above already say why steps are uncovered
    console.log(verdictLineOf(document, outcome.kind === 'uncovered' ? [] : verdictReasons({ outcome })));
    if (document.failedStep !== undefined) {
      console.log(chalk.red(`\n❌ Failed step: ${document.failedStep}`));
      console.log(chalk.blue('📋 View error details:'), chalk.white(stateCommandFor(suite)));
    }
    if (!document.passed) {
      console.log(chalk.blue('\n💡 Run validation:'), chalk.white(validateCommandFor(suite)));
    }
  }
  return checkExitCodeFor(outcome);
}

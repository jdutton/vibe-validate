/**
 * How the ledger's answer reads in human output.
 *
 * @package @vibe-validate/cli
 */

import type { Decision } from '@vibe-validate/history';
import chalk from 'chalk';

import type { BuiltRequest } from './request.js';
import { cachedFrom } from './retry-plan.js';
import { uncoveredByReason } from './verdict.js';

/**
 * Show how the ledger answers a request: one line per cached step with the run
 * behind it, then one line per reason steps are not covered. A recorded failure
 * reads as such, never as a failure of this command.
 *
 * @param options.write - Where to emit; defaults to stdout
 * @param options.nothingExecuted - Set by the read-only commands (`--check`, `state`); see describeUncovered
 */
export function displayCoverage(
  request: BuiltRequest,
  decision: Decision,
  options: { write?: (line: string) => void; now?: number; nothingExecuted?: boolean } = {},
): void {
  const write = options.write ?? console.log;
  for (const { name, fingerprint } of request.decision.required) {
    const coverage = decision.covered.get(fingerprint);
    if (coverage === undefined) continue;
    const { runId, age } = cachedFrom(coverage, options.now);
    write(chalk.gray(`   ⚡ ${name} - CACHED (run ${runId}, ${age})`));
  }
  displayUncovered(request, decision, options);
}

/**
 * Only why steps are not covered, for a command about to run them: whether a
 * covered step is CACHED then depends on what else runs, so the runner says it.
 */
export function displayUncovered(
  request: BuiltRequest,
  decision: Decision,
  options: { write?: (line: string) => void; nothingExecuted?: boolean } = {},
): void {
  const write = options.write ?? console.log;
  for (const [why, names] of uncoveredByReason(request.decision.required, decision, options)) {
    write(chalk.yellow(`   ❔ ${why}: ${names.join(', ')}`));
  }
}

/**
 * The one jscpd scan behind both the duplication check and the baseline update,
 * so the two always scan the same files and neither trusts a scan that crashed.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { executePnpmCommand } from '../../utils/dist/package-manager.js';
import { CommandExecutionError } from '../../utils/dist/safe-exec.js';

export const BASELINE_FILE = join('.github', '.jscpd-baseline.json');

const JSCPD_OUTPUT_DIR = './jscpd-report';

/**
 * IMPORTANT: Test files are INTENTIONALLY included in duplication checks.
 *
 * Why we check test code duplication (shift-left principle):
 *
 * 1. **Consistency with SonarQube**: SonarQube checks both src and test code.
 *    Pre-commit checks should catch the same issues to prevent CI surprises.
 *
 * 2. **Early Detection**: Catching duplication in local pre-commit is faster and
 *    cheaper than discovering it in CI after push (shift-left testing).
 *
 * 3. **Test Quality**: Duplicated test code is just as problematic as duplicated
 *    production code. It makes tests harder to maintain, update, and understand.
 *
 * 4. **Baseline Approach**: We baseline existing duplication (technical debt) but
 *    prevent NEW duplication from being introduced going forward.
 */
const JSCPD_ARGS = [
  '.',
  '--min-lines', '5',
  '--min-tokens', '50',
  '--reporters', 'json',
  '--format', 'typescript,javascript',
  '--ignore', '**/node_modules/**,**/dist/**,**/coverage/**,**/.turbo/**,**/jscpd-report/**,**/*.json,**/*.yaml,**/*.md,**/.claude/worktrees/**',
  '--output', JSCPD_OUTPUT_DIR
];

interface CloneLocation {
  name: string;
  startLoc: { line: number };
  endLoc: { line: number };
}

export interface Clone {
  format: string;
  firstFile: CloneLocation;
  secondFile: CloneLocation;
}

export interface JscpdReport {
  duplicates: Clone[];
  statistics: { total: { percentage: number; duplicatedLines: number; totalLines: number } };
}

/**
 * Scan the working directory.
 *
 * @throws When the scan did not complete, with jscpd's own output
 */
export function runJscpd(): JscpdReport {
  const reportPath = join(JSCPD_OUTPUT_DIR, 'jscpd-report.json');
  // A report left by an earlier run must not stand in for a scan that crashed
  rmSync(reportPath, { force: true });

  // Not npx: on Windows, npm 11.21's npx resolves pnpm's jscpd shim to a path outside node_modules.
  // Finding duplication exits 0 (jscpd's --exitCode, not passed here, would change that).
  try {
    executePnpmCommand(['exec', 'jscpd', ...JSCPD_ARGS]);
  } catch (error) {
    if (!(error instanceof CommandExecutionError)) throw error;
    const output = [error.stderr, error.stdout].map((text) => text.toString().trim().slice(-2000));
    throw new Error([`jscpd did not complete (exit code ${error.status})`, ...output].filter(Boolean).join('\n'));
  }

  if (!existsSync(reportPath)) throw new Error(`jscpd wrote no report at ${reportPath}`);
  const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as Partial<JscpdReport>;
  if (!Array.isArray(report.duplicates)) throw new Error(`jscpd wrote a report with no clone list at ${reportPath}`);
  return report as JscpdReport;
}

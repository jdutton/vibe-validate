/**
 * The duplication check when jscpd crashes: it must fail and show why, never
 * answer from a report an earlier scan left behind. Runs the real script in a
 * temp directory, with a fake `pnpm` first on PATH.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir } from '../../utils/dist/path-helpers.js';
import { safeExecResult } from '../../utils/dist/safe-exec.js';

const CHECK_SCRIPT = fileURLToPath(new URL('../src/jscpd-check-new.ts', import.meta.url));
const TSX = createRequire(import.meta.url).resolve('tsx/cli');
const CLEAN_REPORT = JSON.stringify({ duplicates: [], statistics: { total: { percentage: 0 } } });
const REPORT = join('jscpd-report', 'jscpd-report.json');
const BASELINE = join('.github', '.jscpd-baseline.json');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(normalizedTmpdir(), 'vv-jscpd-'));
  for (const sub of ['bin', 'jscpd-report', '.github']) mkdirSyncReal(join(dir, sub));
  writeFileSync(join(dir, REPORT), CLEAN_REPORT);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Put a `pnpm` on PATH that runs `script` with node, then run the check. */
function runCheckWithPnpm(script: string): { status: number; output: string } {
  const fake = join(dir, 'bin', 'fake-pnpm.cjs');
  writeFileSync(fake, script);
  writeFileSync(join(dir, 'bin', 'pnpm'), `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'bin', 'pnpm.cmd'), `@"${process.execPath}" "${fake}"\r\n`);
  const result = safeExecResult(process.execPath, [TSX, CHECK_SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}` },
  });
  return { status: result.status, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

/** A fake jscpd that writes `report` and exits with `code`. */
function writesReport(report: string, code: number): string {
  return `require('node:fs').writeFileSync(${JSON.stringify(REPORT)}, ${JSON.stringify(report)}); console.error('jscpd output'); process.exit(${code});`;
}

describe('the duplication check', { timeout: 30_000 }, () => {
  it('fails with the crash output when jscpd crashes, despite a stale clean report', () => {
    writeFileSync(join(dir, BASELINE), JSON.stringify({ duplicates: [] }));
    const { status, output } = runCheckWithPnpm("console.error('out of memory in tokenizer'); process.exit(7);");
    expect(status, output).toBe(1);
    expect(output).toContain('out of memory in tokenizer');
    expect(output).toContain('exit code 7');
    expect(output).not.toContain('No new code duplication');
  });

  it.each([
    ['a scan that exits non-zero after writing a report', writesReport(CLEAN_REPORT, 1), 'exit code 1'],
    ['a report with no clone list', writesReport('{}', 0), 'no clone list'],
  ])('never makes a baseline from %s', (_what, script, message) => {
    const { status, output } = runCheckWithPnpm(script);
    expect(status, output).toBe(1);
    expect(output).toContain(message);
    expect(existsSync(join(dir, BASELINE))).toBe(false);
  });

  it('passes on a scan that completed', () => {
    const { status, output } = runCheckWithPnpm(writesReport(CLEAN_REPORT, 0));
    expect(status, output).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, BASELINE), 'utf8'))).toEqual({ duplicates: [] });
  });
});

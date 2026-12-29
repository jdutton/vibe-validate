/**
 * A real repository to call the command layer in, without spawning the CLI.
 * Its one script, check.cjs, fails while the git-ignored file `broken` exists,
 * so the same tree can pass and fail.
 */

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { validateConfig, type VibeValidateConfig } from '@vibe-validate/config';
import { commitTree, getGitTreeHash, hashObject, LEDGER_REF, mkTree, updateRefCas } from '@vibe-validate/git';
import { serializeRecord, writeLedgerRecord, type LedgerRecord } from '@vibe-validate/history';
import { deleteGitObject } from '@vibe-validate/utils/test-helpers';
import { afterAll, vi } from 'vitest';

import { buildRequest } from '../../src/utils/request.js';

import { setupTempDirTest } from './commander-test-setup.js';
import { gitIn, removeFixtures, repoTemplate } from './marker-fixture.js';
import { recordFor } from './suite-fixtures.js';

const CHECK_SCRIPT = `if (require('node:fs').existsSync('broken')) { console.error('Error: broken'); process.exit(1); }\n`;
const copyLedgerRepo = repoTemplate({ 'check.cjs': CHECK_SCRIPT, '.gitignore': 'broken\n' });

afterAll(removeFixtures);

/** Steps `lint` (tagged `commit`) and `unit`; `ci` is the dependency lock check's config. */
export function createLedgerConfig(overrides: Record<string, unknown> = {}): VibeValidateConfig {
  return validateConfig({
    validation: {
      suites: { commit: {}, default: { includes: ['commit'] } },
      phases: [
        {
          name: 'Checks',
          steps: [
            { name: 'lint', command: 'node -e 0', suites: ['commit'] },
            { name: 'unit', command: 'node check.cjs', needs: [] },
          ],
        },
      ],
    },
    hooks: { preCommit: { suite: 'commit' } },
    ...overrides,
  });
}

export interface LedgerRepo {
  dir: string;
  /** Make `unit` fail without changing the tree. */
  breakUnit(): void;
  repairUnit(): void;
  cleanup(): void;
}

/** Create the repository and change into it. */
export function setupLedgerRepo(): LedgerRepo {
  const { testDir: dir, cleanup } = setupTempDirTest('vv-ledger-repo');
  copyLedgerRepo(dir);
  return {
    dir,
    breakUnit: () => writeFileSync(join(dir, 'broken'), ''),
    repairUnit: () => rmSync(join(dir, 'broken'), { force: true }),
    cleanup,
  };
}

/** Write a ledger record of `outcomes`, by step name, for the current tree. */
export async function recordOutcomes(
  config: VibeValidateConfig,
  outcomes: Record<string, string>,
  overrides: Parameters<typeof recordFor>[2] = {},
): Promise<void> {
  const hash = await getGitTreeHash();
  const record = recordFor(buildRequest(config, process.cwd(), 'default', hash), outcomes, overrides);
  await writeLedgerRecord(hash.hash, () => record);
}

/** Make a ledger of one note with these lines, in a repository without one: the ledger writer refuses lines it cannot read back. */
export function seedNote(tree: string, ...lines: Array<LedgerRecord | string> | [Buffer]): void {
  const bytes = lines.map((line) => {
    if (line instanceof Buffer) return line;
    return Buffer.from(typeof line === 'string' ? `${line}\n` : `${serializeRecord(line)}\n`);
  });
  const file = mkTree([{ mode: '100644', type: 'blob', oid: hashObject(Buffer.concat(bytes)), name: tree.slice(2) }]);
  const top = mkTree([{ mode: '040000', type: 'tree', oid: file, name: tree.slice(0, 2) }]);
  updateRefCas(LEDGER_REF, commitTree(top, 'seed'), null, 'seed');
}

/** Make a ledger of `count` notes. */
export function seedNotes(count: number): void {
  const oid = hashObject(Buffer.from('no record\n'));
  const files = Array.from({ length: count }, (_, index) => ({ mode: '100644', type: 'blob' as const, oid, name: String(index).padStart(38, '0') }));
  const top = mkTree([{ mode: '040000', type: 'tree', oid: mkTree(files), name: 'aa' }]);
  updateRefCas(LEDGER_REF, commitTree(top, 'seed'), null, 'seed');
}

/** Damage the repository in `dir`: delete the object that `revision` names. */
export function loseObject(dir: string, revision: string): void {
  deleteGitObject(dir, gitIn(dir, 'rev-parse', revision));
}

/** Everything written to a console method, one line per call. */
export function printed(method: 'log' | 'warn' | 'error'): string {
  return vi.mocked(console[method]).mock.calls.map((call) => call.join(' ')).join('\n');
}

/** Everything written to a mocked stream. */
export function written(stream: NodeJS.WriteStream): string {
  return vi.mocked(stream.write).mock.calls.map(([chunk]) => String(chunk)).join('');
}

/** Let a mocked stdout tell its writer the chunk is out; writing a YAML document waits for that. */
export function flushStdout(): void {
  vi.mocked(process.stdout.write).mockImplementation((_chunk: unknown, encoding?: unknown, callback?: unknown) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') done();
    return true;
  });
}

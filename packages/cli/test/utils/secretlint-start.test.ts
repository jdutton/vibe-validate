/**
 * Starting the project's own secretlint, with real files: how it is found, and
 * what a run that never got to scanning reads like.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mkdirSyncReal } from '@vibe-validate/utils';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { detectSecretScanningTools, runSecretScan, showScanFailure } from '../../src/utils/secret-scanning.js';
import { makeTempDir, removeFixtures, writeFiles } from '../helpers/marker-fixture.js';

/** Prints the arguments it was given. */
const SCANNER = 'console.log(JSON.stringify(process.argv.slice(2)));\n';

/** A project with `secretlint` installed, in a folder whose name holds a space. */
function createProject(bin: unknown, script = 'cli.js'): string {
  const project = join(makeTempDir('vv secretlint-'), 'the project');
  mkdirSyncReal(project);
  writeFiles(join(project, 'node_modules', 'secretlint'), {
    'package.json': JSON.stringify({ name: 'secretlint', version: '0.0.0', bin, exports: { './package.json': './package.json' } }),
    [script]: SCANNER,
  });
  return project;
}

const secretlintCommand = (cwd: string, stagedFiles: string[]) =>
  detectSecretScanningTools(cwd, stagedFiles).find(({ tool }) => tool === 'secretlint')?.defaultCommand ?? '';

afterAll(removeFixtures);

describe("the project's own secretlint", () => {
  it.each([['a path', './cli.js'], ['a path by name', { secretlint: './cli.js' }]])('is started with the running node, bin being %s', (_name, bin) => {
    const project = createProject(bin);
    const command = secretlintCommand(project, ['a.txt']);
    expect(command).toEqual([process.execPath, join(project, 'node_modules', 'secretlint', 'cli.js'), 'a.txt', '--maskSecrets']);
    expect(runSecretScan('secretlint', command, true)).toMatchObject({ passed: true, output: '["a.txt","--maskSecrets"]\n' });
  });

  it('is found from a folder below the one it is installed in', () => {
    const project = createProject('./cli.js');
    const app = join(project, 'app');
    mkdirSyncReal(app);
    expect(secretlintCommand(app, [])).toEqual([process.execPath, join(project, 'node_modules', 'secretlint', 'cli.js'), '.', '--maskSecrets']);
  });

  it('that cannot start refuses the commit with its own words, and is not called a found secret', () => {
    const project = createProject('./cli.js');
    writeFileSync(join(project, 'node_modules', 'secretlint', 'cli.js'), "require('./gone.js');\n");
    const result = runSecretScan('secretlint', secretlintCommand(project, ['a.txt']));
    expect(result.passed).toBe(false);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    showScanFailure([result]);
    const shown = errors.mock.calls.join('\n');
    errors.mockRestore();
    expect(shown).toContain('found potential secrets or could not run');
    expect(shown).toContain('Cannot find module');
  });
});

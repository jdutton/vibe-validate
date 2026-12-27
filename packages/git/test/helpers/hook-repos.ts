/**
 * Real repositories as git hooks meet them: a main worktree with a submodule
 * `lib`, and a linked worktree. No git variable is inherited until a test sets one.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir, normalizePath } from '@vibe-validate/utils';
import { afterAll, vi } from 'vitest';

import { execGitCommand } from '../../src/git-executor.js';

const FIXTURE_CONFIG = ['user.email=t@t', 'user.name=t', 'protocol.file.allow=always'].flatMap((setting) => ['-c', setting]);

export function fixtureGit(cwd: string, ...args: string[]): string {
  return execGitCommand([...FIXTURE_CONFIG, ...args], { cwd, scrubGitEnv: true, suppressStderr: true });
}

function createRepo(dir: string): string {
  mkdirSyncReal(join(dir, 'app'), { recursive: true });
  fixtureGit(dir, 'init', '-q');
  writeFileSync(join(dir, 'shared.txt'), 'shared\n');
  writeFileSync(join(dir, 'app', 'source.txt'), 'source\n');
  fixtureGit(dir, 'add', '--all');
  fixtureGit(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Remove a variable until `vi.unstubAllEnvs()`. */
export function unsetEnv(name: string): void {
  vi.stubEnv(name, '');
  delete process.env[name];
}

export interface HookRepos {
  scratch: string;
  main: string;
  linked: string;
  /** Leave the fixture and delete it */
  cleanup: () => void;
}

function createScratch(): string {
  return normalizePath(mkdtempSync(join(normalizedTmpdir(), 'vv-hook-repos-')));
}

/** Built once per test file and copied for each test: starting git is slow on Windows. */
let template: string | undefined;

function createTemplate(): string {
  const dir = createScratch();
  const main = createRepo(join(dir, 'main'));
  fixtureGit(main, 'submodule', 'add', '-q', createRepo(join(dir, 'library')), 'lib');
  fixtureGit(main, 'commit', '-q', '-m', 'add lib');
  return dir;
}

afterAll(() => {
  if (template !== undefined) rmSync(template, { recursive: true, force: true });
});

export function createHookRepos(): HookRepos {
  const startedIn = process.cwd();
  // Stubbed first, so vitest restores what an outer hook exported
  for (const name of Object.keys(process.env).filter((key) => key.startsWith('GIT_'))) {
    unsetEnv(name);
  }
  template ??= createTemplate();
  const scratch = createScratch();
  const main = join(scratch, 'main');
  cpSync(join(template, 'main'), main, { recursive: true });
  const linked = join(scratch, 'linked');
  fixtureGit(main, 'worktree', 'add', '-q', '-b', 'other', linked);
  const cleanup = (): void => {
    process.chdir(startedIn);
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  };
  return { scratch, main, linked, cleanup };
}

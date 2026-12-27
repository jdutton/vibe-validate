import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inProjectDir, inRepository } from '../../src/utils/project-dir.js';
import { CONFIG_FILE, initRepo, makeTempDir } from '../helpers/marker-fixture.js';

const originalCwd = process.cwd();
const INHERITED = { GIT_DIR: '../.git', GIT_WORK_TREE: '..', GIT_PREFIX: 'app/' };
let project: string;

beforeEach(() => {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith('GIT_'))) {
    vi.stubEnv(name, '');
    delete process.env[name];
  }
  project = makeTempDir('vv-project-dir-');
  initRepo(project, { [CONFIG_FILE]: '', 'app/source.txt': 'source\n' });
  process.chdir(join(project, 'app'));
  for (const [name, value] of Object.entries(INHERITED)) vi.stubEnv(name, value);
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  rmSync(project, { recursive: true, force: true });
});

function expectAsInherited(): void {
  expect(process.cwd()).toBe(join(project, 'app'));
  expect(process.env).toMatchObject(INHERITED);
}

describe('entering the repository a command works on', () => {
  it.each([
    ['inProjectDir: from the config directory', inProjectDir, () => project],
    ['inRepository: from where the command started', inRepository, () => join(project, 'app')],
  ])('%s, with absolute git variables, and everything back after a failure', async (_name, enter, directoryOf) => {
    const inside = async (): Promise<void> => {
      expect(process.cwd()).toBe(directoryOf());
      expect(process.env['GIT_DIR']).toBe(join(project, '.git'));
      expect(process.env['GIT_WORK_TREE']).toBe(project);
      throw new Error('the command failed');
    };
    await expect(enter(inside)).rejects.toThrow('the command failed');
    expectAsInherited();
  });

  it('removes the variables of another repository, and puts them back', async () => {
    const other = makeTempDir('vv-project-dir-other-');
    initRepo(other, { 'file.txt': 'other\n' });
    const names = await inRepository(async () => Object.keys(process.env).filter((name) => name in INHERITED), other);
    expect(names.filter((name) => name !== 'GIT_PREFIX')).toEqual([]);
    expectAsInherited();
    rmSync(other, { recursive: true, force: true });
  });
});

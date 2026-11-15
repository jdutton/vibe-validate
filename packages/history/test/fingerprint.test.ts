import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join, win32 } from 'node:path';

import { mkdirSyncReal, normalizedTmpdir, normalizePath } from '@vibe-validate/utils';
import { afterEach, describe, expect, it } from 'vitest';

import { effectiveWorkingDirectory, stepFingerprint, type FingerprintInput } from '../src/fingerprint.js';

/** A fixed step input; overrides vary one field at a time. */
function createInput(overrides: Partial<FingerprintInput> = {}): FingerprintInput {
  return {
    name: 'unit tests',
    command: 'pnpm test',
    effectiveCwd: 'packages/a',
    env: { NODE_ENV: 'test', CI: '1' },
    continueOnError: false,
    ...overrides,
  };
}

/** Fingerprint of a step with the given config dir and optional cwd, under a fixed top level. */
function fingerprintFor(configRel: string, cwd?: string): string {
  const topLevel = '/repo';
  const configDir = configRel === '.' ? topLevel : `${topLevel}/${configRel}`;
  return stepFingerprint(createInput({ effectiveCwd: effectiveWorkingDirectory({ topLevel, configDir, cwd }) }));
}

const tempDirs: string[] = [];

/** A real temp directory (resolved), removed after each test. */
function setupRealTempDir(): string {
  const dir = normalizePath(mkdtempSync(join(normalizedTmpdir(), 'vv-fp-')));
  tempDirs.push(dir);
  return dir;
}

/** True when the directory's file system ignores case (default macOS and Windows volumes). */
function isCaseInsensitive(dir: string): boolean {
  const probe = mkdirSyncReal(join(dir, 'CaseProbe'));
  return normalizePath(join(dir, 'caseprobe')) === probe;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('stepFingerprint', () => {
  it('matches the golden value for a fixed input', () => {
    // Golden value computed from this implementation. It pins the canonical
    // encoding: changing it means bumping the ledger record `v`.
    // Canonical form: ["unit tests","pnpm test","packages/a",[["CI","1"],["NODE_ENV","test"]],false]
    expect(stepFingerprint(createInput())).toBe('5e9706b81a34de8a6659a2fcf2f59e2c3ba3c8f74c649333cbae2e9da94c5120');
  });

  it('is a sha256 hex digest', () => {
    expect(stepFingerprint(createInput())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores timeout, description, suites, needs and phase', () => {
    const extras = { timeout: 30, description: 'x', suites: ['commit'], needs: ['build'], phase: 'Checks' };
    expect(stepFingerprint({ ...createInput(), ...extras } as FingerprintInput)).toBe(stepFingerprint(createInput()));
  });

  it('changes with continueOnError', () => {
    expect(stepFingerprint(createInput({ continueOnError: true }))).not.toBe(stepFingerprint(createInput()));
  });

  it('changes with name, command, effective dir and env', () => {
    const base = stepFingerprint(createInput());
    expect(stepFingerprint(createInput({ name: 'unit tests 2' }))).not.toBe(base);
    expect(stepFingerprint(createInput({ command: 'pnpm test --run' }))).not.toBe(base);
    expect(stepFingerprint(createInput({ effectiveCwd: '.' }))).not.toBe(base);
    expect(stepFingerprint(createInput({ env: { NODE_ENV: 'test', CI: '' } }))).not.toBe(base);
  });

  it('does not depend on env key order', () => {
    expect(stepFingerprint(createInput({ env: { CI: '1', NODE_ENV: 'test' } }))).toBe(stepFingerprint(createInput()));
  });

  it('treats an absent env like an empty one', () => {
    expect(stepFingerprint(createInput({ env: undefined }))).toBe(stepFingerprint(createInput({ env: {} })));
  });

  it('cannot be forged by moving text between fields', () => {
    const a = stepFingerprint(createInput({ name: 'a', command: 'b c' }));
    const b = stepFingerprint(createInput({ name: 'a b', command: 'c' }));
    expect(a).not.toBe(b);
  });

  it('3.3 #14: config . with cwd a and config a without cwd share a fingerprint', () => {
    expect(fingerprintFor('.', 'a')).toBe(fingerprintFor('a'));
  });

  it('3.3 #14: config a with cwd b and config a/b without cwd do not', () => {
    expect(fingerprintFor('a', 'b')).not.toBe(fingerprintFor('a/b'));
  });
});

describe('effectiveWorkingDirectory', () => {
  it('is . for a config at the top level and no cwd', () => {
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo' })).toBe('.');
  });

  it('is the config dir relative to the top level when cwd is absent', () => {
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo/packages/a' })).toBe('packages/a');
  });

  it('resolves cwd from the top level, not the config dir', () => {
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo/a', cwd: 'b' })).toBe('b');
  });

  it('normalizes cwd segments', () => {
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo', cwd: './a/../b/' })).toBe('b');
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo/x', cwd: '.' })).toBe('.');
  });

  it('effective dir uses forward slashes for a backslash cwd', () => {
    expect(effectiveWorkingDirectory({ topLevel: '/repo', configDir: '/repo', cwd: String.raw`packages\a` })).toBe(
      'packages/a',
    );
  });

  it('gives the same result for a config dir reached through a symlink', () => {
    const real = setupRealTempDir();
    const topLevel = mkdirSyncReal(join(real, 'repo'));
    mkdirSyncReal(join(topLevel, 'packages', 'a'), { recursive: true });
    const linkParent = setupRealTempDir();
    const link = join(linkParent, 'link');
    symlinkSync(topLevel, link, 'dir');

    const direct = effectiveWorkingDirectory({ topLevel, configDir: join(topLevel, 'packages', 'a') });
    const viaLink = effectiveWorkingDirectory({ topLevel, configDir: join(link, 'packages', 'a') });
    expect(direct).toBe('packages/a');
    expect(viaLink).toBe(direct);
  });

  it('gives the same result for a config dir spelled in another case on a case-insensitive volume', (ctx) => {
    const real = setupRealTempDir();
    if (!isCaseInsensitive(real)) {
      ctx.skip();
    }
    const topLevel = mkdirSyncReal(join(real, 'Repo'));
    mkdirSyncReal(join(topLevel, 'Packages', 'A'), { recursive: true });
    const configDir = join(real, 'repo', 'packages', 'a');
    expect(effectiveWorkingDirectory({ topLevel, configDir })).toBe('Packages/A');
  });

  it('handles Windows paths that differ by case and separator', () => {
    const args = { topLevel: 'C:/Users/Dev/Repo', configDir: String.raw`c:\users\dev\repo\packages\a` };
    expect(effectiveWorkingDirectory(args, win32)).toBe('packages/a');
    expect(effectiveWorkingDirectory({ ...args, cwd: String.raw`tools\b` }, win32)).toBe('tools/b');
    expect(effectiveWorkingDirectory({ topLevel: String.raw`C:\Repo`, configDir: 'c:/REPO' }, win32)).toBe('.');
  });
});

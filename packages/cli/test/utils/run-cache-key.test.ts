/**
 * Tests for the nested `vv run` cache key
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { encodeRunCacheKey, type TreeHash } from '@vibe-validate/git';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-validate/utils';
import { describe, it, expect } from 'vitest';

import { runCacheKeyFor, startsVibeValidate } from '../../src/utils/run-cache-key.js';

const A = 'a'.repeat(40) as TreeHash;
const B = 'b'.repeat(40) as TreeHash;

describe('runCacheKeyFor', () => {
  it('is the plain command+workdir key when there are no submodules (existing keys unchanged)', () => {
    expect(runCacheKeyFor('npm test', 'packages/cli', {})).toBe(encodeRunCacheKey('npm test', 'packages/cli'));
    expect(runCacheKeyFor('npm test', '', { submoduleHashes: {} })).toBe(encodeRunCacheKey('npm test', ''));
  });

  it('changes when a submodule hash changes (a change inside a submodule is a new key)', () => {
    const before = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': A } });
    const after = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': B } });

    expect(after).not.toBe(before);
    expect(before).not.toBe(encodeRunCacheKey('npm test', ''));
  });

  it('changes when a submodule is added', () => {
    const one = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': A } });
    const two = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': A, 'libs/b': B } });

    expect(two).not.toBe(one);
  });

  it('does not depend on the order submodules are listed in', () => {
    const ab = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': A, 'libs/b': B } });
    const ba = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/b': B, 'libs/a': A } });

    expect(ba).toBe(ab);
  });

  it('is safe in a git ref path', () => {
    const key = runCacheKeyFor('npm test', '', { submoduleHashes: { 'libs/a': A } });

    expect(key).toMatch(/^[0-9a-f-]+$/);
  });
});

describe('startsVibeValidate', () => {
  it.each([
    'vv sync-check',
    'vibe-validate state',
    'VV_DEBUG=1 vv state',
    'npx vibe-validate@latest doctor',
    'npx @vibe-validate/cli state',
    'npx @vibe-validate/cli@0.20.2 state',
    'node dist/bin.js state',
    'pnpm exec vv history list',
    'pnpm lint && vv watch-pr 12',
    'cd packages/cli;vv state',
    'sh -c "vv state"',
    'echo $(vv state)',
    './node_modules/.bin/vv state',
    '/usr/local/bin/vibe-validate state',
    String.raw`"C:\Users\me\npm\vv.cmd" state`,
    'node packages/cli/dist/bin.js state',
    'node "/opt/my tools/vibe-validate.js" state',
  ])('is true for %s', (command) => {
    expect(startsVibeValidate(command)).toBe(true);
  });

  it.each([
    'eslint .',
    'pnpm validate',
    'pnpm --filter @vibe-validate/core test',
    'cat vibe-validate.config.yaml',
    'node packages/vibe-validate/scripts/check.js',
    'npx vvv',
  ])('is false for %s', (command) => {
    expect(startsVibeValidate(command)).toBe(false);
  });

  it('is false for a directory named like vv', () => {
    const parent = mkdtempSync(join(normalizedTmpdir(), 'vv-named-'));
    const repository = join(parent, 'vibe-validate');
    mkdirSyncReal(repository);
    try {
      expect(startsVibeValidate(`cd ${repository} && npm test`)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true });
    }
  });
});

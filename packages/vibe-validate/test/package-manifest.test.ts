/**
 * What installing the published package brings with it.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
) as { dependencies: Record<string, string>; scripts: Record<string, string> };

describe('published package manifest', () => {
  it('should depend only on packages of this repository', () => {
    const foreign = Object.keys(manifest.dependencies).filter(name => !name.startsWith('@vibe-validate/'));

    expect(foreign).toEqual([]);
  });

  it('should run nothing when it is installed', () => {
    const installHooks = Object.keys(manifest.scripts).filter(name =>
      ['preinstall', 'install', 'postinstall'].includes(name)
    );

    expect(installHooks).toEqual([]);
  });
});

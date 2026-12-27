/**
 * `--suite` and positional arguments (spec 2.18): what each command accepts,
 * and what the user is told when it does not.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { VibeValidateConfig } from '@vibe-validate/config';
import { normalizedTmpdir } from '@vibe-validate/utils';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { addSuiteOption, rejectPositionalArgs, rejectTrailingSuite, resolveSuiteOrExit, validateCommandFor } from '../../src/utils/suite-option.js';
import { setupCommanderTestWithCapture, type CommanderTestEnvWithCapture } from '../helpers/commander-test-setup.js';
import { createSuiteConfig } from '../helpers/suite-fixtures.js';

let env: CommanderTestEnvWithCapture;

beforeEach(() => {
  env = setupCommanderTestWithCapture();
});

afterEach(() => {
  env.cleanup();
});

/** Parse `args` for a command that has the option; returns what its action received. */
function parseSuite(...args: string[]): unknown {
  let received: unknown;
  addSuiteOption(new Command('probe')).action((options: { suite?: string }) => {
    received = options.suite;
  }).parse(args, { from: 'user' });
  return received;
}

function expectExit1(act: () => unknown, message: string): void {
  expect(act).toThrow('process.exit(1)');
  expect(env.capturedError.join('\n')).toContain(message);
}

describe('addSuiteOption', () => {
  it.each([[['--suite', 'ci']], [['--suite=ci']]])('reads %j as suite ci', (args) => {
    expect(parseSuite(...args)).toBe('ci');
  });

  it('leaves the suite undefined when not given', () => {
    expect(parseSuite()).toBeUndefined();
  });
});

describe('rejectPositionalArgs', () => {
  it('accepts no arguments', () => {
    expect(() => rejectPositionalArgs([])).not.toThrow();
  });

  it.each([[['ci'], 'ci'], [['--suite', 'ci'], '--suite']])('exits 1 naming the first of %j', (args, first) => {
    expectExit1(
      () => rejectPositionalArgs(args),
      `unexpected argument '${first}'. --suite is read only before --; to select a suite pass --suite <S> ` +
        '(npm: npm run validate -- --suite <S>; pnpm, bun, yarn: pnpm validate --suite <S>)',
    );
  });
});

describe('rejectTrailingSuite', () => {
  it('accepts file names', () => {
    expect(() => rejectTrailingSuite(['a.ts', '--suites.md', 'suite'])).not.toThrow();
  });

  it.each([[['--suite', 'ci']], [['a.ts', '--suite=ci']]])('exits 1 on %j', (args) => {
    expectExit1(
      () => rejectTrailingSuite(args),
      '--suite is read only before --; to select a suite pass --suite <S> ' +
        '(npm: npm run pre-commit -- --suite <S>; pnpm, bun, yarn: pnpm pre-commit --suite <S>)',
    );
  });
});

describe('resolveSuiteOrExit', () => {
  const config: VibeValidateConfig = createSuiteConfig();

  it('returns a declared suite', () => {
    expect(resolveSuiteOrExit(config, 'commit', 'validate')).toBe('commit');
  });

  it.each([
    ['validate', 'default'],
    ['check', 'default'],
    ['state', 'default'],
    ['pre-commit', 'commit'],
  ] as const)('%s without --suite runs %s', (command, suite) => {
    expect(resolveSuiteOrExit(config, undefined, command)).toBe(suite);
  });

  it('exits 1 on an undeclared suite, listing the declared ones', () => {
    expectExit1(() => resolveSuiteOrExit(config, 'ci', 'validate'), 'unknown suite "ci"; declared suites: commit, default');
  });

  it('without a config file accepts only the default suite', () => {
    expect(resolveSuiteOrExit(null, undefined, 'state')).toBe('default');
    expect(resolveSuiteOrExit(null, 'default', 'state')).toBe('default');
    expectExit1(() => resolveSuiteOrExit(null, 'ci', 'state'), 'unknown suite "ci"; declared suites: default');
  });
});

describe('validateCommandFor', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(normalizedTmpdir(), 'vv-suite-option-'));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it.each([
    ['pnpm@9.15.0', 'pnpm validate --suite ci'],
    ['npm@10.0.0', 'npm run validate -- --suite ci'],
  ])('uses the %s form when the project has a validate script', (packageManager, expected) => {
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ packageManager, scripts: { validate: 'vv validate' } }));
    expect(validateCommandFor('ci', projectDir)).toBe(expected);
  });

  it('names vv itself when the project has no validate script to run', () => {
    expect(validateCommandFor('ci', projectDir)).toBe('vibe-validate validate --suite ci');
    expect(validateCommandFor('default', projectDir)).toBe('vibe-validate validate');
  });
});

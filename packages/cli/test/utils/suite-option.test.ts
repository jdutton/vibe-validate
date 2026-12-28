/**
 * `--suite` and positional arguments (spec 2.18): what each command accepts,
 * and what the user is told when it does not.
 */

import type { VibeValidateConfig } from '@vibe-validate/config';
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
  it.each([
    ['default', undefined, 'vibe-validate validate'],
    ['ci', undefined, 'vibe-validate validate --suite ci'],
    ['ci', { force: true }, 'vibe-validate validate --force --suite ci'],
  ])('suite %s with %j', (suite, options, expected) => {
    expect(validateCommandFor(suite, options)).toBe(expected);
  });
});

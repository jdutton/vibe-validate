/**
 * Shared helpers for validate command tests
 * Reduces duplication and improves maintainability
 *
 * For usage guidance, see ../CLAUDE.md
 */

import { expect } from 'vitest';

import type { CommanderTestEnv } from '../helpers/commander-test-setup.js';

/**
 * YAML Output Assertions
 */
export function expectYamlOutput(options: {
  stream?: 'stdout' | 'stderr';
  passed?: boolean;
  treeHash?: string;
  failedStep?: string;
  containsStrings?: string[];
}): void {
  const stream = options.stream === 'stderr' ? process.stderr : process.stdout;

  expect(stream.write).toHaveBeenCalledWith('---\n');

  if (options.passed !== undefined) {
    expect(stream.write).toHaveBeenCalledWith(
      expect.stringContaining(`passed: ${options.passed}`)
    );
  }

  if (options.treeHash) {
    expect(stream.write).toHaveBeenCalledWith(
      expect.stringContaining(`treeHash: ${options.treeHash}`)
    );
  }

  if (options.failedStep) {
    expect(stream.write).toHaveBeenCalledWith(
      expect.stringContaining(`failedStep: ${options.failedStep}`)
    );
  }

  if (options.containsStrings) {
    for (const str of options.containsStrings) {
      expect(stream.write).toHaveBeenCalledWith(expect.stringContaining(str));
    }
  }
}

/**
 * Console Output Assertions
 *
 * Factory pattern to reduce duplication in console assertion helpers
 */

/** Create console assertion helper */
function createConsoleAssertion(method: 'log' | 'error' | 'warn', negate = false) {
  return (message: string): void => {
    const assertion = expect(console[method]);
    const matcher = negate ? assertion.not : assertion;
    matcher.toHaveBeenCalledWith(expect.stringContaining(message));
  };
}

export const expectConsoleLog = createConsoleAssertion('log');
export const expectConsoleError = createConsoleAssertion('error');
export const expectNoConsoleError = createConsoleAssertion('error', true);
export const expectConsoleWarn = createConsoleAssertion('warn');
export const expectNoConsoleWarn = createConsoleAssertion('warn', true);

/**
 * Command Registration Assertions
 */

/** Check if validate command has specific option flag */
export function expectValidateOption(env: CommanderTestEnv, flags: string): void {
  const validateCmd = env.program.commands.find(cmd => cmd.name() === 'validate');
  const options = validateCmd?.options;
  expect(options?.some(opt => opt.flags === flags)).toBe(true);
}

/** Get validate command from program */
export function getValidateCommand(env: CommanderTestEnv): any {
  const commands = env.program.commands;
  return commands.find(cmd => cmd.name() === 'validate');
}

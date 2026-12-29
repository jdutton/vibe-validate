/**
 * A mistake in the arguments of a command must not end with exit code 0.
 *
 * Every case that could write or delete, were it accepted, has --dry-run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadAndRegisterCommand } from '../../src/command-registry.js';
import {
  executeCommandAndGetExitCode,
  setupCommanderTestWithCapture,
  type CommanderTestEnvWithCapture,
} from '../helpers/commander-test-setup.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn(() => { throw new Error('a command was started'); }) }));
vi.mock('node:child_process', async (importOriginal) => ({ ...await importOriginal<object>(), spawn }));
vi.mock('../../src/services/watch-pr-orchestrator.js', () => ({
  WatchPROrchestrator: class {
    buildResult = async (): Promise<never> => { throw new Error('GitHub was asked'); };
    buildResultForRun = this.buildResult;
  },
}));

const SCAFFOLD = ['--description', 'd', '--author', 'a', '--detection-pattern', 'E', '--dry-run'];

describe('a mistake in the arguments exits 1, names what is wrong and does nothing', () => {
  let env: CommanderTestEnvWithCapture;

  beforeEach(() => {
    env = setupCommanderTestWithCapture();
    spawn.mockClear();
  });
  afterEach(() => { env.cleanup(); });

  it.each([
    [['run', '--yaml', 'npm', 'test'], '--yaml'],
    [['run', '--force', '--bogus', 'npm', 'test'], '--bogus'],
    [['run', '-x', 'npm', 'test'], '-x'],
    [['run', '--head', 'x', 'npm', 'test'], '--head'],
    [['run', '--tail'], '--tail'],
    [['run'], 'command'],
    [['run', '--force'], 'command'],
    [['run', ''], 'command'],
    [['cleanup-temp', '--dry-run', '--older-than', 'abc'], '--older-than'],
    [['cleanup-temp', '--dry-run', '--older-than', '7x'], '--older-than'],
    [['cleanup-temp', '--dry-run', '--older-than=-1'], '--older-than'],
    [['watch-pr', '12x'], '12x'],
    [['watch-pr', '12', '--timeout', 'soon'], '--timeout'],
    [['watch-pr', '12', '--poll-interval', 'x'], '--poll-interval'],
    [['watch-pr', '12', '--run-id', '5x'], '5x'],
    [['create-extractor', 'ok', '--priority', 'x', ...SCAFFOLD], '--priority'],
    [['create-extractor', 'Bad_Name', ...SCAFFOLD], 'Bad_Name'],
    [['config', 'extra'], 'too many arguments'],
    [['snapshot', 'extra'], 'too many arguments'],
    [['history', 'list', 'extra'], 'too many arguments'],
    [['cleanup-temp', '--dry-run', 'extra'], 'too many arguments'],
    [['generate-workflow', '--dry-run', 'extra'], 'too many arguments'],
    [['init', '--dry-run', 'extra'], 'too many arguments'],
  ])('%j', async (args, named) => {
    await loadAndRegisterCommand(args[0] === 'cleanup-temp' ? 'cleanup' : args[0], env.program);

    expect(await executeCommandAndGetExitCode(env.program, args)).toBe(1);

    expect([...env.capturedStderr, ...env.capturedError].join('\n')).toContain(named);
    expect([...env.capturedStdout, ...env.capturedLog]).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });
});

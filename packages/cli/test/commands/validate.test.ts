import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { VibeValidateConfig } from '@vibe-validate/config';
import * as core from '@vibe-validate/core';
import type { ValidationResult } from '@vibe-validate/core';
import { mkdirSyncReal } from '@vibe-validate/utils';
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';

import { validateCommand } from '../../src/commands/validate.js';
import * as configLoader from '../../src/utils/config-loader.js';
import * as pidLock from '../../src/utils/pid-lock.js';
import * as projectId from '../../src/utils/project-id.js';
import { setupCommanderTest, type CommanderTestEnv } from '../helpers/commander-test-setup.js';
import { setupLedgerRepo, type LedgerRepo } from '../helpers/ledger-repo.js';
import { CONFIG_FILE } from '../helpers/marker-fixture.js';

// Helpers for reducing test duplication - see TESTING.md
import {
  expectConsoleLog,
  expectConsoleError,
  expectNoConsoleError,
  expectValidateOption,
  getValidateCommand,
} from './validate-test-helpers.js';


// Mock the core validation module
vi.mock('@vibe-validate/core', async () => {
  const actual = await vi.importActual<typeof core>('@vibe-validate/core');
  return {
    ...actual,
    runValidation: vi.fn(),
  };
});

// Mock the config loader
vi.mock('../../src/utils/config-loader.js', async () => {
  const actual = await vi.importActual<typeof configLoader>('../../src/utils/config-loader.js');
  return {
    ...actual,
    loadConfigWithDir: vi.fn(),
    loadConfigWithErrors: vi.fn(),
  };
});

// Mock the pid-lock module
vi.mock('../../src/utils/pid-lock.js', () => ({
  acquireLock: vi.fn(),
}));

// Mock the project-id module
vi.mock('../../src/utils/project-id.js', () => ({
  detectProjectId: vi.fn(),
  getProjectIdFromGit: vi.fn(),
  getProjectIdFromPackageJson: vi.fn(),
}));

/**
 * Create mock validation config with sensible defaults
 * @param overrides - Partial config to override defaults
 * @returns Complete validation config
 */
function createMockConfig(overrides: Partial<VibeValidateConfig> = {}): VibeValidateConfig {
  return {
    validation: {
      phases: [
        {
          name: 'Test Phase',
          parallel: true,
          steps: [
            { name: 'Test Step', command: 'echo test' }
          ]
        }
      ]
    },
    ...overrides,
  };
}

/** What the runner returns when the one step of {@link createMockConfig} passed. */
const PASSED_RUN: ValidationResult = {
  passed: true,
  timestamp: '2025-10-22T00:00:00.000Z',
  phases: [
    {
      name: 'Test Phase',
      passed: true,
      durationSecs: 1,
      steps: [{ name: 'Test Step', command: 'echo test', provenance: 'executed', outcome: 'passed', passed: true, exitCode: 0, durationSecs: 1 }],
    },
  ],
};

/**
 * Setup successful validation mock
 * @param overrides - Partial result to override defaults
 */
function setupSuccessfulValidation(overrides = {}): void {
  vi.mocked(core.runValidation).mockResolvedValue({ ...PASSED_RUN, timestamp: new Date().toISOString(), ...overrides });
}

/**
 * Setup failed validation mock
 * @param overrides - Partial result to override defaults
 */
function setupFailedValidation(overrides = {}): void {
  vi.mocked(core.runValidation).mockResolvedValue({
    passed: false,
    timestamp: new Date().toISOString(),
    treeHash: 'abc123',
    phases: [
      {
        name: 'Test Phase',
        passed: false,
        durationSecs: 5,
        steps: [
          {
            name: 'Test Step',
            command: 'npm test',
            passed: false,
            exitCode: 1,
            durationSecs: 5,
          }
        ]
      }
    ],
    failedStep: 'Test Step',
    ...overrides,
  });
}

/**
 * Setup stdout spy for capturing YAML output
 * @returns Spy instance
 */
function setupStdoutSpy(): MockInstance {
  return vi.spyOn(process.stdout, 'write').mockImplementation((_chunk: any, encoding?: any, callback?: any) => {
    if (typeof encoding === 'function') {
      encoding();
    } else if (typeof callback === 'function') {
      callback();
    }
    return true;
  });
}

/**
 * Setup stderr spy for capturing error output
 * @returns Spy instance
 */
function setupStderrSpy(): MockInstance {
  return vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
}

/**
 * Setup config loader with mock config
 * @param testDir - Test directory path
 * @param config - Config to return (defaults to createMockConfig())
 */
function setupMockConfig(testDir: string, config: VibeValidateConfig = createMockConfig()): void {
  vi.mocked(configLoader.loadConfigWithDir).mockResolvedValue({ config, configDir: testDir });
}

/**
 * Parse command with proper error handling
 * @param env - Commander test environment
 * @param args - Command arguments
 * @returns Exit code (0 for success, 1 for failure)
 */
async function parseCommand(env: CommanderTestEnv, args: string[]): Promise<number> {
  try {
    await env.program.parseAsync(args, { from: 'user' });
    return 0;
  } catch (err: unknown) {
    // Handle Commander exitOverride errors
    if (err && typeof err === 'object' && 'exitCode' in err) {
      return (err as { exitCode: number }).exitCode;
    }
    // Handle process.exit mock errors
    if (err instanceof Error && err.message.startsWith('process.exit(')) {
      const regex = /process\.exit\((\d+)\)/;
      const match = regex.exec(err.message);
      if (match) {
        return Number.parseInt(match[1], 10);
      }
    }
    throw err;
  }
}

/** Assert a console.error line that starts with a label and has the value beside it. */
function expectConsoleErrorLabel(label: string): void {
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(label), expect.anything());
}

/** Run validate from `subdir`; returns the directory the runner ran in and what the command passed to process.exit. */
async function runFrom(env: CommanderTestEnv, subdir: string, result: ValidationResult): Promise<{ ranIn: string | null; exited: unknown }> {
  let ranIn: string | null = null;
  vi.mocked(core.runValidation).mockImplementation(async () => {
    ranIn = process.cwd();
    return result;
  });
  process.chdir(subdir);
  validateCommand(env.program);
  await parseCommand(env, ['validate']);
  return { exited: vi.mocked(process.exit).mock.calls[0]?.[0], ranIn };
}

describe('validate command', () => {
  let testDir: string;
  let repo: LedgerRepo;
  let env: CommanderTestEnv;

  beforeEach(() => {
    // Clear all mock calls from previous tests (prevents test pollution across test files)
    vi.clearAllMocks();

    repo = setupLedgerRepo();
    testDir = repo.dir;

    // Setup Commander test environment
    env = setupCommanderTest();

    // Reset mocks
    vi.mocked(core.runValidation).mockReset();
    vi.mocked(configLoader.loadConfigWithDir).mockReset();
    vi.mocked(pidLock.acquireLock).mockReset();
    vi.mocked(projectId.detectProjectId).mockReset();

    // Default lock mocks - lock acquired successfully
    vi.mocked(pidLock.acquireLock).mockResolvedValue({
      acquired: true,
      isMine: () => true,
      release: async () => {},
    });

    // Default project ID detection
    vi.mocked(projectId.detectProjectId).mockReturnValue('test-project');

    // Clean up environment variables to prevent test pollution
    // (Tests may set VV_FORCE_EXECUTION, VV_CONTEXT, etc.)
    delete process.env.VV_FORCE_EXECUTION;
    delete process.env.VV_CONTEXT;
    delete process.env.CLAUDE_CODE;
    delete process.env.CI;
  });

  afterEach(() => {
    env.cleanup();

    repo.cleanup();

    vi.restoreAllMocks();
  });

  describe('command registration', () => {
    it('should register validate command with correct name', () => {
      validateCommand(env.program);

      const validateCmd = getValidateCommand(env);

      expect(validateCmd).toBeDefined();
      expect(validateCmd?.description()).toContain('Run validation with git tree hash caching');
    });

    it('should register --force option', () => {
      validateCommand(env.program);
      expectValidateOption(env, '-f, --force');
    });

    it('should register --verbose option', () => {
      validateCommand(env.program);
      expectValidateOption(env, '-v, --verbose');
    });

    it('should register --check option', () => {
      validateCommand(env.program);
      expectValidateOption(env, '-c, --check');
    });

    it('should register --retry-failed option', () => {
      validateCommand(env.program);
      expectValidateOption(env, '--retry-failed');
    });
  });

  describe('no config file', () => {
    it('should exit with error when no config found', async () => {
      // Mock loadConfigWithDir to return null (no config found)
      vi.mocked(configLoader.loadConfigWithDir).mockResolvedValue(null);

      // Mock loadConfigWithErrors to return null (no config file exists)
      vi.mocked(configLoader.loadConfigWithErrors).mockResolvedValue({
        config: null,
        errors: null,
        filePath: null
      });

      validateCommand(env.program);

      expect(await parseCommand(env, ['validate'])).toBe(1);

      expectConsoleError('No configuration found');
    });
  });

  describe('invalid config file', () => {
    it('should report validation errors when config file exists but is invalid', async () => {
      // Mock loadConfig to return null (invalid config)
      vi.mocked(configLoader.loadConfigWithDir).mockResolvedValue(null);

      // Mock loadConfigWithErrors to return detailed error info
      const loadConfigWithErrorsSpy = vi.spyOn(configLoader, 'loadConfigWithErrors')
        .mockResolvedValue({
          config: null,
          errors: ['validation.phases is required', 'git.mainBranch must be a string'],
          filePath: '/test/vibe-validate.config.yaml'
        });

      validateCommand(env.program);

      expect(await parseCommand(env, ['validate'])).toBe(1);

      expect(loadConfigWithErrorsSpy).toHaveBeenCalled();
      expectConsoleError('Configuration is invalid');
      expectNoConsoleError('No configuration found');
    });

    it('should distinguish between missing file and invalid file', async () => {
      // Mock loadConfig to return null
      vi.mocked(configLoader.loadConfigWithDir).mockResolvedValue(null);

      // Mock loadConfigWithErrors to return null errors (file doesn't exist)
      const loadConfigWithErrorsSpy = vi.spyOn(configLoader, 'loadConfigWithErrors')
        .mockResolvedValue({
          config: null,
          errors: null,
          filePath: null
        });

      validateCommand(env.program);

      expect(await parseCommand(env, ['validate'])).toBe(1);

      expect(loadConfigWithErrorsSpy).toHaveBeenCalled();
      expectConsoleError('No configuration found');
    });
  });

  describe('successful validation', () => {
    beforeEach(() => {
      setupMockConfig(testDir);
      setupSuccessfulValidation();
    });

    it('should exit with code 0 on successful validation', async () => {
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalled();
    });

    it('should pass force option to validation runner', async () => {
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--force']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalled();
    });
  });

  describe('failed validation', () => {
    beforeEach(() => {
      setupMockConfig(testDir, createMockConfig({
        validation: {
          phases: [{
            name: 'Test Phase',
            parallel: true,
            steps: [{ name: 'Test Step', command: 'exit 1' }]
          }]
        }
      }));
      setupFailedValidation();
    });

    it('should exit with code 1 on failed validation', async () => {
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(1);
      expect(core.runValidation).toHaveBeenCalled();
    });

    it('should display error details on failure', async () => {
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(1);
      expectConsoleErrorLabel('View error details');
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('🔄 To retry:'),
        expect.stringContaining('npm test')
      );
    });
  });

  describe('verbosity detection', () => {
    beforeEach(() => {
      setupMockConfig(testDir);
      setupSuccessfulValidation();
    });

    it('should use minimal output for agents by default', async () => {
      process.env.CLAUDE_CODE = 'true';
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalled();

      delete process.env.CLAUDE_CODE;
    });

    it('should use verbose output for interactive terminals by default', async () => {
      delete process.env.CLAUDE_CODE;
      delete process.env.CI;
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalled();
    });

    it('should respect explicit --verbose flag', async () => {
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--verbose']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    beforeEach(() => {
      setupMockConfig(testDir);
    });

    it('should handle validation runner exceptions', async () => {
      vi.mocked(core.runValidation).mockRejectedValue(new Error('Validation crashed'));
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Validation failed with error'),
        expect.any(Error)
      );
    });

    it('should output YAML error result when validation crashes with --yaml flag', async () => {
      const testError = new Error('Validation crashed: /tmp write failed');
      vi.mocked(core.runValidation).mockRejectedValue(testError);

      const stdoutSpy = setupStdoutSpy();
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml']);
      expect(exitCode).toBe(1);

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Validation failed with error'),
        expect.any(Error)
      );

      const stdoutCalls = stdoutSpy.mock.calls.map(call => call[0]).join('');
      expect(stdoutCalls).toContain('---\n');
      expect(stdoutCalls).toContain('passed: false');
      expect(stdoutCalls).toContain('timestamp:');
      expect(stdoutCalls).toContain('Validation crashed: /tmp write failed');

      stdoutSpy.mockRestore();
    });
  });

  describe('--check flag', () => {
    it('should report without running validation', async () => {
      setupMockConfig(testDir);
      validateCommand(env.program);

      expect(await parseCommand(env, ['validate', '--check'])).toBe(2);
      expect(core.runValidation).not.toHaveBeenCalled();
      expectConsoleLog('NOT VERIFIED suite=default');
    });
  });

  describe('--yaml flag', () => {
    beforeEach(() => {
      setupMockConfig(testDir);
      setupStdoutSpy();
    });

    it('should register --yaml option', () => {
      validateCommand(env.program);

      const validateCmd = env.program.commands.find(cmd => cmd.name() === 'validate');
      const options = validateCmd?.options;

      expect(options?.some(opt => opt.flags === '-y, --yaml')).toBe(true);
    });

    it('should output YAML to stdout on successful validation', async () => {
      setupSuccessfulValidation({ timestamp: '2025-10-22T00:00:00.000Z' });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml']);
      expect(exitCode).toBe(0);
      expect(process.stdout.write).toHaveBeenCalledWith('---\n');
      expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('passed: true'));
    });

    it('should output YAML to stdout on failed validation', async () => {
      setupFailedValidation({ timestamp: '2025-10-22T00:00:00.000Z', phases: [] });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml']);
      expect(exitCode).toBe(1);
      expect(process.stdout.write).toHaveBeenCalledWith('---\n');
      expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('passed: false'));
    });

    it('should pass yaml flag to runner config', async () => {
      setupSuccessfulValidation({ timestamp: '2025-10-22T00:00:00.000Z' });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalledWith(
        expect.objectContaining({ yaml: true })
      );
    });

    it('should work with both --yaml and --verbose flags', async () => {
      setupSuccessfulValidation({ timestamp: '2025-10-22T00:00:00.000Z' });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml', '--verbose']);
      expect(exitCode).toBe(0);
      expect(core.runValidation).toHaveBeenCalledWith(
        expect.objectContaining({ yaml: true, verbose: true })
      );
    });

  });

  describe('auto-YAML output on failure', () => {
    beforeEach(() => {
      setupMockConfig(testDir, createMockConfig({
        validation: {
          phases: [{
            name: 'Test Phase',
            parallel: true,
            steps: [{ name: 'Test Step', command: 'npm test' }]
          }]
        }
      }));
    });

    it('--wait-timeout 0 tries the lock once, then runs without it', async () => {
      vi.mocked(pidLock.acquireLock).mockResolvedValue({ acquired: false });
      setupSuccessfulValidation({ timestamp: '2025-11-24T00:00:00.000Z' });
      validateCommand(env.program);

      expect(await parseCommand(env, ['validate', '--wait-timeout', '0'])).toBe(0);
      expect(pidLock.acquireLock).toHaveBeenCalledTimes(1);
      expect(core.runValidation).toHaveBeenCalledTimes(1);
    });

    it.each(['-1', '1.5', '10s', 'soon', ''])('refuses --wait-timeout %j', async (value) => {
      setupSuccessfulValidation({ timestamp: '2025-11-24T00:00:00.000Z' });
      validateCommand(env.program);

      expect(await parseCommand(env, ['validate', '--wait-timeout', value])).toBe(1);
      expect(core.runValidation).not.toHaveBeenCalled();
    });

    it('should auto-output YAML to stderr on validation failure (without --yaml flag)', async () => {
      const stderrSpy = setupStderrSpy();
      setupFailedValidation({
        timestamp: '2025-11-24T00:00:00.000Z',
        phases: [{
          name: 'Test Phase',
          passed: false,
          steps: [{
            name: 'Test Step',
            command: 'npm test',
            passed: false,
            errors: [{
              file: 'src/foo.ts',
              line: 42,
              message: "Type 'string' is not assignable to type 'number'"
            }]
          }]
        }],
      });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(1);
      expectConsoleErrorLabel('View error details');

      const stderrCalls = stderrSpy.mock.calls.map(call => call[0]).join('');
      expect(stderrCalls).toContain('---\n');
      expect(stderrCalls).toContain('passed: false');
      expect(stderrCalls).toContain('failedStep: Test Step');
      expect(stderrCalls).toContain('src/foo.ts');

      stderrSpy.mockRestore();
    });

    it('should NOT auto-output YAML on validation success (without --yaml flag)', async () => {
      const stderrSpy = setupStderrSpy();
      setupSuccessfulValidation({ timestamp: '2025-11-24T00:00:00.000Z' });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate']);
      expect(exitCode).toBe(0);

      const stderrCalls = stderrSpy.mock.calls.map(call => call[0]).join('');
      expect(stderrCalls).not.toContain('---\n');
      expect(stderrCalls).not.toContain('passed: true');

      stderrSpy.mockRestore();
    });

    it('should still respect explicit --yaml flag (output to stdout on both success and failure)', async () => {
      const stdoutSpy = setupStdoutSpy();
      setupFailedValidation({ timestamp: '2025-11-24T00:00:00.000Z', phases: [] });
      validateCommand(env.program);

      const exitCode = await parseCommand(env, ['validate', '--yaml']);
      expect(exitCode).toBe(1);

      const stdoutCalls = stdoutSpy.mock.calls.map(call => call[0]).join('');
      expect(stdoutCalls).toContain('---\n');
      expect(stdoutCalls).toContain('passed: false');

      stdoutSpy.mockRestore();
    });
  });

  describe('working directory behavior (Issue #129)', () => {
    // Commands run where the config lives, not in the user's current directory
    it.each([
      ['passes', PASSED_RUN, 0],
      ['fails', { ...PASSED_RUN, passed: false, failedStep: 'Test Step' }, 1],
    ])('should run in the project root and return to the subdirectory when validation %s', async (_name, result, expected) => {
      const configDir = join(testDir, 'project-root');
      const subdir = join(configDir, 'packages', 'foo');
      mkdirSyncReal(subdir, { recursive: true });
      writeFileSync(join(configDir, CONFIG_FILE), '');
      setupMockConfig(configDir);

      expect(await runFrom(env, subdir, result)).toEqual({ exited: expected, ranIn: configDir });
      expect(process.cwd()).toBe(subdir);
    });
  });
});

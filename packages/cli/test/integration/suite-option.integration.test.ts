/**
 * `--suite`, positional arguments and configuration errors through the real CLI
 * (spec 2.18), in real repositories.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeValidateConfig } from '@vibe-validate/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { cleanupTempTestDir, setupTestEnvironment } from '../helpers/integration-setup-helpers.js';
import { executeWrapperSync } from '../helpers/test-command-runner.js';

const CONFIG_FILE = 'vibe-validate.config.yaml';
const OFFLINE_HOOK = { baseBranchSync: 'off', trackingBranchSync: 'off', secretScanning: { enabled: false } };

/** One step whose output shows it ran. */
const PLAIN_CONFIG = {
  validation: { phases: [{ name: 'Checks', steps: [{ name: 'probe', command: 'node --version' }] }] },
  hooks: { preCommit: OFFLINE_HOOK },
  ci: { dependencyLockCheck: { runOn: 'disabled' } },
};

const SUITE_CONFIG = {
  ...PLAIN_CONFIG,
  validation: {
    suites: { commit: {}, default: { includes: ['commit'] } },
    phases: [{ name: 'Checks', steps: [{ name: 'probe', command: 'node --version', suites: ['commit'] }] }],
  },
  hooks: { preCommit: { ...OFFLINE_HOOK, suite: 'commit' } },
};

/** `suites` without a `default`: a startup error. */
const INVALID_CONFIG = { ...PLAIN_CONFIG, validation: { ...PLAIN_CONFIG.validation, suites: { commit: {} } } };

/** Two startup errors: `runScope`, which suites replace, and a suite nobody declared. */
const RUN_SCOPE_CONFIG = {
  ...SUITE_CONFIG,
  validation: {
    ...SUITE_CONFIG.validation,
    phases: [{
      name: 'Checks',
      steps: [
        { name: 'audit', command: 'node --version', suites: ['commit'], runScope: 'ci' },
        { name: 'lint', command: 'node --version', suites: ['nope'] },
      ],
    }],
  },
};

const repos: string[] = [];

function createRepo(name: string, config: object | null): string {
  const dir = setupTestEnvironment(`vv-suite-${name}`);
  repos.push(dir);
  if (config) writeFileSync(join(dir, CONFIG_FILE), yaml.stringify(config));
  return dir;
}

function vv(cwd: string, ...args: string[]): { exitCode: number | null; output: string } {
  const result = executeWrapperSync(args, { cwd });
  return { exitCode: result.status, output: result.stdout + result.stderr };
}

/** Exit 1 with `message`, and the step never ran. */
function expectRefused(run: { exitCode: number | null; output: string }, message: string): void {
  expect(run.output).toContain(message);
  expect(run.exitCode, run.output).toBe(1);
  expect(run.output).not.toContain('probe');
}

let plain: string;
let suites: string;
let invalid: string;
let bare: string;
let runScope: string;

beforeAll(() => {
  plain = createRepo('plain', PLAIN_CONFIG);
  suites = createRepo('declared', SUITE_CONFIG);
  invalid = createRepo('invalid', INVALID_CONFIG);
  bare = createRepo('bare', null);
  runScope = createRepo('run-scope', RUN_SCOPE_CONFIG);
  expect(existsSync(join(plain, CONFIG_FILE))).toBe(true);
});

afterAll(() => {
  for (const dir of repos) cleanupTempTestDir(dir);
});

describe('stray positional arguments', () => {
  it.each([
    [['validate', 'ci'], 'ci'],
    [['state', 'ci'], 'ci'],
    [['validate', '--', '--suite', 'ci'], '--suite'],
    [['validate', '--check', 'ci'], 'ci'],
  ])('vv %j exits 1 and runs nothing', (args, first) => {
    expectRefused(vv(plain, ...args), `unexpected argument '${first}'. --suite is read only before --`);
  });

  it('pre-commit accepts the file names a hook manager appends', () => {
    const run = vv(plain, 'pre-commit', 'a.ts', 'b.ts');
    expect(run.exitCode, run.output).toBe(0);
  });
});

describe('pre-commit given --suite after --', () => {
  it.each([
    [['--', '--suite', 'default']],
    [['--', '--suite=nope']],
    [['a.ts', '--', 'b.ts', '--suite', 'commit']],
  ])('vv pre-commit %j exits 1 and runs nothing', (args) => {
    expectRefused(vv(suites, 'pre-commit', ...args), '--suite is read only before --');
  });
});

describe('--suite', () => {
  it.each([
    [['validate', '--suite', 'nope']],
    [['validate', '--check', '--suite', 'nope']],
    [['pre-commit', '--suite', 'nope']],
    [['state', '--suite', 'nope']],
  ])('vv %j exits 1 and lists the declared suites', (args) => {
    expectRefused(vv(suites, ...args), 'unknown suite "nope"; declared suites: commit, default');
  });

  it.each([
    [['validate', '--suite', 'commit']],
    [['validate', '--suite=commit']],
    [['pre-commit', '--suite', 'default']],
    [['state', '--suite', 'commit']],
  ])('vv %j accepts a declared suite', (args) => {
    const run = vv(suites, ...args);
    expect(run.exitCode, run.output).toBe(0);
  });

  it('--suite default is accepted when the config declares no suites', () => {
    expect(vv(plain, 'validate', '--suite', 'default').exitCode).toBe(0);
  });
});

describe('no configuration file', () => {
  it('vv state still reports, with --suite default too', () => {
    expect(vv(bare, 'state').exitCode).toBe(0);
    expect(vv(bare, 'state', '--suite', 'default').exitCode).toBe(0);
  });

  it('vv state refuses any other suite', () => {
    expectRefused(vv(bare, 'state', '--suite', 'ci'), 'unknown suite "ci"; declared suites: default');
  });

  it.each(['validate', 'pre-commit'])('vv %s says no configuration was found', (command) => {
    expectRefused(vv(bare, command), 'No configuration found');
  });
});

describe('an invalid configuration', () => {
  it.each([
    [['validate']],
    [['validate', '--check']],
    [['pre-commit']],
    [['state', '--suite', 'commit']],
    [['generate-workflow', '--dry-run']],
  ])('vv %j reports it as invalid with its errors, never as missing', (args) => {
    const run = vv(invalid, ...args);
    expectRefused(run, 'Configuration is invalid');
    expect(run.output).toContain('default');
    expect(run.output).not.toContain('No configuration found');
  });

  it('vv sync-check says its git settings were ignored, and keeps its exit code', () => {
    const run = vv(invalid, 'sync-check');
    expect(run.output).toContain('Configuration is invalid');
    expect(run.exitCode).toBe(0);
  });

  it('vv state without --suite still reports', () => {
    expect(vv(invalid, 'state').exitCode).toBe(0);
  });
});

describe('a configuration that still sets runScope', () => {
  it.each([[['validate']], [['config', '--validate']], [['doctor']]])('vv %j prints what replaces it beside every other error, and exits 1', (args) => {
    const parsed = safeValidateConfig(RUN_SCOPE_CONFIG);
    const errors = parsed.success ? [] : parsed.errors;
    expect(errors).toHaveLength(2);

    const run = vv(runScope, ...args);
    expect(run.exitCode, run.output).toBe(1);
    for (const error of errors) expect(run.output).toContain(error);
    expect(run.output).toContain('runScope (step "audit") is replaced by suites');
    expect(run.output).toContain('unknown suite "nope" in step "lint" suites');
    expect(run.output).not.toContain('Unrecognized key');
    expect(run.output).not.toContain('Running Checks');
  });
});

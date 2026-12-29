/**
 * Tests for config command error reporting
 *
 * Verifies that the config command shows detailed validation errors
 * when given invalid configuration files.
 */

import { normalizePath } from '@vibe-validate/utils';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { executeCommand } from '../helpers/test-command-runner.js';
import {
  createTempTestDir,
  cleanupTempTestDir,
  writeTestConfig,
} from '../helpers/test-fixtures.js';

/** The bulleted lines between two headings. */
function errorBullets(output: string, from: string, to: string): string[] {
  const section = output.slice(output.indexOf(from), output.indexOf(to));
  return section.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('•'));
}

describe('config command error reporting (regression tests)', () => {
  // Note: Previously skipped on Windows due to command parser bug (Issue #86)
  // Fixed: Command parser now preserves Windows paths correctly
  let testDir: string;
  // normalizePath resolves to absolute and handles Windows 8.3 short names
  const cliPath = normalizePath(__dirname, '../../dist/bin.js');

  beforeEach(() => {
    testDir = createTempTestDir('vibe-validate-config-errors');
  });

  afterEach(() => {
    cleanupTempTestDir(testDir);
  });

  describe('invalid config with missing required fields', () => {
    it('should show detailed validation errors', () => {
      // Create invalid config - missing validation.phases
      const invalidConfig = `
validation:
  # Missing required phases field
git:
  mainBranch: main
`;
      writeTestConfig(testDir, invalidConfig);

      const result = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });

      // Should show error header
      expect(result.output).toContain('Configuration is invalid');
      expect(result.output).toContain('vibe-validate.config.yaml');

      // Should show specific validation error
      expect(result.output).toContain('Validation errors:');
      expect(result.output).toContain('validation');

      // Should show helpful suggestions
      expect(result.output).toContain('Suggestions:');
      expect(result.output).toContain('YAML syntax');
      expect(result.output).toContain('config-templates');

      // Should exit with error code
      expect(result.exitCode).toBe(1);
    });
  });

  describe('invalid config with wrong types', () => {
    it('should show type mismatch errors', () => {
      // Create config with wrong types
      const invalidConfig = `
validation:
  phases:
    - name: Test
      parallel: true
      steps: []
git:
  mainBranch: 123  # Should be string
  autoSync: "yes"  # Should be boolean
`;
      writeTestConfig(testDir, invalidConfig);

      const result = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });

      // Should show specific field errors
      expect(result.output).toContain('git.mainBranch');
      expect(result.output).toContain('Expected string, received number');
      expect(result.exitCode).toBe(1);
    });
  });

  describe('invalid config with unknown fields', () => {
    it('should show unrecognized key errors', () => {
      // Create config with unknown fields
      const invalidConfig = `
validation:
  phases: []
git:
  mainBranch: main
  unknownField: value  # Not in schema
`;
      writeTestConfig(testDir, invalidConfig);

      const result = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });

      // Should show unrecognized key error
      expect(result.output).toContain('Unrecognized key');
      expect(result.output).toContain('unknownField');
      expect(result.exitCode).toBe(1);
    });
  });

  describe('invalid YAML syntax', () => {
    it('should show YAML parse errors', () => {
      // Create file with invalid YAML syntax
      const invalidYaml = `
validation:
  phases:
    - name: Test
      parallel true  # Missing colon
      steps: []
`;
      writeTestConfig(testDir, invalidYaml);

      const result = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });

      // Should mention YAML syntax error
      expect(result.output).toContain('Configuration is invalid');
      expect(result.exitCode).toBe(1);
    });
  });

  describe('valid config', () => {
    it('should validate successfully', () => {
      // Create valid minimal config
      const validConfig = `
validation:
  phases:
    - name: Test
      parallel: false
      steps:
        - name: Echo
          command: echo test
`;
      writeTestConfig(testDir, validConfig);

      const result = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });

      expect(result.output).toContain('Configuration is valid');
      expect(result.exitCode).toBe(0);
    });
  });

  describe('many errors', () => {
    it('should show every error, as doctor does', () => {
      writeTestConfig(testDir, `
validation:
  phases:
    - name: 123
      parallel: "yes"
      steps: "not-array"
git:
  mainBranch: 456
  autoSync: "no"
  unknownField1: val
ci:
  suite: missing
`);

      const config = executeCommand(`node "${cliPath}" config --validate`, { cwd: testDir });
      const doctor = executeCommand(`node "${cliPath}" doctor`, { cwd: testDir });
      expect(config.exitCode).toBe(1);

      const errors = errorBullets(config.output, 'Validation errors:', 'Suggestions:');
      expect(errors.length).toBeGreaterThan(5);
      expect(errorBullets(doctor.output, 'validation errors:', 'Fix validation errors')).toEqual(errors);
    });
  });
});

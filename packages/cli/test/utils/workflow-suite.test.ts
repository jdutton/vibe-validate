import { describe, expect, it } from 'vitest';

import { getValidateCommand, type PackageManager } from '../../src/utils/package-manager-commands.js';
import { findValidateWithoutSuite } from '../../src/utils/workflow-suite.js';

/** A workflow whose steps run `commands`, one step each. */
function workflowOf(...commands: string[]): string {
  return ['on: push', 'jobs:', '  v:', '    runs-on: ubuntu-latest', '    steps:', ...commands.map((command) => `      - run: ${command}`)].join('\n') + '\n';
}

/** What is reported of a workflow with a single `run: <command>`. */
function reported(command: string): string[] {
  return findValidateWithoutSuite(workflowOf(command)).map((found) => found.command);
}

describe('findValidateWithoutSuite', () => {
  it.each<PackageManager>(['npm', 'pnpm', 'yarn', 'bun'])('accepts what the generator writes for %s, and reports it without the suite', (pm) => {
    expect(reported(getValidateCommand(pm, 'full'))).toEqual([]);
    expect(reported(getValidateCommand(pm))).toEqual([getValidateCommand(pm)]);
  });

  it.each([
    'pnpm validate --suite=full',
    'pnpm run validate --suite full',
    'pnpm --silent validate --verbose --suite full',
    'bun run validate --suite full',
    'bun run validate -- --suite full',
    'yarn validate --suite full',
    'npm run validate -- --verbose --suite=full',
    'npx vibe-validate validate --suite full',
    'npx vibe-validate@0.21.0 validate --suite full',
    'pnpm exec vv validate --suite full',
    'npm exec -- vv validate --suite full',
    './node_modules/.bin/vv validate --suite full',
  ])('accepts %s', (command) => {
    expect(reported(command)).toEqual([]);
  });

  it.each([
    'npm run validate --suite full',
    'npm run validate --suite=full',
    'pnpm validate -- --suite full',
    'vv validate',
    'npx vibe-validate validate --yaml',
    'CI=1 pnpm validate',
    'pnpm --filter app validate',
    'vv run pnpm validate',
  ])('reports %s, whose suite does not reach vv', (command) => {
    expect(reported(command)).toEqual([command]);
  });

  it.each([
    'pnpm validate:docs',
    'pnpm exec turbo validate',
    'npm install validate',
    'vv state',
    'vv history list',
    'echo "Now run pnpm validate"',
    'echo now run pnpm validate',
    'pnpm lint # not pnpm validate',
  ])('ignores %s', (command) => {
    expect(reported(command)).toEqual([]);
  });

  it.each([
    ['npm run validate --suite full', 'npm run validate -- --suite full'],
    ['pnpm validate -- --suite full', 'pnpm validate --suite full'],
    ['bun run validate --yaml', 'bun run validate --suite full'],
    ['npx vibe-validate validate --yaml', 'npx vibe-validate validate --suite full'],
    ['(pnpm validate)', 'pnpm validate --suite full'],
    ['npm exec -- vv validate', 'npm exec -- vv validate --suite full'],
  ])('for %s suggests %s, which it accepts', (command, expected) => {
    const [found] = findValidateWithoutSuite(workflowOf(command));
    expect(found?.withSuite('full')).toBe(expected);
    expect(reported(expected)).toEqual([]);
  });

  it('names the line of each command in a block, and joins continued lines', () => {
    const workflow = [
      'on: push',
      'jobs:',
      '  v:',
      '    defaults:',
      '      run:',
      '        shell: bash',
      '    steps:',
      '      - name: Validate',
      '        run: |',
      '          pnpm install',
      '          # pnpm validate',
      '          pnpm build && pnpm validate',
      '          pnpm validate \\',
      '            --suite full',
      '          npm run validate || exit 1',
      '      - run: >-',
      '          pnpm validate',
      '          --suite full',
      '',
    ].join('\n');

    expect(findValidateWithoutSuite(workflow)).toMatchObject([
      { line: 12, command: 'pnpm validate' },
      { line: 15, command: 'npm run validate' },
    ]);
    expect(findValidateWithoutSuite(workflow.replaceAll('\n', '\r\n')).map(({ line }) => line)).toEqual([12, 15]);
  });
});

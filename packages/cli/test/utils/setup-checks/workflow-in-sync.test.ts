/** The workflow that init writes is the one that generate-workflow writes and doctor expects. */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createTempTestDir } from '@vibe-validate/utils/test-helpers';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { checkSync, ciConfigToWorkflowOptions } from '../../../src/commands/generate-workflow.js';
import { loadConfig } from '../../../src/utils/config-loader.js';
import { WorkflowSetupCheck } from '../../../src/utils/setup-checks/workflow-check.js';

const CONFIG = `git:
  mainBranch: main
validation:
  phases:
    - name: Test
      steps: [{ name: Test, command: echo test }]
`;

let project: string;

beforeEach(async () => {
  project = await createTempTestDir();
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

it.each([
  ['nothing to go by', {}, '', '22'],
  ['engines in package.json', { engines: { node: '>=24' } }, '', '24'],
  ['ci in the configuration', {}, 'ci:\n  nodeVersions: ["20", "24"]\n  os: [ubuntu-latest, macos-latest]\n  packageManager: yarn\n', 'yarn'],
])('with %s', async (_name, packageJson, ci, expected) => {
  writeFileSync(join(project, 'package.json'), JSON.stringify(packageJson));
  writeFileSync(join(project, 'vibe-validate.config.yaml'), CONFIG + ci);

  await new WorkflowSetupCheck().fix({ cwd: project });

  const workflow = join(project, '.github', 'workflows', 'validate.yml');
  const config = await loadConfig(project);
  if (!config) throw new Error('unusable configuration');
  expect(checkSync(config, { ...ciConfigToWorkflowOptions(config), projectRoot: project }, workflow)).toEqual({ inSync: true });
  expect(readFileSync(workflow, 'utf8')).toContain(expected);
});

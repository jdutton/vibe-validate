/**
 * Shared test helpers: load YAML text through the real loader.
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createTempTestDir } from '@vibe-validate/utils/test-helpers';
import { afterAll, beforeAll } from 'vitest';

import { loadConfigFromFile } from '../src/loader.js';
import type { VibeValidateConfig } from '../src/schema.js';

/** Write YAML text to `<dir>/<name>/vibe-validate.config.yaml` and load it through the real loader. */
export async function loadYamlText(dir: string, name: string, text: string): Promise<VibeValidateConfig> {
  const caseDir = join(dir, name);
  await mkdir(caseDir, { recursive: true });
  const path = join(caseDir, 'vibe-validate.config.yaml');
  await writeFile(path, text);
  return loadConfigFromFile(path);
}

/** The names of a selection's steps, phase by phase. */
export function stepNames(phases: Array<{ steps: Array<{ name: string }> }>): string[][] {
  return phases.map((phase) => phase.steps.map((step) => step.name));
}

/**
 * Register a temp dir for the suite and return a loader for YAML text.
 * Call at module scope of a test file.
 */
export function useYamlLoader(): (text: string) => Promise<VibeValidateConfig> {
  let dir: string;
  let counter = 0;
  beforeAll(async () => {
    dir = await createTempTestDir();
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return (text) => {
    counter += 1;
    return loadYamlText(dir, `case-${counter}`, text);
  };
}

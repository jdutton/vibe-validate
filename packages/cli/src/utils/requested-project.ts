/**
 * The config and the suite a command works with. The config is part of the
 * content that is hashed, so load both after hashing the tree, and again each
 * time it is hashed again: a pass of the steps of an older config says nothing
 * about the new one.
 */

import type { SuiteCommand, VibeValidateConfig } from '@vibe-validate/config';

import { reportUnusableConfig } from './config-error-reporter.js';
import { loadConfigWithDir } from './config-loader.js';
import { resolveSuiteOrExit } from './suite-option.js';

export interface RequestedProject {
  config: VibeValidateConfig;
  /** The directory the config was found in */
  configDir: string;
  /** A suite the config declares */
  suite: string;
}

/**
 * Load the config of the current directory, which `inProjectDir` made the
 * project's, and resolve the suite; exit 1 when either cannot be used.
 */
export async function loadProjectOrExit(requested: string | undefined, command: SuiteCommand): Promise<RequestedProject> {
  const loaded = await loadConfigWithDir();
  // Deleted meanwhile, the config of a folder above would be found, whose steps do not belong here
  if (loaded?.configDir !== process.cwd()) {
    await reportUnusableConfig();
    process.exit(1);
  }
  return { ...loaded, suite: resolveSuiteOrExit(loaded.config, requested, command) };
}

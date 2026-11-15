/**
 * The three runScope recipes (spec 2.19), each parsed through the real loader
 * with a negative control that differs only by dropping hooks.preCommit.
 */

import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import {
  RUNSCOPE_RECIPE_CI,
  RUNSCOPE_RECIPE_LOCAL,
  RUNSCOPE_RECIPE_TWO_TIERS,
} from '../src/recipes.js';
import { selectPhases } from '../src/selection.js';

import { stepNames, useYamlLoader } from './load-helpers.js';

const HOOK_SUITE_ERROR = 'hooks.preCommit.suite is required when validation.suites is present';

const load = useYamlLoader();

/** The recipe with `hooks.preCommit` removed. */
function withoutPreCommit(recipe: string): string {
  const raw = parse(recipe) as Record<string, unknown>;
  delete raw['hooks'];
  return stringify(raw);
}

/** The selected step names of one suite, flattened across phases. */
async function selected(recipe: string, suite: string): Promise<string[]> {
  return stepNames(selectPhases(await load(recipe), suite)).flat();
}

const RECIPES: Array<{
  label: string;
  recipe: string;
  selects: Record<string, string[]>;
}> = [
  {
    label: 'Recipe 1 (replaces runScope: ci)',
    recipe: RUNSCOPE_RECIPE_CI,
    selects: {
      default: ['lint', 'unit tests'],
      full: ['lint', 'unit tests', 'private feed audit'],
    },
  },
  {
    label: 'Recipe 2 (replaces runScope: local)',
    recipe: RUNSCOPE_RECIPE_LOCAL,
    selects: {
      default: ['lint', 'unit tests', 'local e2e'],
      full: ['lint', 'unit tests', 'private feed audit'],
    },
  },
  {
    label: 'Recipe 3 (two tiers)',
    recipe: RUNSCOPE_RECIPE_TWO_TIERS,
    selects: {
      commit: ['build', 'typecheck', 'lint', 'duplication', 'unit tests'],
      default: ['build', 'typecheck', 'lint', 'duplication', 'unit tests', 'knip', 'repo structure', 'integration'],
    },
  },
];

describe.each(RECIPES)('$label', ({ recipe, selects }) => {
  it('loads through the real loader and passes 2.16', async () => {
    await expect(load(recipe)).resolves.toBeDefined();
  });

  it.each(Object.entries(selects))('selects the set in its comment for suite %s', async (suite, expected) => {
    expect(await selected(recipe, suite)).toEqual(expected);
  });

  it('negative control: dropping hooks.preCommit is rejected with the 2.16 error', async () => {
    await expect(load(withoutPreCommit(recipe))).rejects.toThrow(HOOK_SUITE_ERROR);
  });
});

/**
 * The migration page the runScope error links to: it exists, and it gives the
 * recipes word for word, those that the error prints and the third.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { MIGRATION_DOCS_URL, RUNSCOPE_RECIPE_TWO_TIERS, RUNSCOPE_RECIPES } from '../src/recipes.js';

/** The page as text, from the path in the link; line endings as in the source. */
function readMigrationPage(): string {
  const path = MIGRATION_DOCS_URL.split('/blob/main/')[1];
  return readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8').replaceAll('\r\n', '\n');
}

describe('migration page', () => {
  it.each([...RUNSCOPE_RECIPES, RUNSCOPE_RECIPE_TWO_TIERS].map((recipe) => [recipe.split(/[,:]/)[0], recipe]))(
    'gives %s word for word',
    (_name, recipe) => {
      expect(readMigrationPage()).toContain(`\`\`\`yaml\n${recipe}\`\`\``);
    },
  );
});

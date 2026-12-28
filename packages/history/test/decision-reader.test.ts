import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

it('the reader for the decision is imported by decide() alone: everything else asks decide(), or reads for display', () => {
  const importers = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && readFileSync(`${SRC}${file}`, 'utf-8').includes("/ledger-note.js'"));
  expect(importers).toEqual(['decide.ts']);
});

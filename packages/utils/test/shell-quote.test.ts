import { describe, expect, it } from 'vitest';

import { quoteName } from '../src/shell-quote.js';

describe('quoteName', () => {
  it.each(['feature/a-1', 'v0.2_x', 'src/index.ts'])('leaves %s as it is', (name) => {
    expect(quoteName(name)).toBe(name);
  });

  it.each([
    ['two words.txt', "'two words.txt'"],
    ['a;b', "'a;b'"],
    ['$(id)', "'$(id)'"],
    ["it's", String.raw`'it'\''s'`],
    ['#1', "'#1'"],
    ['é', "'é'"],
    ['', "''"],
  ])('quotes %s', (name, quoted) => {
    expect(quoteName(name)).toBe(quoted);
  });
});

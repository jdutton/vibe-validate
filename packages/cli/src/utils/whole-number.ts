import { InvalidArgumentError } from 'commander';

/** Commander parser for an option that takes digits only; `Number.parseInt` reads `7x` as 7. */
export function parseWholeNumber(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('Give a whole number, 0 or more.');
  return Number(value);
}

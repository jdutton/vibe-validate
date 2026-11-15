/**
 * Step fingerprint (spec 2.2).
 *
 * A cached verdict covers a step only when its fingerprint matches. The
 * fingerprint covers what changes the step's behaviour: name, command,
 * effective working directory, env and continueOnError. It deliberately does
 * not cover timeout, description, suite tags, needs or phase placement.
 *
 * Changing this encoding changes every fingerprint and so bumps the ledger
 * record `v` (the golden test pins it).
 */

import { createHash } from 'node:crypto';
import path, { type PlatformPath } from 'node:path';

import { normalizePath, toForwardSlash } from '@vibe-validate/utils';

export interface FingerprintInput {
  name: string;
  command: string;
  /** From {@link effectiveWorkingDirectory}: relative to the top level, forward slashes, `.` for the top. */
  effectiveCwd: string;
  env?: Readonly<Record<string, string>>;
  continueOnError: boolean;
}

/** Code-unit order, independent of locale. Object keys are unique, so never equal. */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : 1;
}

/**
 * sha256 hex over the canonical JSON array
 * `[name, command, effectiveCwd, [[key, value], ...sorted by key], continueOnError]`.
 * JSON keeps field boundaries unambiguous; an absent env encodes as `[]`.
 */
export function stepFingerprint(input: FingerprintInput): string {
  const envPairs = Object.entries(input.env ?? {}).sort(([a], [b]) => compareKeys(a, b));
  const canonical = JSON.stringify([input.name, input.command, input.effectiveCwd, envPairs, input.continueOnError]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * The directory a step runs in, relative to the worktree top level, with
 * forward slashes and `.` for the top (spec 2.2). `cwd`, when set, resolves
 * from the top level (as the runner runs it); otherwise the step runs in the
 * config directory.
 *
 * `topLevel` comes from git (a real path) while `configDir` may arrive through
 * a symlink, a macOS `/private` alias, another letter case or a Windows 8.3
 * short name, so both sides are resolved to real paths before comparing.
 *
 * @param platformPath - path implementation; tests pass `path.win32` to
 *   exercise Windows rules on any host.
 */
export function effectiveWorkingDirectory(
  args: { topLevel: string; configDir: string; cwd?: string },
  platformPath: PlatformPath = path,
): string {
  const top = normalizePath(args.topLevel);
  const target =
    args.cwd === undefined
      ? normalizePath(args.configDir)
      : normalizePath(platformPath.resolve(top, toForwardSlash(args.cwd)));
  const relative = platformPath.relative(top, target);
  return relative === '' ? '.' : toForwardSlash(relative);
}

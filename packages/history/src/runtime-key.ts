/**
 * Runtime key (spec 2.2).
 *
 * A cached verdict covers a step only when the runtime key matches: the full
 * Node version, the bun version when present, platform, arch, libc family,
 * and the value of each `cacheEnv` variable. Values enter only the sha256;
 * the returned components hold the `cacheEnv` names, never a value or a
 * per-variable hash.
 *
 * Changing this encoding changes every key and so bumps the ledger record `v`
 * (the golden test pins it).
 */

import { createHash } from 'node:crypto';

export type Libc = 'glibc' | 'musl' | 'none';

export interface RuntimeComponents {
  node: string;
  bun: string | null;
  platform: string;
  arch: string;
  libc: Libc;
  /** Names only, sorted and unique; never values or value hashes. */
  cacheEnv: string[];
}

type RuntimeProcess = Pick<NodeJS.Process, 'version' | 'versions' | 'platform' | 'arch' | 'report'>;

/** `excludeNetwork` exists at runtime (Node 22.13+, 23.3+) but not in the pinned @types/node. */
type ReportWithNetworkSwitch = NodeJS.ProcessReport & { excludeNetwork?: boolean };

/** One libc answer per process object: a diagnostic report is not free. */
const libcByProcess = new WeakMap<object, Libc>();

/**
 * glibc when the diagnostic report names a glibc runtime, musl when it does
 * not. Linux only: no report is generated on any other platform.
 * `excludeNetwork` is set first because a report that resolves network
 * interfaces can block on name lookups. A process without a usable report
 * answers `none`.
 */
function detectLibc(proc: RuntimeProcess): Libc {
  if (proc.platform !== 'linux') return 'none';
  const cached = libcByProcess.get(proc);
  if (cached !== undefined) return cached;

  let libc: Libc = 'none';
  const report = proc.report as ReportWithNetworkSwitch | undefined;
  if (report !== undefined) {
    const previous = report.excludeNetwork;
    try {
      report.excludeNetwork = true;
      const header = (report.getReport() as { header?: { glibcVersionRuntime?: string } }).header;
      libc = header?.glibcVersionRuntime ? 'glibc' : 'musl';
    } catch {
      libc = 'none';
    } finally {
      report.excludeNetwork = previous;
    }
  }
  libcByProcess.set(proc, libc);
  return libc;
}

/**
 * Compute the runtime key and the components a record stores.
 *
 * The key is sha256 hex over the canonical JSON array
 * `[node, bun, platform, arch, libc, [[name, value], ...]]` with names sorted
 * and unique; an unset variable encodes as `null`, distinct from `""`.
 */
export function computeRuntime(
  cacheEnvNames: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  proc: RuntimeProcess = process,
): { runtimeKey: string; runtime: RuntimeComponents } {
  const names = [...new Set(cacheEnvNames)].sort((a, b) => (a < b ? -1 : Number(a > b)));
  const runtime: RuntimeComponents = {
    node: proc.version,
    bun: proc.versions.bun ?? null,
    platform: proc.platform,
    arch: proc.arch,
    libc: detectLibc(proc),
    cacheEnv: names,
  };
  const envPairs = names.map((name) => [name, env[name] ?? null]);
  const canonical = JSON.stringify([runtime.node, runtime.bun, runtime.platform, runtime.arch, runtime.libc, envPairs]);
  return { runtimeKey: createHash('sha256').update(canonical, 'utf8').digest('hex'), runtime };
}

const NON_ENV_COMPONENTS = ['node', 'bun', 'platform', 'arch', 'libc'] as const;

/**
 * The `runtime-mismatch` reason: names the differing non-env components, or,
 * when none differ, says the `cacheEnv` names or values differ (values are
 * never recorded, so which one cannot be told).
 *
 * `recorded` comes from foreign history, so any value is tolerated: anything
 * that is not a plain object (absent, `null`, a string, an array) reads as
 * no runtime recorded, and this never throws.
 */
export function describeRuntimeMismatch(requested: RuntimeComponents, recorded: unknown): string {
  if (typeof recorded !== 'object' || recorded === null || Array.isArray(recorded)) return 'no runtime recorded';
  const fields = recorded as Record<string, unknown>;
  const differing = NON_ENV_COMPONENTS.filter((key) => requested[key] !== fields[key]);
  if (differing.length === 0) return 'cacheEnv names or values differ';
  return `${differing.join(', ')} ${differing.length === 1 ? 'differs' : 'differ'}`;
}

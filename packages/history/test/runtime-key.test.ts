import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { computeRuntime, describeRuntimeMismatch, type RuntimeComponents } from '../src/runtime-key.js';

type FakeProc = Parameters<typeof computeRuntime>[2];

interface FakeProcOptions {
  version?: string;
  bun?: string;
  platform?: string;
  arch?: string;
  /** Report header field; undefined means a musl-style report without it. */
  glibc?: string;
}

/** A fake process whose report records excludeNetwork at the moment getReport runs. */
function createProc(opts: FakeProcOptions = {}): { proc: FakeProc; getReport: ReturnType<typeof vi.fn>; seen: unknown[] } {
  const seen: unknown[] = [];
  const report = {
    excludeNetwork: false,
    getReport: vi.fn(() => {
      seen.push(report.excludeNetwork);
      return { header: opts.glibc === undefined ? {} : { glibcVersionRuntime: opts.glibc } };
    }),
  };
  const versions: Record<string, string> = { node: (opts.version ?? 'v24.21.0').slice(1) };
  if (opts.bun !== undefined) versions.bun = opts.bun;
  const proc = {
    version: opts.version ?? 'v24.21.0',
    versions,
    platform: opts.platform ?? 'linux',
    arch: opts.arch ?? 'x64',
    report,
  } as unknown as FakeProc;
  return { proc, getReport: report.getReport, seen };
}

/** Runtime key for a fresh fake process. */
function keyFor(opts: FakeProcOptions, env: NodeJS.ProcessEnv = {}, names: string[] = ['CI', 'NODE_ENV']): string {
  return computeRuntime(names, env, createProc(opts).proc).runtimeKey;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function createComponents(overrides: Partial<RuntimeComponents> = {}): RuntimeComponents {
  return { node: 'v24.21.0', bun: null, platform: 'linux', arch: 'x64', libc: 'glibc', cacheEnv: ['CI', 'NODE_ENV'], ...overrides };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('computeRuntime: key', () => {
  it('matches the golden value for a fixed runtime and env', () => {
    // Golden value computed from this implementation. It pins the canonical
    // encoding: changing it means bumping the ledger record `v`.
    const { runtimeKey } = computeRuntime(['CI', 'NODE_ENV'], { CI: '1' }, createProc({ glibc: '2.39' }).proc);
    // Canonical form: ["v24.21.0",null,"linux","x64","glibc",[["CI","1"],["NODE_ENV",null]]]
    expect(runtimeKey).toBe('b8031468d8c736e055061f5ea89a97a425cdc0920992d8a0bce282060a73ee37');
  });

  it('records the non-env components and the cacheEnv names', () => {
    const { runtime } = computeRuntime(['NODE_ENV', 'CI'], { CI: '1' }, createProc({ glibc: '2.39', bun: '1.2.3' }).proc);
    expect(runtime).toEqual({ node: 'v24.21.0', bun: '1.2.3', platform: 'linux', arch: 'x64', libc: 'glibc', cacheEnv: ['CI', 'NODE_ENV'] });
  });

  it('3.3 #11: a Node version change changes the key', () => {
    expect(keyFor({ version: 'v24.21.1' })).not.toBe(keyFor({}));
  });

  it('3.3 #11: a bun version change, or bun appearing, changes the key', () => {
    expect(keyFor({ bun: '1.2.4' })).not.toBe(keyFor({ bun: '1.2.3' }));
    expect(keyFor({ bun: '1.2.3' })).not.toBe(keyFor({}));
  });

  it('a libc change changes the key', () => {
    expect(keyFor({ glibc: '2.39' })).not.toBe(keyFor({}));
  });

  it('a platform or arch change changes the key', () => {
    expect(keyFor({ platform: 'darwin' })).not.toBe(keyFor({}));
    expect(keyFor({ arch: 'arm64' })).not.toBe(keyFor({}));
  });

  it('a cacheEnv value change changes the key', () => {
    expect(keyFor({}, { CI: '1' })).not.toBe(keyFor({}, { CI: 'true' }));
  });

  it('unset and empty key apart', () => {
    expect(keyFor({}, { CI: '' })).not.toBe(keyFor({}, {}));
  });

  it('a variable outside cacheEnv does not change the key', () => {
    expect(keyFor({}, { OTHER: 'x' })).toBe(keyFor({}, {}));
  });

  it('a cacheEnv name change changes the key even with both unset', () => {
    expect(keyFor({}, {}, ['CI'])).not.toBe(keyFor({}, {}, ['CI', 'NODE_ENV']));
  });

  it('cacheEnv order and duplicates do not change the key', () => {
    expect(keyFor({}, { CI: '1' }, ['NODE_ENV', 'CI', 'CI'])).toBe(keyFor({}, { CI: '1' }, ['CI', 'NODE_ENV']));
  });
});

describe('computeRuntime: no value leaves the key', () => {
  const VALUE = 'model-endpoint-value-7731';

  it('runtime.cacheEnv holds names only', () => {
    const { runtime } = computeRuntime(['MODEL_ENDPOINT'], { MODEL_ENDPOINT: VALUE }, createProc().proc);
    expect(runtime.cacheEnv).toEqual(['MODEL_ENDPOINT']);
  });

  it('no value or per-variable hash appears in the serialized result', () => {
    const text = JSON.stringify(computeRuntime(['MODEL_ENDPOINT'], { MODEL_ENDPOINT: VALUE }, createProc().proc));
    const forbidden = [
      VALUE,
      sha256(VALUE),
      sha256(`MODEL_ENDPOINT=${VALUE}`),
      sha256(JSON.stringify(VALUE)),
      sha256(JSON.stringify(['MODEL_ENDPOINT', VALUE])),
    ];
    for (const needle of forbidden) expect(text).not.toContain(needle);
  });
});

describe('computeRuntime: libc detection', () => {
  it('reads glibc from the report header on Linux, musl when absent', () => {
    expect(computeRuntime([], {}, createProc({ glibc: '2.39' }).proc).runtime.libc).toBe('glibc');
    expect(computeRuntime([], {}, createProc({}).proc).runtime.libc).toBe('musl');
  });

  it('never generates a report off Linux', () => {
    for (const platform of ['darwin', 'win32', 'freebsd']) {
      const { proc, getReport } = createProc({ platform, glibc: '2.39' });
      expect(computeRuntime([], {}, proc).runtime.libc).toBe('none');
      expect(getReport).not.toHaveBeenCalled();
    }
  });

  it('sets report.excludeNetwork to true before generating the report', () => {
    const { proc, seen } = createProc({ glibc: '2.39' });
    computeRuntime([], {}, proc);
    expect(seen).toEqual([true]);
  });

  it('generates at most one report per process', () => {
    const { proc, getReport } = createProc({ glibc: '2.39' });
    computeRuntime(['CI'], {}, proc);
    computeRuntime(['NODE_ENV'], { NODE_ENV: 'x' }, proc);
    expect(getReport).toHaveBeenCalledTimes(1);
  });

  it('the real process generates no report off Linux and at most one on Linux', () => {
    const spy = vi.spyOn(process.report, 'getReport');
    computeRuntime(['CI']);
    computeRuntime(['CI']);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(process.platform === 'linux' ? 1 : 0);
  });

  it('restores excludeNetwork afterwards and answers none when the report throws', () => {
    const { proc, getReport } = createProc({ glibc: '2.39' });
    getReport.mockImplementation(() => {
      throw new Error('report unavailable');
    });
    expect(computeRuntime([], {}, proc).runtime.libc).toBe('none');
    expect((proc.report as unknown as { excludeNetwork: boolean }).excludeNetwork).toBe(false);
  });

  it('falls back to none on Linux when no report is available', () => {
    const { proc } = createProc({});
    (proc as unknown as { report: undefined }).report = undefined;
    expect(computeRuntime([], {}, proc).runtime.libc).toBe('none');
  });
});

describe('describeRuntimeMismatch', () => {
  it('names each differing non-env component', () => {
    expect(describeRuntimeMismatch(createComponents(), createComponents({ node: 'v22.0.0', libc: 'musl' }))).toBe(
      'node, libc differ',
    );
    expect(describeRuntimeMismatch(createComponents({ bun: '1.2.4' }), createComponents({ bun: '1.2.3' }))).toBe(
      'bun differs',
    );
  });

  it('says the cacheEnv names or values differ when no other component does', () => {
    expect(describeRuntimeMismatch(createComponents(), createComponents())).toBe('cacheEnv names or values differ');
    expect(describeRuntimeMismatch(createComponents(), createComponents({ cacheEnv: ['CI'] }))).toBe(
      'cacheEnv names or values differ',
    );
  });

  it('says so when the record holds no runtime', () => {
    // A minimal record carries no runtime block.
    const minimal: { runtime?: RuntimeComponents } = {};
    expect(describeRuntimeMismatch(createComponents(), minimal.runtime)).toBe('no runtime recorded');
  });

  it.each([null, 'v24.21.0', 42, true, ['node']])('says no runtime recorded for a non-object recorded value (%j)', (recorded) => {
    expect(describeRuntimeMismatch(createComponents(), recorded)).toBe('no runtime recorded');
  });
});

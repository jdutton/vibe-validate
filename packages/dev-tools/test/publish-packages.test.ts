/**
 * The publish step's decisions, offline: the registry, the publish and the
 * dist-tag write are all injected, so nothing here can reach npm.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PROJECT_ROOT } from '../src/common.js';
import { PUBLISHED_PACKAGES } from '../src/package-lists.js';
import { moveNext, publishPackages, readRelease, type NpmRelease, type PublishTarget } from '../src/publish-packages.js';

const VERSION = '1.0.0';
const OLDER = '0.9.0';
const NEWER = '1.0.1';
const [A, B, C] = ['@x/a', '@x/b', '@x/c'];
const TARGETS: PublishTarget[] = ['a', 'b', 'c'].map((dir) => ({ dir, name: `@x/${dir}`, version: VERSION }));

type State = Record<string, NpmRelease | Error>;

function reader(state: State): (name: string) => Promise<NpmRelease> {
  return (name) => {
    const answer = state[name] ?? { versions: [], tags: {} };
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
}

async function run(state: State, options: { version?: string; failing?: string; dryRun?: boolean; targets?: PublishTarget[] } = {}) {
  const asked: string[] = [];
  const version = options.version ?? VERSION;
  const promise = publishPackages({
    targets: options.targets ?? TARGETS.map((target) => ({ ...target, version })),
    version,
    dryRun: options.dryRun ?? false,
    read: reader(state),
    publish: ({ name }) => {
      asked.push(name);
      if (name === options.failing) throw new Error('npm exited 1');
    },
  });
  const outcome = await promise.catch((error: Error) => error.message);
  return { asked, outcome };
}

describe('publishPackages', () => {
  it('publishes every package npm does not have, in the order given', async () => {
    const { asked, outcome } = await run({ [A]: { versions: [OLDER], tags: { latest: OLDER } } });
    expect(asked).toEqual([A, B, C]);
    expect(outcome).toEqual({ alreadyOnNpm: [], published: [A, B, C], unconfirmed: [] });
  });

  it('skips what is already on npm, so a re-run finishes a partial publish', async () => {
    const { asked, outcome } = await run({ [A]: { versions: [VERSION], tags: { latest: VERSION } } });
    expect(asked).toEqual([B, C]);
    expect(outcome).toEqual({ alreadyOnNpm: [A], published: [B, C], unconfirmed: [] });
  });

  it('stops at the first failure, so nothing that depends on it goes out', async () => {
    const { asked, outcome } = await run({}, { failing: B });
    expect(asked).toEqual([A, B]);
    expect(outcome).toEqual({ alreadyOnNpm: [], published: [A], unconfirmed: [B, C], failure: `${B}: npm exited 1` });
  });

  it('publishes nothing when npm cannot be read', async () => {
    const { asked, outcome } = await run({ [C]: new Error('503') });
    expect(asked).toEqual([]);
    expect(outcome).toContain(`could not read ${C} from npm: 503`);
  });

  it('publishes nothing when that would move the tag back', async () => {
    const { asked, outcome } = await run({ [C]: { versions: [NEWER], tags: { latest: NEWER } } });
    expect(asked).toEqual([]);
    expect(outcome).toContain(`${C} (latest = ${NEWER})`);
  });

  it('checks only the tag it would move', async () => {
    const { asked } = await run({ [A]: { versions: [], tags: { latest: OLDER, next: '2.0.0-rc.1' } } });
    expect(asked).toEqual([A, B, C]);
    const older = await run({ [A]: { versions: [], tags: { next: '2.0.0-rc.2' } } }, { version: '2.0.0-rc.1' });
    expect(older.outcome).toContain(`${A} (next = 2.0.0-rc.2)`);
  });

  it('publishes nothing when a manifest carries another version', async () => {
    const { asked, outcome } = await run({}, { targets: [...TARGETS.slice(0, 2), { dir: 'c', name: C, version: OLDER }] });
    expect(asked).toEqual([]);
    expect(outcome).toContain(`${C} (${OLDER})`);
  });

  it('publishes nothing on a dry run, and says what it would publish', async () => {
    const { asked, outcome } = await run({}, { dryRun: true });
    expect(asked).toEqual([]);
    expect(outcome).toMatchObject({ published: [A, B, C] });
  });
});

describe('moveNext', () => {
  const move = async (state: State, version: string, failing?: string) => {
    const moved: string[] = [];
    const left = await moveNext({
      names: [A, B, C],
      version,
      read: reader(state),
      addTag: (name) => {
        if (name === failing) throw new Error('ENEEDAUTH');
        moved.push(name);
      },
    });
    return { moved, left };
  };

  it('moves next where the release is newer, and leaves a newer next alone', async () => {
    const { moved, left } = await move(
      { [A]: { versions: [], tags: { next: OLDER } }, [B]: { versions: [], tags: { next: '1.1.0-rc.1' } } },
      VERSION,
    );
    expect(moved).toEqual([A, C]);
    expect(left).toEqual([]);
  });

  it('returns the packages npm refused or could not be read for, and carries on with the rest', async () => {
    const { moved, left } = await move({ [A]: new Error('503') }, VERSION, B);
    expect(moved).toEqual([C]);
    expect(left).toEqual([A, B]);
  });
});

describe('readRelease', () => {
  const answer = (status: number, body: unknown) => () => Promise.resolve(Response.json(body, { status }));

  it('reads versions and tags', async () => {
    const release = await readRelease(A, answer(200, { versions: { '0.9.0': {} }, 'dist-tags': { latest: OLDER } }));
    expect(release).toEqual({ versions: [OLDER], tags: { latest: OLDER } });
  });

  it('treats only a 404 as "not on npm"', async () => {
    expect(await readRelease(A, answer(404, {}))).toEqual({ versions: [], tags: {} });
    await expect(readRelease(A, answer(503, {}))).rejects.toThrow('HTTP 503');
  });
});

describe('PUBLISHED_PACKAGES', () => {
  it('lists every package after the workspace packages it depends on', () => {
    const names: string[] = [];
    for (const dir of PUBLISHED_PACKAGES) {
      const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'packages', dir, 'package.json'), 'utf8')) as {
        name: string;
        dependencies?: Record<string, string>;
      };
      const needed = Object.entries(manifest.dependencies ?? {})
        .filter(([, range]) => range.startsWith('workspace:'))
        .map(([name]) => name);
      expect(names, `${manifest.name} is listed too early`).toEqual(expect.arrayContaining(needed));
      names.push(manifest.name);
    }
  });
});

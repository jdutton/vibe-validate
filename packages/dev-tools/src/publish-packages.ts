#!/usr/bin/env tsx
/**
 * Publish every public package to npm, dependencies first.
 *
 * Resumable: a package already on npm at this version is skipped, so re-running
 * after a failure publishes the rest. There is no rollback: CI signs in with npm
 * trusted publishing, which cannot unpublish or deprecate.
 *
 * Usage: tsx packages/dev-tools/src/publish-packages.ts VERSION [--dry-run]
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import semver from 'semver';

import { addDistTag, executePnpmCommand } from '../../utils/dist/package-manager.js';

import { getFilename, log, PROJECT_ROOT } from './common.js';
import { PUBLISHED_PACKAGES } from './package-lists.js';

const NPM_REGISTRY = 'https://registry.npmjs.org';

export interface PublishTarget {
  /** Folder under packages/ */
  readonly dir: string;
  readonly name: string;
  /** The version in its package.json, which is what npm would publish */
  readonly version: string;
}

/** What npm holds for one package; both are empty when it has never been published. */
export interface NpmRelease {
  readonly versions: readonly string[];
  readonly tags: Readonly<Partial<Record<string, string>>>;
}

export type ReadRelease = (name: string) => Promise<NpmRelease>;

export interface PublishOutcome {
  readonly alreadyOnNpm: readonly string[];
  readonly published: readonly string[];
  /** The package that failed and every one after it */
  readonly unconfirmed: readonly string[];
  /** Set exactly when the publish stopped early */
  readonly failure?: string;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The dist-tag a version is published under. */
function releaseTag(version: string): 'latest' | 'next' {
  return semver.prerelease(version) === null ? 'latest' : 'next';
}

/** Ask npm what it has. Only a 404 means "nothing"; any other error throws. */
export async function readRelease(name: string, get: (url: string) => Promise<Response> = fetch): Promise<NpmRelease> {
  const response = await get(`${NPM_REGISTRY}/${name.replace('/', '%2f')}`);
  if (response.status === 404) return { versions: [], tags: {} };
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> };
  return { versions: Object.keys(body.versions ?? {}), tags: body['dist-tags'] ?? {} };
}

/** Publish what npm does not have yet, stopping at the first failure. Throws when it must not start at all. */
export async function publishPackages(options: {
  /** Dependencies before dependents */
  targets: readonly PublishTarget[];
  version: string;
  dryRun: boolean;
  read: ReadRelease;
  publish: (target: PublishTarget) => void;
}): Promise<PublishOutcome> {
  const { targets, version, dryRun, read, publish } = options;
  const mismatched = targets.filter((target) => target.version !== version);
  if (mismatched.length > 0) {
    const list = mismatched.map((target) => `${target.name} (${target.version})`).join(', ');
    throw new Error(`Nothing was published: asked for ${version}, but package.json disagrees for ${list}`);
  }

  const tag = releaseTag(version);
  const releases = await Promise.all(
    targets.map(async (target) => {
      try {
        return { target, release: await read(target.name) };
      } catch (error) {
        throw new Error(`Nothing was published: could not read ${target.name} from npm: ${reason(error)}`, { cause: error });
      }
    }),
  );
  const ahead = releases.filter(({ release }) => semver.gt(release.tags[tag] ?? '0.0.0-0', version));
  if (ahead.length > 0) {
    const list = ahead.map(({ target, release }) => `${target.name} (${tag} = ${release.tags[tag] ?? ''})`).join(', ');
    throw new Error(`Nothing was published: this would move ${tag} back for ${list}`);
  }

  const alreadyOnNpm = releases.filter(({ release }) => release.versions.includes(version)).map(({ target }) => target.name);
  const missing = targets.filter(({ name }) => !alreadyOnNpm.includes(name));
  const published: string[] = [];
  for (const target of missing) {
    try {
      if (!dryRun) publish(target);
    } catch (error) {
      const unconfirmed = missing.slice(published.length).map(({ name }) => name);
      return { alreadyOnNpm, published, unconfirmed, failure: `${target.name}: ${reason(error)}` };
    }
    published.push(target.name);
  }
  return { alreadyOnNpm, published, unconfirmed: [] };
}

/** Point `next` at a stable release wherever that is newer. Returns the packages it could not do that for. */
export async function moveNext(options: {
  names: readonly string[];
  version: string;
  read: ReadRelease;
  addTag: (name: string) => void;
}): Promise<string[]> {
  const left: string[] = [];
  for (const name of options.names) {
    try {
      const { next = '0.0.0-0' } = (await options.read(name)).tags;
      if (semver.gt(options.version, next)) options.addTag(name);
    } catch (error) {
      log(`  next not moved for ${name}: ${reason(error)}`, 'yellow');
      left.push(name);
    }
  }
  return left;
}

function publishTargets(): PublishTarget[] {
  return PUBLISHED_PACKAGES.map((dir) => {
    const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'packages', dir, 'package.json'), 'utf8')) as PublishTarget;
    return { dir, name: manifest.name, version: manifest.version };
  });
}

function publishToNpm({ dir, name, version }: PublishTarget): void {
  const tag = releaseTag(version);
  log(`\n📦 Publishing ${name}@${version} with tag @${tag}`, 'blue');
  const args = ['publish', '--no-git-checks', '--tag', tag];
  // Trusted publishing adds provenance by itself, but the flag fails the publish when it cannot be made.
  if (process.env['GITHUB_ACTIONS']) args.push('--provenance');
  executePnpmCommand(args, { cwd: join(PROJECT_ROOT, 'packages', dir), stdio: ['inherit', 'inherit', 'inherit'] });
}

function reportNextLeft(left: readonly string[], version: string): void {
  if (left.length === 0) return;
  // The release itself is out, so this warns instead of failing.
  const prefix = process.env['GITHUB_ACTIONS'] ? '::warning::' : '';
  console.log(`${prefix}@next still points at an older version for ${left.length} package(s). Run the commands in this log after npm login.`);
  for (const name of left) log(`  npm dist-tag add ${name}@${version} next`, 'yellow');
}

async function main(argv: readonly string[]): Promise<number> {
  const dryRun = argv.includes('--dry-run');
  const [version = '', ...extra] = argv.filter((arg) => arg !== '--dry-run');
  if (extra.length > 0 || semver.valid(version) === null) {
    log('Usage: publish-packages.ts VERSION [--dry-run]', 'red');
    return 1;
  }

  const targets = publishTargets();
  const { alreadyOnNpm, published, unconfirmed, failure } = await publishPackages({
    targets,
    version,
    dryRun,
    read: readRelease,
    publish: publishToNpm,
  });
  if (failure !== undefined) {
    log(`\n❌ Publish stopped at ${failure}`, 'red');
    log(`   On npm at ${version}: ${[...alreadyOnNpm, ...published].join(', ') || 'none'}`, 'red');
    log(`   Not confirmed on npm: ${unconfirmed.join(', ')}`, 'red');
    log('   Fix the cause, then re-run this job: it publishes only what is missing.', 'red');
    return 1;
  }
  if (dryRun) {
    log(`[DRY-RUN] Would publish ${version} as @${releaseTag(version)}: ${published.join(', ') || 'nothing'}`, 'yellow');
    return 0;
  }
  log(`\n✅ ${version}: ${published.length} published, ${alreadyOnNpm.length} already on npm`, 'green');

  if (releaseTag(version) === 'latest') {
    const left = await moveNext({
      names: targets.map(({ name }) => name),
      version,
      read: readRelease,
      addTag: (name) => addDistTag(name, version, 'next'),
    });
    reportNextLeft(left, version);
  }
  return 0;
}

if (resolve(process.argv[1] ?? '') === getFilename(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    log(`❌ ${reason(error)}`, 'red');
    process.exitCode = 1;
  }
}

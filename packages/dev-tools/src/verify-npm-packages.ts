#!/usr/bin/env tsx

/**
 * Verifies all publishable packages in the workspace are published to npm
 * with the expected version.
 *
 * Usage:
 *   node tools/verify-npm-packages.js
 *   node tools/verify-npm-packages.js --version 0.13.0
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { packageExists } from '../../utils/dist/package-manager.js';

import { PROJECT_ROOT } from './common.js';
import { PUBLISHED_PACKAGES } from './package-lists.js';

// Get expected version from CLI or package.json
const expectedVersion = process.argv.includes('--version')
  ? process.argv[process.argv.indexOf('--version') + 1]
  : JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8')).version;

const publishablePackages = PUBLISHED_PACKAGES.map((dir) => (dir === 'vibe-validate' ? dir : `@vibe-validate/${dir}`));

console.log(`🔍 Verifying npm packages for version ${String(expectedVersion)}...\n`);

let allPublished = true;
const results = [];

for (const packageName of publishablePackages) {
  try {
    const exists = packageExists(packageName, expectedVersion);

    if (exists) {
      results.push({ package: packageName, status: 'ok', version: expectedVersion });
      console.log(`✅ ${packageName}@${String(expectedVersion)}`);
    } else {
      results.push({ package: packageName, status: 'missing', expected: expectedVersion });
      console.log(`❌ ${packageName}@${String(expectedVersion)} not found on npm`);
      allPublished = false;
    }
  } catch (error) {
    // Expected failure: package not published or version not found on npm
    // This is the primary check - if npm view fails, package is missing
    results.push({ package: packageName, status: 'missing', expected: expectedVersion });
    console.log(`❌ ${packageName}@${String(expectedVersion)} - NOT PUBLISHED`);
    allPublished = false;
    // Log unexpected errors for debugging
    if (error instanceof Error && error.message.includes('ENOENT')) {
      console.error(`  (npm executable not found)`);
    }
  }
}

console.log('');

if (allPublished) {
  console.log(`✅ All ${String(publishablePackages.length)} packages verified on npm\n`);
  process.exit(0);
} else {
  const missing = results.filter(r => r.status === 'missing');
  const mismatched = results.filter(r => r.status === 'mismatch');

  console.log('❌ Verification failed!\n');

  if (missing.length > 0) {
    console.log(`Missing packages (${String(missing.length)}):`);
    for (const r of missing) console.log(`  - ${r.package}@${String(r.expected)}`);
    console.log('');
  }

  if (mismatched.length > 0) {
    console.log(`Missing packages (${String(mismatched.length)}):`);
    for (const r of mismatched) console.log(`  - ${r.package}@${String(r.expected)} not published to npm`);
    console.log('');
  }

  console.log('Re-run the publish job for this tag: it publishes only what is missing.\n');

  process.exit(1);
}

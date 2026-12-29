#!/usr/bin/env tsx
/**
 * Publish Tag Determination Script
 *
 * Determines the npm dist-tag and version type from the version string.
 *
 * Usage:
 *   node tools/determine-publish-tags.js <version>
 *
 * Examples:
 *   node tools/determine-publish-tags.js 0.17.5-rc.1
 *   node tools/determine-publish-tags.js 0.17.5
 *
 * Outputs (GitHub Actions format):
 *   is_stable=true|false
 *   is_rc=true|false
 *   primary_tag=latest|next
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error (invalid version)
 */

import { appendFileSync } from 'node:fs';

import semver from 'semver';

import { log } from './common.js';

/**
 * Output GitHub Actions output variable
 * @param {string} name - Variable name
 * @param {string} value - Variable value
 */
function setGitHubOutput(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) {
    // Running in GitHub Actions - append to $GITHUB_OUTPUT file
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  } else {
    // Running locally - output to console for debugging
    console.log(`[OUTPUT] ${name}=${value}`);
  }
}

// Parse command-line arguments
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
Publish Tag Determination Script

Determines npm dist-tags and version type based on version string.

Usage:
  node tools/determine-publish-tags.js <version>

Examples:
  node tools/determine-publish-tags.js 0.17.5-rc.1  # RC version
  node tools/determine-publish-tags.js 0.17.5       # Stable version

Outputs (GitHub Actions format):
  is_stable=true|false        # Is this a stable release?
  is_rc=true|false            # Is this an RC release?
  primary_tag=latest|next     # Primary npm dist-tag to use

Exit codes:
  0 - Success
  1 - Error (invalid version)
  `);
  process.exit(args.length === 0 ? 1 : 0);
}

const version = args[0];

// Validate version format (semver)
if (!semver.valid(version)) {
  log(`✗ Invalid semver version: ${version}`, 'red');
  log('  Expected format: X.Y.Z or X.Y.Z-prerelease', 'yellow');
  log('  Examples: 0.17.5, 1.0.0, 0.17.5-rc.1', 'yellow');
  process.exit(1);
}

log(`🏷️  Determining publish tags for: ${version}`, 'blue');
console.log('');

// Determine version type
const isPrerelease = semver.prerelease(version) !== null;
const isStable = !isPrerelease;
const isRC = isPrerelease && version.includes('-rc');

// Determine primary npm dist-tag
const primaryTag = isStable ? 'latest' : 'next';

// Determine version type label
let versionType = 'Prerelease';
if (isStable) {
  versionType = 'Stable';
} else if (isRC) {
  versionType = 'RC (Release Candidate)';
}

log(`Version type: ${versionType}`, isStable ? 'green' : 'yellow');
log(`Primary npm tag: @${primaryTag}`, 'blue');

console.log('');
log('📋 Summary:', 'blue');
log(`  Version: ${version}`, 'reset');
log(`  Type: ${versionType}`, 'reset');
log(`  Primary tag: @${primaryTag}`, 'reset');

console.log('');

// Output GitHub Actions outputs
setGitHubOutput('is_stable', isStable ? 'true' : 'false');
setGitHubOutput('is_rc', isRC ? 'true' : 'false');
setGitHubOutput('primary_tag', primaryTag);

log('✅ Tag determination complete', 'green');
console.log('');

process.exit(0);

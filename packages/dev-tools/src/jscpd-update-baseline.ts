#!/usr/bin/env tsx
/**
 * jscpd-update-baseline.js
 *
 * Update the duplication baseline after intentional refactoring.
 * Use this when you've successfully reduced duplication.
 */

import { writeFileSync } from 'node:fs';

import { toForwardSlash } from '../../utils/dist/path-helpers.js';

import { BASELINE_FILE, runJscpd } from './jscpd-scan.js';

console.log('🔄 Updating duplication baseline...\n');

// Throws, leaving the baseline alone, when the scan did not complete
const currentReport = runJscpd();
const currentClones = currentReport.duplicates;

// Normalize paths to forward slashes so baselines are cross-platform portable
const normalizedClones = currentClones.map((clone) => ({
  ...clone,
  firstFile: { ...clone.firstFile, name: toForwardSlash(clone.firstFile.name) },
  secondFile: { ...clone.secondFile, name: toForwardSlash(clone.secondFile.name) },
}));

// Save as new baseline
writeFileSync(BASELINE_FILE, JSON.stringify({ duplicates: normalizedClones }, null, 2));

console.log('✅ Baseline updated!');
console.log(`   Clones: ${String(currentClones.length)}`);
console.log(`   Duplication: ${String(currentReport.statistics.total.percentage.toFixed(2))}%`);
console.log(`   Lines: ${String(currentReport.statistics.total.duplicatedLines)} / ${String(currentReport.statistics.total.totalLines)}\n`);

console.log(`📝 Baseline saved to: ${BASELINE_FILE}`);
console.log(`   Commit this file to version control.\n`);

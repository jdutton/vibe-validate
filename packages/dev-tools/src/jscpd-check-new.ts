#!/usr/bin/env tsx
/**
 * jscpd-check-new.js
 *
 * Fails pre-commit only if NEW duplication is introduced.
 * Compares current scan to baseline, ignoring existing technical debt.
 */

import { readFileSync, existsSync, writeFileSync } from 'node:fs';

import { toForwardSlash } from '../../utils/dist/path-helpers.js';

import { BASELINE_FILE, runJscpd, type Clone } from './jscpd-scan.js';

/**
 * Create clone signature for comparison
 */
function getCloneSignature(clone: Clone): string {
  return `${clone.format}:${toForwardSlash(clone.firstFile.name)}:${clone.firstFile.startLoc.line}-${clone.firstFile.endLoc.line}:${toForwardSlash(clone.secondFile.name)}:${clone.secondFile.startLoc.line}-${clone.secondFile.endLoc.line}`;
}

/**
 * Check for new duplications
 */
function checkNewDuplications() {
  console.log('🔍 Checking for new code duplication...\n');

  // Run current scan
  const currentReport = runJscpd();
  const currentClones = currentReport.duplicates;

  // Load baseline
  if (!existsSync(BASELINE_FILE)) {
    console.log('📝 No baseline found. Creating baseline from current state...');
    writeFileSync(BASELINE_FILE, JSON.stringify({ duplicates: currentClones }, null, 2));
    console.log(`✅ Baseline saved to ${BASELINE_FILE}`);
    console.log(`   Current duplication: ${String(currentReport.statistics.total.percentage.toFixed(2))}%`);
    console.log(`   (${String(currentClones.length)} clones)\n`);
    process.exit(0);
  }

  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf-8'));
  const baselineClones = baseline.duplicates ?? [];

  // Build baseline signature set for comparison
  const baselineSignatures = new Set(baselineClones.map(getCloneSignature));

  // Find new clones (not in baseline)
  const newClones = currentClones.filter((clone: Clone) =>
    !baselineSignatures.has(getCloneSignature(clone))
  );

  // Report results
  if (newClones.length === 0) {
    console.log('✅ No new code duplication detected!');
    console.log(`   Current: ${String(currentClones.length)} clones (${String(currentReport.statistics.total.percentage.toFixed(2))}%)`);
    console.log(`   Baseline: ${String(baselineClones.length)} clones\n`);
    process.exit(0);
  }

  // New duplications found - FAIL
  console.log(`❌ NEW code duplication detected! (${String(newClones.length)} new clones)\n`);

  for (const clone of newClones) {
    const fileA = clone.firstFile.name;
    const fileB = clone.secondFile.name;
    const linesA = `${String(clone.firstFile.startLoc.line)}-${String(clone.firstFile.endLoc.line)}`;
    const linesB = `${String(clone.secondFile.startLoc.line)}-${String(clone.secondFile.endLoc.line)}`;
    const lines = clone.firstFile.endLoc.line - clone.firstFile.startLoc.line + 1;

    console.log(`  📁 ${String(fileA)}:${linesA}`);
    console.log(`     ↔ ${String(fileB)}:${linesB}`);
    console.log(`     (${String(lines)} lines duplicated)\n`);
  }

  console.log('💡 To fix:');
  console.log('   1. Extract duplicated code into shared utilities');
  console.log('   2. Refactor to eliminate duplication');
  console.log('   3. Or update baseline: node tools/jscpd-update-baseline.js\n');

  process.exit(1);
}

checkNewDuplications();

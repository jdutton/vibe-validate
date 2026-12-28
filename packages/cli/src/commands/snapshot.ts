/**
 * Snapshot Command
 *
 * Display current worktree snapshot and recovery instructions.
 * Helps users understand their work protection state and how to recover if needed.
 */

import { DEFAULT_SUITE } from '@vibe-validate/config';
import { getGitTreeHash, type TreeHashResult } from '@vibe-validate/git';
import { readLedgerNoteForDisplay } from '@vibe-validate/history';
import chalk from 'chalk';
import type { Command } from 'commander';

import { getCommandName } from '../utils/command-name.js';
import { isHashed, messageOf } from '../utils/ledger-answer.js';
import { inRepository } from '../utils/project-dir.js';
import { newestRun, type RecordedRun } from '../utils/recorded-runs.js';
import { stateCommandFor } from '../utils/suite-option.js';

export function snapshotCommand(program: Command): void {
  program
    .command('snapshot')
    .description('Show current worktree snapshot and recovery instructions')
    .option('-v, --verbose', 'Show detailed snapshot information')
    .action(async (options) => {
      try {
        await inRepository(() => executeSnapshotCommand(options));
      } catch (error) {
        // Re-throw if this is from process.exit (test mock)
        if (error instanceof Error && error.message.startsWith('process.exit')) {
          throw error;
        }
        console.error(chalk.red('❌ Failed to get snapshot:'), error);
        process.exit(1);
      }
    });
}

const STATUS = { passed: chalk.green('✅ Passed'), failed: chalk.red('❌ Failed'), 'not-verified': chalk.yellow('❔ Not verified') };

/** The newest record of a tree; null when it has none. */
async function readNewestRun(treeHash: string): Promise<RecordedRun | null> {
  try {
    const note = await readLedgerNoteForDisplay(treeHash);
    return note && newestRun(note);
  } catch (error) {
    // The snapshot is there to recover files, which needs no ledger
    return { passed: false, verdict: 'not-verified', reason: `the ledger could not be read: ${messageOf(error)}` };
  }
}

/**
 * Display what is recorded of a tree hash
 */
async function displayValidationHistory(tree: TreeHashResult): Promise<void> {
  const run = isHashed(tree) ? await readNewestRun(tree.hash) : null;
  if (run === null) {
    console.log(chalk.gray('  Validation Status: Not yet validated'));
    return;
  }

  const { verdict, reason, timestamp, suite = DEFAULT_SUITE } = run;
  const status = reason === undefined ? STATUS[verdict] : `${STATUS[verdict]} (${reason})`;
  console.log(chalk.gray(`  Validation Status: ${status}`));
  if (timestamp !== undefined) console.log(chalk.gray(`  Last validated: ${new Date(timestamp).toLocaleString()} (suite ${suite})`));
  if (verdict === 'failed') console.log(chalk.yellow(`  Run '${stateCommandFor(suite)}' for detailed error information`));
}

/**
 * Execute the snapshot command logic
 */
async function executeSnapshotCommand(options: { verbose?: boolean }): Promise<void> {
  console.log(chalk.blue('📸 Current Worktree Snapshot\n'));

  // Get current snapshot
  const treeHashResult = await getGitTreeHash();
  const treeHash = treeHashResult.hash;
  console.log(chalk.green(`✓ Snapshot: ${treeHash}`));

  // Show submodule states if present
  if (treeHashResult.submoduleHashes) {
    const submoduleCount = Object.keys(treeHashResult.submoduleHashes).length;
    console.log(chalk.gray(`  Submodules tracked: ${submoduleCount}`));
    for (const [path, hash] of Object.entries(treeHashResult.submoduleHashes)) {
      console.log(chalk.gray(`  └─ ${path}: ${hash.slice(0, 12)}...`));
    }
  }

  // Check if snapshot has validation history
  await displayValidationHistory(treeHashResult);

  // Show recovery instructions
  console.log(chalk.blue('\n🔧 Recovery Instructions\n'));
  console.log(chalk.yellow('To get files back as they are now, keep this hash. For an earlier state, take the hash of an earlier run:'));
  console.log(chalk.white(`   ${getCommandName()} history list`));
  console.log('');
  console.log(chalk.gray('1. List the files in the snapshot:'));
  console.log(chalk.white(`   git ls-tree -r ${treeHash}`));
  console.log('');
  console.log(chalk.gray('2. Restore a specific file:'));
  console.log(chalk.white(`   git show ${treeHash}:path/to/file > path/to/file`));
  console.log('');
  console.log(chalk.gray('3. Restore all files (CAUTION - overwrites your files, and deletes tracked files that the snapshot does not have):'));
  console.log(chalk.white(`   git restore --source=${treeHash} -- :/`));
  console.log('');
  console.log(chalk.gray('git deletes a snapshot some time later, by default after about two weeks. To keep it, make a branch of it:'));
  console.log(chalk.white(`   git branch rescue "$(git commit-tree ${treeHash} -p HEAD -m snapshot)"`));
  console.log('');

  if (options.verbose) {
    console.log(chalk.blue('📚 Additional Information\n'));
    console.log(chalk.gray('What is a snapshot?'));
    console.log('A snapshot is a git tree hash that represents the exact state');
    console.log('of all files in your working directory at a specific point in time.');
    console.log('');
    console.log(chalk.gray('When are snapshots created?'));
    console.log('• Before any git operations in vibe-validate pre-commit');
    console.log('• When running vibe-validate validate');
    console.log('• When running vibe-validate state');
    console.log('• Anytime you run this snapshot command');
    console.log('');
    console.log(chalk.gray('Why are snapshots important?'));
    console.log('They protect your work from being lost during merge conflicts,');
    console.log('rebases, or other git operations that might modify files.');
    console.log('');
  }

  process.exit(0);
}

/**
 * Show verbose help with detailed documentation
 */
export function showSnapshotVerboseHelp(): void {
  console.log(`# snapshot Command Reference

> Show current worktree snapshot and recovery instructions

## Overview

The \`snapshot\` command displays the current state of your working directory as a git tree hash (snapshot) and shows how to recover files from it. Run it before something risky, not after: it shows the files as they are now. The hash of an earlier state is in \`vibe-validate history list\`.

## How It Works

1. Creates a snapshot of your current working directory (all files, staged and unstaged)
2. Shows the git tree hash that represents this exact state
3. Displays validation status if the snapshot has been validated
4. Provides step-by-step recovery instructions

## What is a Snapshot?

A snapshot is a **git tree hash** - a cryptographic hash that represents the exact state of all files in your working directory at a specific point in time. The same files will always produce the same hash, making snapshots deterministic and reliable.

## When are Snapshots Created?

Snapshots are automatically created:
- **BEFORE** any git operations in \`vibe-validate pre-commit\` (CRITICAL for work protection)
- When running \`vibe-validate validate\`
- When running \`vibe-validate state\`
- When running \`vibe-validate snapshot\`

## Options

- \`-v, --verbose\` - Show detailed snapshot information and educational content

## Recovery Scenarios

### Files were lost in a merge, a rebase or a reset

\`\`\`bash
# Find the last run before the loss; the second column is the tree hash
vibe-validate history list

# Look before you restore
git ls-tree -r <tree-hash>
git diff <tree-hash> -- path/to/file

# Restore one file
git show <tree-hash>:path/to/file > path/to/file
\`\`\`

### Restore everything

CAUTION: this overwrites your files, and deletes tracked files that the snapshot does not have. It does not change the index. Run \`vibe-validate snapshot\` first, so that you can undo it.

\`\`\`bash
# git 2.23 or later
git restore --source=<tree-hash> -- :/
\`\`\`

### Keep a snapshot

\`\`\`bash
git branch rescue "$(git commit-tree <tree-hash> -p HEAD -m snapshot)"
\`\`\`

## Understanding Validation Status

The \`snapshot\` command shows the validation status for the current snapshot:

- **✅ Passed** - Every step of the last recorded run passed. The suite it ran is shown; \`vv state\` shows every suite
- **❌ Failed** - The last recorded run failed; the \`vv state\` command for its errors is shown
- **❔ Not verified** - The last record says nothing certain about this snapshot; the reason is shown
- **Not yet validated** - No validation history for this snapshot

Note: The snapshot itself is always valid (it's a record of your current files). The "Validation Status" tells you whether these files passed validation checks (linting, tests, etc.).

## Examples

\`\`\`bash
# Show current snapshot and recovery instructions
vibe-validate snapshot

# Show detailed information
vibe-validate snapshot --verbose
\`\`\`

## Common Workflows

### After Pre-Commit Failure

\`\`\`bash
# pre-commit failed with "branch behind origin/main"
$ vibe-validate pre-commit
❌ Branch is behind origin/main
✓ Work protected by snapshot: abc123def456...

# View snapshot details
$ vibe-validate snapshot
📸 Current Worktree Snapshot
✓ Snapshot: abc123def456...

# Safe to merge now
$ git merge origin/main
\`\`\`

### Investigating Validation State

\`\`\`bash
# Check if current work has been validated
$ vibe-validate snapshot
📸 Current Worktree Snapshot
✓ Snapshot: abc123def456...
  Validation Status: ✅ Passed
  Last validated: 12/5/2025, 10:30:15 AM (suite default)

# View detailed validation state
$ vibe-validate state
\`\`\`

## Technical Details

Snapshots use \`git write-tree\` to create deterministic content-based hashes:
- Same files → same hash (no timestamps involved)
- Includes all files (staged and unstaged)
- Does NOT modify your git index
- Nothing protects a snapshot from \`git gc\`, which git also starts by itself: git deletes objects that no commit uses once they are older than two weeks (\`gc.pruneExpire\`), and \`git gc --prune=now\` deletes them at once

## See Also

- \`vibe-validate state\` - View validation state for current snapshot
- \`vibe-validate pre-commit\` - Run pre-commit workflow (creates snapshot automatically)
- \`vibe-validate validate\` - Run validation (creates snapshot automatically)
`);
}

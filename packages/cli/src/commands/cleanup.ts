/**
 * Cleanup Command
 *
 * Branch cleanup and temp file management.
 *
 * v0.18.0: Complete redesign with comprehensive fact-gathering,
 * GitHub API integration, and LLM-optimized YAML-only output.
 */

import { cleanupBranches } from '@vibe-validate/git';
import chalk from 'chalk';
import type { Command } from 'commander';

import { getCommandName } from '../utils/command-name.js';
import { cleanupOldTempFiles, getTempStorageInfo, formatBytes } from '../utils/temp-files.js';
import { parseWholeNumber } from '../utils/whole-number.js';
import { outputYamlResult } from '../utils/yaml-output.js';


export function cleanupCommand(program: Command): void {
  // Branch cleanup - YAML-only output
  program
    .command('cleanup')
    .description('Comprehensive branch cleanup with GitHub integration')
    .option('--dry-run', 'Preview which branches would be deleted without modifying anything')
    .action(async (options: { dryRun?: boolean }) => {
      try {
        // Run comprehensive branch cleanup
        const result = await cleanupBranches({ dryRun: options.dryRun });

        // Always output YAML (LLM-optimized)
        await outputYamlResult(result);

        // Success if no errors
        process.exit(0);
      } catch (error) {
        // Format error for YAML output
        const errorResult = {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          guidance: error instanceof Error && error.message.includes('GitHub CLI')
            ? 'Install GitHub CLI: https://cli.github.com/'
            : 'Check git repository status and permissions',
        };

        await outputYamlResult(errorResult);
        process.exit(1);
      }
    });

  // Temp files cleanup command
  program
    .command('cleanup-temp')
    .description('Clean up old temporary output files')
    .option('--older-than <days>', 'Delete output older than N days (default: 7)', parseWholeNumber, 7)
    .option('--all', 'Delete all temp files regardless of age')
    .option('--dry-run', 'Show what would be deleted without actually deleting')
    .option('--yaml', 'Output YAML only (no human-friendly display)')
    .action(async (options) => {
      try {
        const storageBefore = await getTempStorageInfo();
        const result = await cleanupOldTempFiles({
          olderThanDays: options.olderThan,
          deleteAll: options.all,
          dryRun: options.dryRun,
        });
        const storageAfter = options.dryRun ? storageBefore : await getTempStorageInfo();

        const outputResult = {
          success: result.errors.length === 0,
          deletedCount: result.deletedCount,
          freedBytes: result.freedBytes,
          errors: result.errors,
          storage: {
            before: {
              bytes: storageBefore.sizeBytes,
              formatted: formatBytes(storageBefore.sizeBytes),
              runCount: storageBefore.runCount,
            },
            after: {
              bytes: storageAfter.sizeBytes,
              formatted: formatBytes(storageAfter.sizeBytes),
              runCount: storageAfter.runCount,
            },
          },
          dryRun: options.dryRun,
        };

        if (options.yaml) {
          await outputYamlResult(outputResult);
        } else {
          displayTempCleanup(outputResult);
        }

        process.exit(outputResult.success ? 0 : 1);
      } catch (error) {
        console.error(chalk.red('❌ Temp cleanup failed:'), error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}

/**
 * Display temp cleanup results in human-friendly format
 */
// eslint-disable-next-line sonarjs/cognitive-complexity -- Display logic is inherently complex with multiple conditional branches
function displayTempCleanup(result: {
  success: boolean;
  deletedCount: number;
  freedBytes: number;
  errors: Array<{ path: string; error: string }>;
  storage: {
    before: { bytes: number; formatted: string; runCount: number };
    after: { bytes: number; formatted: string; runCount: number };
  };
  dryRun: boolean;
}): void {
  const title = result.dryRun ? '🔍 Temp Cleanup Preview (Dry Run)' : '🧹 Temp File Cleanup';
  console.log(chalk.blue(title));
  console.log(chalk.gray('─'.repeat(50)));

  // Storage before
  console.log(chalk.cyan('\n📊 Storage Usage:'));
  console.log(chalk.gray(`   Before: ${result.storage.before.formatted} (${result.storage.before.runCount} items)`));

  if (!result.dryRun) {
    console.log(chalk.gray(`   After:  ${result.storage.after.formatted} (${result.storage.after.runCount} items)`));
  }

  // Deleted count
  if (result.deletedCount > 0) {
    const icon = result.dryRun ? '→' : '✅';
    console.log(chalk.green(`\n${icon} ${result.deletedCount} item${result.deletedCount > 1 ? 's' : ''} ${result.dryRun ? 'would be deleted' : 'deleted'}`));
    console.log(chalk.gray(`   Freed space: ${formatBytes(result.freedBytes)}`));
  } else {
    console.log(chalk.gray('\nℹ️  No temp files to delete'));
  }

  // Errors
  if (result.errors.length > 0) {
    console.log(chalk.red('\n⚠️  Errors encountered:'));
    for (const error of result.errors.slice(0, 5)) {
      console.log(chalk.red(`   ${error.path}: ${error.error}`));
    }
    if (result.errors.length > 5) {
      console.log(chalk.gray(`   ... and ${result.errors.length - 5} more errors`));
    }
  }

  console.log(chalk.gray('─'.repeat(50)));

  if (result.dryRun) {
    const cmd = getCommandName();
    console.log(chalk.yellow('\n💡 This was a dry run. To actually clean up:'));
    console.log(chalk.gray(`   ${cmd} cleanup-temp`));
  } else if (result.success && result.deletedCount > 0) {
    console.log(chalk.green('\n✅ Cleanup complete!'));
  }
}

/**
 * Show verbose help with detailed documentation
 */
export function showCleanupVerboseHelp(): void {
  console.log(`# cleanup Command Reference

> Comprehensive branch cleanup with GitHub integration (v0.18.0)

## Overview

The \`cleanup\` command provides LLM-optimized branch cleanup with comprehensive fact-gathering. It analyzes all local branches, detects squash merges via GitHub API, and provides complete context for safe decision-making.

## Key Features (v0.18.0)

- **GitHub Integration**: Detects squash/rebase merges via PR data (requires \`gh\` CLI)
- **Smart Categorization**: Deletes merged branches without asking, shows complete context for others
- **Current Branch Handling**: Switches to the default branch if the current one is merged or needs review; a merged one is then deleted too
- **YAML-Only Output**: LLM-optimized structured data (no human-readable mode)
- **Dry-Run Support**: Use \`--dry-run\` to preview deletions without modifying anything

## How It Works

1. Detects the default branch (from origin/HEAD)
2. Switches to it if the current branch is merged or needs review (not with \`--dry-run\`)
3. Gathers git facts for all local branches:
   - Merge status (git branch --merged)
   - Remote tracking status (exists/deleted/never_pushed)
   - Unpushed commit count
   - Last commit date and author
4. Enriches with GitHub PR data:
   - Associated PR number and state
   - Merge method (merge/squash/rebase)
   - Merged by whom and when
5. Categorizes branches:
   - **autoDeleted**: Merged + no unpushed work
   - **needsReview**: Not merged as far as git can tell, and this clone has no copy of its remote branch (no commit for 30 days) or it has no upstream (90 days), or a deletion that failed
6. Deletes the merged ones, without asking (not with \`--dry-run\`)
7. Returns structured YAML with complete verification context

## Requirements

- **GitHub CLI (\`gh\`)**: Required for squash merge detection
  - Install: https://cli.github.com/
  - Authenticate: \`gh auth login\`
- Git repository with remote configured

## Output Format

\`\`\`yaml
context:
  repository: owner/repo
  remote: origin
  defaultBranch: main
  currentBranch: main
  switchedBranch: false

autoDeleted:
  - name: feature/old-work
    reason: merged_to_main
    recoveryCommand: "git branch feature/old-work <SHA>"

needsReview:
  - name: feature/squash-merged
    verification:
      mergedToMain: false
      remoteStatus: deleted
      unpushedCommitCount: 0
      commitsNotInDefault: 3
      prNumber: 92
      prState: merged
      mergeMethod: squash
    assessment: |
      This clone has no copy of its remote branch, so git cannot tell which commits were never pushed
      PR #92 merged on 2026-11-13 by jdutton
      A squash or rebase merge would explain why git does not count the branch as merged
      The default branch lacks 3 commits of it: check that they were merged before you delete it
    deleteCommand: "git branch -D feature/squash-merged"
    recoveryCommand: "git branch feature/squash-merged <SHA>"

summary:
  autoDeletedCount: 1
  needsReviewCount: 1
  totalBranchesAnalyzed: 15

recoveryInfo: |
  Note the SHA that git branch -D prints. Until git prunes the commit, this restores the branch:
    git branch <name> <SHA>
\`\`\`

## Exit Codes

- \`0\` - Cleanup successful (even if no branches deleted)
- \`1\` - Error (gh CLI missing, git errors, etc.)

## Examples

\`\`\`bash
# Preview which branches would be deleted (safe, no modifications)
vibe-validate cleanup --dry-run

# Run cleanup (always YAML output)
vibe-validate cleanup

# Parse YAML output
vibe-validate cleanup | yq '.needsReview[].name'

# Check if any branches need review
vibe-validate cleanup | yq '.summary.needsReviewCount'
\`\`\`

## Common Workflows

### After merging a squash-merged PR

\`\`\`bash
# PR #92 was squash-merged on GitHub
vibe-validate cleanup

# Output shows:
# needsReview:
#   - name: feature/my-pr
#     prNumber: 92
#     prState: merged
#     mergeMethod: squash

# Check that the PR contains these commits, then delete
git log main..feature/my-pr
git branch -D feature/my-pr
\`\`\`

### Review old branches

\`\`\`bash
# See all branches flagged for review
vibe-validate cleanup | yq '.needsReview'

# It may be the only copy: look at what the default branch lacks, then delete
git log main..feature/old-branch
git branch -D feature/old-branch

# Note the SHA it prints: it restores the branch until git prunes the commit
git branch feature/old-branch <SHA>
\`\`\`

## Safety Principles

1. **NEVER deletes branches with unpushed work** (non-negotiable)
2. **Deletes only merged branches** (merged + no unpushed commits)
3. **Recoverable** until git prunes the commit: each \`recoveryCommand\` holds the SHA of its branch
4. **Complete context upfront** (no follow-up questions needed)
5. **Never deletes** main, master, develop or the default branch

## Options

- \`--dry-run\` - Preview which branches would be deleted (sets \`dryRun: true\`, \`wouldDelete: [...]\`, \`autoDeleted: []\` in output)

## Breaking Changes from v0.17.x

- **Removed options**: No --main-branch, --yaml (always YAML now)
- **GitHub CLI required**: No graceful degradation (error if missing)
- **Output format changed**: New structured YAML format
- **No human-readable mode**: YAML-only for LLM consumption

## Error Recovery

**If \`gh\` CLI not found:**
\`\`\`bash
# Install GitHub CLI
brew install gh  # macOS
# or: https://cli.github.com/

# Authenticate
gh auth login
\`\`\`

**If branch has unpushed work:**
- Push work first: \`git push\`
- Or commit locally: \`git commit -am "WIP"\`
- Branch will not appear in cleanup output (safety)

**If accidentally deleted:**
\`\`\`bash
# The recoveryCommand in the output, or the SHA that git branch -D printed
git branch branch-name <SHA>
\`\`\`
`);
}

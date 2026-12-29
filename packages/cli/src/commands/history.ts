/**
 * History command - View and manage validation history
 */

import { LEDGER_REF, getGitTreeHash, lsTreeNames, verifyRef } from '@vibe-validate/git';
import {
  checkLedgerHealth,
  deleteLedger,
  getAllRunCacheEntries,
  getAllRunCacheForTree,
  listLedgerNotes,
  listOldRefs,
  listRunCacheTreeHashes,
  OLD_REF_IDLE_DAYS,
  parseOlderThan,
  parsePruneTree,
  pruneAllRunCache,
  pruneLedgerByAge,
  pruneLedgerTree,
  readLedgerNoteForDisplay,
  type DisplayNote,
  type PruneOutcome,
  type RunCacheNote,
} from '@vibe-validate/history';
import { type Command } from 'commander';

import { getCommandName } from '../utils/command-name.js';
import { findConfigPath } from '../utils/config-loader.js';
import { messageOf } from '../utils/ledger-answer.js';
import { inRepository } from '../utils/project-dir.js';
import { describeRun, runsOf, type RecordedRun } from '../utils/recorded-runs.js';
import { cleanRunCacheEntries } from '../utils/tree-hash-output.js';
import { describeWriteFailed } from '../utils/verdict.js';
import { outputYamlDocument } from '../utils/yaml-output.js';

const FULL_TREE_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** As short as git itself accepts an abbreviated id */
const SHORT_TREE_HASH = /^[0-9a-f]{4,63}$/;

/** Run a subcommand on the repository around the current directory; an error is one line on stderr and exit 1. */
async function run(doing: string, command: () => Promise<void>): Promise<void> {
  try {
    await inRepository(command);
  } catch (error) {
    console.error(`Error ${doing}: ${messageOf(error)}`);
    process.exit(1);
  }
}

/**
 * Register history command
 */
export function historyCommand(program: Command): void {
  const history = program
    .command('history')
    .description('View and manage validation history stored in git');

  history
    .command('list')
    .description('List validation history, one line per run')
    .option('-l, --limit <number>', 'Limit number of results', '20')
    .option('-b, --branch <name>', 'Filter by branch name')
    .option('-r, --run [command]', 'List run cache entries, optionally filtered by command pattern')
    .option('--yaml', 'Output in YAML format (default: table)')
    .action((options: ListOptions) => run('listing history', () => listHistory(options)));

  history
    .command('show [tree-hash]')
    .description('Show validation history (defaults to current tree hash if not specified)')
    .option('--all', 'Show all validation runs AND run cache entries')
    .option('--yaml', 'Output in YAML format (default: pretty print)')
    .action((treeHash: string | undefined, options: ShowOptions) => run('showing history', () => showHistory(treeHash, options)));

  history
    .command('prune')
    .description('Prune old validation history')
    .option('--older-than <days>', 'Remove notes older than N days (default: 90)')
    .option('--tree <hash>', 'Remove the note of one tree hash (all 40 or 64 digits)')
    .option('--all', 'Remove all history')
    .option('--run', 'Prune run cache entries instead of validation history')
    .option('--dry-run', 'Show what would be deleted without actually deleting')
    .allowExcessArguments(false)
    .action((options: PruneOptions) => run('pruning history', () => pruneHistory(options)));

  history
    .command('health')
    .description('Check validation history health')
    .action(() => run('checking history health', async () => checkHealth()));
}

interface ListOptions {
  limit: string;
  branch?: string;
  run?: boolean | string;
  yaml?: boolean;
}

/** The line, duration and errors every run cache listing shows. */
function displayRunCacheErrors({ extraction }: RunCacheNote, samples: number): void {
  if (!extraction || extraction.errors.length === 0) return;
  console.log(`  Errors: ${extraction.errors.length}`);
  for (const error of extraction.errors.slice(0, samples)) {
    const lineInfo = error.line ? `:${error.line}` : '';
    console.log(`    - ${error.file ?? '(no file)'}${lineInfo} - ${error.message.substring(0, 80)}`);
  }
  if (samples > 0 && extraction.errors.length > samples) console.log(`    ... and ${extraction.errors.length - samples} more errors`);
}

function runCacheStatus({ exitCode }: RunCacheNote): string {
  return exitCode === 0 ? '✓ PASSED' : '✗ FAILED';
}

function displayLimitHint(shown: number, total: number, what: string, command: string): void {
  if (shown >= total) return;
  console.log(`\nShowing ${shown} of ${total} ${what}`);
  console.log(`Use --limit to see more: ${getCommandName()} ${command} --limit 50`);
}

async function listRunCache(limit: number, commandFilter: string | undefined, yaml: boolean): Promise<void> {
  const all = await getAllRunCacheEntries();
  const matching = commandFilter === undefined ? all : all.filter(({ command }) => command.includes(commandFilter));
  const entries = matching.slice(0, limit);
  if (yaml) {
    // treeHash stays: the entries are about different trees
    await outputYamlDocument(entries);
    return;
  }
  const cmd = getCommandName();
  if (all.length === 0) {
    console.log('No run cache entries found');
    console.log(`\nRun cache is created automatically when you use \`${cmd} run <command>\``);
    return;
  }
  if (matching.length === 0) {
    console.log(`No run cache entries found matching command: ${commandFilter ?? ''}`);
    console.log(`\nTry a shorter pattern or check: ${cmd} history list --run`);
    return;
  }

  console.log(`\nRun Cache History (showing ${entries.length} most recent)\n`);
  for (const entry of entries) {
    const hash = (entry.treeHash ?? 'unknown').slice(0, 7);
    console.log(`${new Date(entry.timestamp).toLocaleString()}  ${hash}  ${runCacheStatus(entry)}  ${(entry.durationSecs ?? 0).toFixed(1)}s`);
    const directory = entry.workdir && ` (${entry.workdir})`;
    console.log(`  Command: ${entry.command}${directory}`);
    displayRunCacheErrors(entry, 0);
    console.log('');
  }
  console.log(`Total run cache entries: ${matching.length}`);
  displayLimitHint(entries.length, matching.length, 'entries', 'history list --run');
}

function formatDuration({ duration }: RecordedRun): string {
  return duration === undefined ? 'unknown' : `${(duration / 1000).toFixed(1)}s`;
}

function formatTime({ timestamp }: RecordedRun): string {
  return timestamp === undefined ? 'unknown time' : new Date(timestamp).toLocaleString();
}

/** Every run of every note, newest first; what cannot be read has no time, and comes last. */
async function listNotes(limit: number, branch: string | undefined, yaml: boolean): Promise<void> {
  const notes = await listLedgerNotes();
  const finished = ({ timestamp }: RecordedRun): number => (timestamp === undefined ? 0 : Date.parse(timestamp));
  const all = notes
    .flatMap(({ tree, note }) => runsOf(note).toReversed().map((entry) => ({ treeHash: tree, ...entry })))
    .sort((a, b) => finished(b) - finished(a));
  const matching = branch === undefined ? all : all.filter((entry) => entry.branch === branch);
  const entries = matching.slice(0, limit);
  if (yaml) {
    await outputYamlDocument(entries);
    return;
  }
  if (all.length === 0) {
    console.log('No validation history found');
    console.log(`\nHistory is recorded automatically when you run \`${getCommandName()} validate\``);
    return;
  }
  if (matching.length === 0) {
    console.log(`No validation history found for branch: ${branch ?? ''}`);
    return;
  }

  console.log(`\nValidation History (showing ${entries.length} most recent)\n`);
  for (const entry of entries) {
    const what = `${describeRun(entry)}  (${formatDuration(entry)})  suite=${entry.suite ?? 'unknown'}`;
    console.log(`${formatTime(entry)}  ${entry.treeHash.slice(0, 7)}  ${(entry.branch ?? '-').padEnd(20)}  ${what}`);
  }
  console.log(`\nTotal validation runs: ${all.length}`);
  console.log(`Tree hashes tracked: ${notes.length}`);
  displayLimitHint(entries.length, matching.length, 'runs', 'history list');
}

async function listHistory({ limit: rawLimit, branch, run: runs, yaml = false }: ListOptions): Promise<void> {
  if (!/^\d+$/.test(rawLimit)) throw new Error(`--limit takes a whole number (digits only), got ${JSON.stringify(rawLimit)}`);
  const limit = Number(rawLimit);
  if (runs === undefined) await listNotes(limit, branch, yaml);
  else await listRunCache(limit, typeof runs === 'string' ? runs : undefined, yaml);
}

interface ShowOptions {
  all?: boolean;
  yaml?: boolean;
}

/** The full hash of the tree asked for: `history list` prints abbreviated ones. */
async function resolveTree(requested: string | undefined): Promise<string> {
  if (requested === undefined) return (await getGitTreeHash()).hash;
  if (FULL_TREE_HASH.test(requested) || !SHORT_TREE_HASH.test(requested)) return requested;
  const recorded = verifyRef(LEDGER_REF) ? lsTreeNames(LEDGER_REF).map((path) => path.replace('/', '')) : [];
  const known = new Set([...recorded, ...(await listRunCacheTreeHashes())]);
  const matches = [...known].filter((tree) => tree.startsWith(requested));
  if (matches.length > 1) throw new Error(`tree hash ${requested} is ambiguous: ${matches.join(', ')}`);
  return matches[0] ?? requested;
}

function displayPhases({ result }: RecordedRun): void {
  if (!result || result.phases.length === 0) return;
  console.log('  Phases:');
  for (const phase of result.phases) {
    console.log(`    ${phase.passed ? '✓' : '✗'} ${phase.name} (${phase.durationSecs.toFixed(1)}s)`);
    for (const step of phase.steps.filter(({ passed }) => !passed)) console.log(`      ✗ ${step.name}: ${step.outcome}`);
  }
}

function displayRun(run: RecordedRun, index: number): void {
  const { id = run.line === undefined ? 'empty note' : `ledger line ${run.line}` } = run;
  console.log(`Run #${index + 1} (${id}):`);
  console.log(`  Status: ${describeRun(run)}`);
  if (run.id !== undefined) {
    console.log(`  Timestamp: ${formatTime(run)}`);
    console.log(`  Duration: ${formatDuration(run)}`);
    console.log(`  Suite: ${run.suite ?? 'unknown'}`);
    console.log(`  Branch: ${run.branch ?? '-'}`);
    console.log(`  Commit: ${run.headCommit ?? '-'}`);
    if (run.uncommittedChanges !== undefined) console.log(`  Uncommitted Changes: ${run.uncommittedChanges ? 'yes' : 'no'}`);
  }
  displayPhases(run);
  console.log('');
}

function displayNote(treeHash: string, { unreadable }: DisplayNote, runs: RecordedRun[]): void {
  console.log(`\nValidation History for Tree Hash: ${treeHash}`);
  if (unreadable !== undefined) {
    console.log(`The note cannot be read (${unreadable}). To discard it: ${getCommandName()} history prune --tree ${treeHash}\n`);
    return;
  }
  console.log(`Total Runs: ${runs.length}\n`);
  for (const [index, run] of runs.entries()) displayRun(run, index);
}

function displayRunCache(treeHash: string, entries: RunCacheNote[]): void {
  console.log(`\nRun Cache for Tree Hash: ${treeHash}`);
  console.log(`Total Cached Commands: ${entries.length}\n`);
  for (const [index, entry] of entries.entries()) {
    console.log(`Cache Entry #${index + 1}:`);
    console.log(`  Command: ${entry.command}`);
    if (entry.workdir) console.log(`  Working Directory: ${entry.workdir}`);
    console.log(`  Timestamp: ${new Date(entry.timestamp).toLocaleString()}`);
    console.log(`  Status: ${runCacheStatus(entry)}`);
    console.log(`  Exit Code: ${entry.exitCode}`);
    console.log(`  Duration: ${(entry.durationSecs ?? 0).toFixed(1)}s`);
    displayRunCacheErrors(entry, 3);
    console.log('');
  }
}

function exitWithoutHistory(treeHash: string, hasRunCache: boolean): never {
  if (hasRunCache) {
    console.error(`No validation history found for tree hash: ${treeHash}`);
    console.error(`\nTo see its run cache: ${getCommandName()} history show ${treeHash} --all`);
  } else {
    console.error(`No validation history or run cache found for tree hash: ${treeHash}`);
    console.error(`\nRun '${getCommandName()} history list' to see available tree hashes`);
  }
  process.exit(1);
}

/** Show the records of one tree in the order of its note, and with `--all`, or in a project without a config, its run cache. */
async function showHistory(requested: string | undefined, { all = false, yaml = false }: ShowOptions): Promise<void> {
  const treeHash = await resolveTree(requested);
  const note = FULL_TREE_HASH.test(treeHash) ? await readLedgerNoteForDisplay(treeHash) : null;
  const wantsRunCache = all || (note === null && findConfigPath() === null);
  const runCache = wantsRunCache || note === null ? await getAllRunCacheForTree(treeHash) : [];

  if (note === null && (runCache.length === 0 || !wantsRunCache)) exitWithoutHistory(treeHash, runCache.length > 0);

  const runs = note === null ? [] : runsOf(note);
  if (yaml) {
    await outputYamlDocument({
      treeHash,
      ...(note === null ? {} : { validation: { unreadable: note.unreadable, runs } }),
      ...(wantsRunCache ? { runCache: cleanRunCacheEntries(runCache) } : {}),
    });
    return;
  }
  if (note !== null) displayNote(treeHash, note, runs);
  if (runCache.length > 0) displayRunCache(treeHash, runCache);
  else if (all) console.log('\nNo run cache entries found for this tree hash.');
}

interface PruneOptions {
  olderThan?: string;
  tree?: string;
  all?: boolean;
  run?: boolean;
  dryRun?: boolean;
}

/** Say how a prune ended. @throws Error when the ledger could not be written */
function displayPruned(outcome: PruneOutcome, count: number, nothing: string, command: string): void {
  switch (outcome.kind) {
    case 'write-failed':
      throw new Error(`nothing was removed: ${describeWriteFailed(outcome)}`);
    case 'skipped-empty':
      console.log(nothing);
      return;
    case 'dry-run':
      console.log(`Would prune ${count} tree hashes`);
      console.log(`\nRun without --dry-run to execute: ${getCommandName()} ${command}`);
      return;
    case 'committed':
      console.log(`Pruned ${count} tree hashes`);
  }
}

async function pruneRunCache(dryRun: boolean): Promise<void> {
  const { notesPruned } = await pruneAllRunCache(dryRun);
  if (notesPruned === 0) {
    console.log('No run cache to prune');
    return;
  }
  console.log(`${dryRun ? 'Would prune' : 'Pruned'} ${notesPruned} cached command(s)`);
  if (dryRun) console.log(`\nRun without --dry-run to execute: ${getCommandName()} history prune --run --all`);
}

/** Delete the ledger, and name what `--all` leaves. */
function pruneEverything(dryRun: boolean): void {
  if (verifyRef(LEDGER_REF)) {
    const { totalNotes } = checkLedgerHealth();
    if (!dryRun && !deleteLedger()) throw new Error(`${LEDGER_REF} was not deleted: another run wrote to it, or a lock is held. Try again`);
    displayPruned(dryRun ? { kind: 'dry-run' } : { kind: 'committed', attempts: 1 }, totalNotes, '', 'history prune --all');
  } else {
    console.log('No history to prune');
  }
  console.log(`\nKept: the run cache (to remove it: ${getCommandName()} history prune --run)`);
  for (const { ref } of listOldRefs()) {
    console.log(`Kept: ${ref}, which vibe-validate 0.20 or older wrote; it is removed after ${OLD_REF_IDLE_DAYS} days without a write`);
  }
}

async function pruneHistory({ olderThan, tree: rawTree, all = false, run: runs = false, dryRun = false }: PruneOptions): Promise<void> {
  const days = parseOlderThan(olderThan ?? '90');
  const tree = rawTree === undefined ? undefined : parsePruneTree(rawTree);
  if (tree !== undefined && (all || runs)) throw new Error('--tree removes one note; it cannot be used with --all or --run');
  if (olderThan !== undefined && (all || runs)) throw new Error('--older-than selects validation history by age; it cannot be used with --all or --run');

  const suffix = dryRun ? ' (DRY RUN)...\n' : '...\n';
  if (runs) {
    console.log(`Pruning run cache${suffix}`);
    await pruneRunCache(dryRun);
  } else if (all) {
    console.log(`Pruning all history${suffix}`);
    pruneEverything(dryRun);
  } else if (tree === undefined) {
    console.log(`Pruning history older than ${days} days${suffix}`);
    const { removed, outcome } = await pruneLedgerByAge(days, { dryRun });
    displayPruned(outcome, removed.length, `No history older than ${days} days found`, `history prune --older-than ${days}`);
  } else {
    console.log(`Pruning history of tree ${tree}${suffix}`);
    displayPruned(await pruneLedgerTree(tree, { dryRun }), 1, `No history found for tree hash: ${tree}`, `history prune --tree ${tree}`);
  }
}

function checkHealth(): void {
  const { totalNotes, readError, shouldWarn, warningMessage } = checkLedgerHealth();
  if (readError !== undefined) throw new Error(`${LEDGER_REF} cannot be read: ${readError}`);
  console.log('\nValidation History Health Check\n');
  console.log(`Total tree hashes: ${totalNotes}`);
  console.log(shouldWarn ? `\n${warningMessage ?? ''}` : '\n✓ History is healthy');
}

/**
 * Show verbose help with detailed documentation
 */
export function showHistoryVerboseHelp(): void {
  console.log(`# history Command Reference

> View and manage validation history stored in git

## Overview

The \`history\` command provides tools to inspect, manage, and maintain the validation history of this repository. Every run is recorded under the git tree hash of the code it validated, with its suite and the result of each step.

## Subcommands

### \`list\` - List validation history

List one line per run, newest first. A run or a note that cannot be read is one line, at the end.

**Options:**
- \`-l, --limit <number>\` - Limit results (default: 20)
- \`-b, --branch <name>\` - Only runs on this branch
- \`-r, --run [command]\` - List run cache entries, optionally filtered by command pattern
- \`--yaml\` - Output as YAML

**Examples:**
\`\`\`bash
vibe-validate history list                                   # Newest 20 runs
vibe-validate history list --limit 50                        # Newest 50 runs
vibe-validate history list --branch main                     # Only main branch
vibe-validate history list --yaml                            # Machine-readable output
vibe-validate history list --run                             # All run cache entries
vibe-validate history list --run vitest                      # Filter by "vitest" command
vibe-validate history list --run "npm test"                  # Filter by "npm test"
vibe-validate history list --run comprehensive --limit 100   # Last 100 matching "comprehensive"
\`\`\`

**Output fields (validation history):**
- Timestamp - When the run finished
- Tree hash - First 7 chars of git tree hash
- Branch - Branch name
- Status - PASSED, FAILED, or NOT VERIFIED with the reason (a pass that was not recorded, or a record that cannot be read)
- Duration - How long validation took
- Suite - The suite that ran

**Output fields (run cache with --run):**
- Timestamp - When command was cached
- Tree hash - First 7 chars of git tree hash
- Status - PASSED or FAILED
- Duration - How long command took
- Command - The cached command
- Working directory - If run from subdirectory
- Error count - Number of errors extracted

***

### \`show\` - Show detailed history for a tree hash

Display all validation runs for a specific git tree hash.

**Arguments:**
- \`<tree-hash>\` - Git tree hash (full or abbreviated), as either list prints it

**Options:**
- \`--all\` - Show validation runs AND run cache entries
- \`--yaml\` - Output as YAML

**Examples:**
\`\`\`bash
vibe-validate history show abc123d            # Show validation history
vibe-validate history show abc123d --all      # Include run cache entries
vibe-validate history show abc123d --yaml     # Machine-readable
\`\`\`

**What you'll see (default):**
- All validation runs for this tree hash
- Timestamps and durations
- Pass/fail status
- Suite, phases, and each step that did not pass
- Uncommitted changes flag

**What you'll see (with --all):**
- Validation history (as above)
- **Plus**: All cached \`run\` command results
  - Command executed
  - Working directory
  - Exit code
  - Errors extracted
  - Cache timestamp

***

### \`prune\` - Remove old validation history

Delete validation history. A tree hash whose history is gone is validated again the next time.

**Options:**
- \`--older-than <days>\` - Remove notes older than N days (a whole number, default: 90); not with \`--all\` or \`--run\`
- \`--tree <hash>\` - Remove the note of one tree hash (the full hash)
- \`--all\` - Remove ALL validation history; the run cache and history written by 0.20 or older stay
- \`--run\` - Prune run cache entries instead of validation history
- \`--dry-run\` - Preview what would be deleted

**Examples:**
\`\`\`bash
vibe-validate history prune                           # Remove >90 day old
vibe-validate history prune --older-than 30           # Remove >30 days
vibe-validate history prune --dry-run                 # Preview only
vibe-validate history prune --all --dry-run           # Preview full cleanup
vibe-validate history prune --run --all               # Remove ALL run cache
vibe-validate history prune --run --all --dry-run     # Preview run cache cleanup
\`\`\`

**What gets pruned (validation history):**
- All runs of a tree hash, when every one of them is older than the threshold
- A tree hash with any recent run is kept whole
- A note that cannot be read at all

**What gets pruned (run cache with --run):**
- ALL run cache entries across all tree hashes
- Use \`--dry-run\` to preview before deleting

***

### \`health\` - Check history health

Check that the history can be read, and whether it is large enough to prune.

**Examples:**
\`\`\`bash
vibe-validate history health
\`\`\`

**Health indicators:**
- Total tree hashes tracked
- A recommendation to prune above 1000 tree hashes
- An error, with exit code 1, when git cannot read the history

## Storage Details

**Where history lives:**
- Validation history: the git ref \`refs/vibe-validate/ledger\`, one JSON record per run, keyed by git tree hash
- Run cache: \`refs/notes/vibe-validate/run/\`
- History written by 0.20 or older is not read, and is removed once nothing has written it for 14 days

## Exit Codes

- \`0\` - Success
- \`1\` - Error (git command failed, tree hash not found, etc.)

## Common Workflows

### View recent validation activity
\`\`\`bash
vibe-validate history list --limit 10
\`\`\`

### Investigate specific tree hash
\`\`\`bash
# From validation output, copy tree hash, then:
vibe-validate history show <tree-hash>
\`\`\`

### Clean up old history
\`\`\`bash
# Preview first
vibe-validate history prune --older-than 60 --dry-run

# If looks good, execute
vibe-validate history prune --older-than 60
\`\`\`

### Check storage health
\`\`\`bash
vibe-validate history health
\`\`\`

## Integration with CI

History stays in this clone (its worktrees share it) and is not pushed. CI keeps its own.
`);
}

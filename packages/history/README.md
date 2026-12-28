# @vibe-validate/history

Stores and reads what vibe-validate remembers in a git repository:

- **The ledger** (`refs/vibe-validate/ledger`): what each validation run recorded about a git tree, step by step. `vibe-validate validate`, `pre-commit`, `state` and `history` all answer from it.
- **The run cache** (`refs/notes/vibe-validate/run/...`): results of `vibe-validate run <command>`.

Everything stays in the local repository. Nothing here pushes it.

## Installation

```bash
npm install @vibe-validate/history
```

All functions work on the git repository of the current directory.

## Reading the ledger

A tree has one note, with one record per run that executed something. Records are appended, so the newest is last.

```typescript
import { getGitTreeHash } from '@vibe-validate/git';
import { listLedgerNotes, readLedgerNoteForDisplay } from '@vibe-validate/history';

const { hash } = await getGitTreeHash();
const note = await readLedgerNoteForDisplay(hash); // null when nothing is recorded for this tree

for (const { lineNo, record, blocking } of note?.records ?? []) {
  if (record === undefined) {
    console.log(`line ${lineNo} cannot be read: ${blocking}`);
    continue;
  }
  for (const step of record.steps) {
    console.log(`${record.runId} ${step.name}: ${step.outcome}`);
  }
}

console.log(`${(await listLedgerNotes()).length} trees have a note`);
```

These records are for display. Whether they answer a request is for `decide()` alone.

## Is this tree already validated?

`decide()` answers from the note of one tree. A step is covered only by a pass of the same step (its fingerprint) on the same tree, submodules and runtime, or by its advisory failure if it has `continueOnError`. The answer is a `hit` when every required step is covered.

```typescript
import { DEFAULT_CACHE_ENV } from '@vibe-validate/config';
import { getGitTreeHash, readLedgerNote } from '@vibe-validate/git';
import { computeRuntime, decide, stepFingerprint } from '@vibe-validate/history';

const { hash, submodules } = await getGitTreeHash();
const lint = stepFingerprint({ name: 'lint', command: 'npm run lint', effectiveCwd: '.', continueOnError: false });

const decision = decide(
  {
    tree: hash,
    submodules: submodules ?? 'unknown', // 'unknown' never hits
    ...computeRuntime(DEFAULT_CACHE_ENV), // or the configuration's own `cacheEnv`
    required: [{ name: 'lint', fingerprint: lint }],
  },
  await readLedgerNote(hash),
);

if (decision.kind === 'hit') {
  console.log(`passed in run ${decision.covered.get(lint)?.runId}`);
} else {
  console.log(`not covered: ${decision.uncovered.get(lint)?.code}`);
}
```

## Pruning

Nothing is pruned automatically, except the two notes refs that 0.20 and earlier wrote, which `cleanupOldRefs()` deletes once they are idle for `OLD_REF_IDLE_DAYS` days.

```typescript
import { checkLedgerHealth, pruneAllRunCache, pruneLedgerByAge } from '@vibe-validate/history';

const { shouldWarn, warningMessage } = checkLedgerHealth();
if (shouldWarn) console.log(warningMessage);

const { removed } = await pruneLedgerByAge(90, { dryRun: true });
console.log(`Would remove the notes of ${removed.length} trees`);

const { notesPruned } = await pruneAllRunCache(true); // true: dry run
console.log(`Would remove ${notesPruned} cached commands`);
```

`pruneLedgerTree(tree)` removes the note of one tree, and `deleteLedger()` removes the whole ledger.

## API

| Purpose | Exports |
| --- | --- |
| Answer a request | `decide`, `stepFingerprint`, `effectiveWorkingDirectory`, `computeRuntime` |
| Write | `writeLedgerRecord`, `withholdPasses` |
| Read for display | `listLedgerNotes`, `readLedgerNoteForDisplay` |
| Record format | `LedgerRecordSchema`, `LedgerStepEntrySchema`, `serializeRecord`, `LEDGER_RECORD_VERSION`, `KNOWN_OUTCOMES`, `COVERING_OUTCOMES` |
| Upkeep | `checkLedgerHealth`, `pruneLedgerByAge`, `pruneLedgerTree`, `deleteLedger`, `parseOlderThan`, `parsePruneTree`, `listOldRefs`, `cleanupOldRefs`, `OLD_REF_IDLE_DAYS` |
| Run cache | `listRunCacheEntries`, `getRunCacheEntry`, `getAllRunCacheForTree`, `listRunCacheTreeHashes`, `getAllRunCacheEntries`, `pruneAllRunCache` |

The types are exported beside them; see [src/index.ts](./src/index.ts).

## What a record holds

The tree hash, submodule hashes, runtime versions, start and finish time, branch, HEAD commit, the command and suite, and for each executed step its name, outcome and duration. A failed step also has its extracted errors and the paths of its output files, which can contain whatever the step printed and your temp directory's path. Environment variables listed in `cacheEnv` are recorded by name only, never by value.

## Work protection

The tree hash of a run names a git tree that holds the files as they were, so it can bring back work you lost. Nothing in the ledger keeps that tree alive: once `git gc` prunes its objects, the record remains but the files are gone. See the [Work Protection Guide](../../docs/work-protection.md).

## License

MIT

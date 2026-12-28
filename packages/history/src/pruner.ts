/**
 * Pruning the run cache.
 *
 * @packageDocumentation
 */

import { removeNotesRefs } from '@vibe-validate/git';

import { getAllRunCacheForTree, listRunCacheTreeHashes } from './run-cache-reader.js';
import type { PruneResult } from './types.js';

/**
 * Prune all run cache entries
 *
 * @param dryRun - If true, don't actually delete (default: false)
 * @returns Prune result
 */
export async function pruneAllRunCache(dryRun: boolean = false): Promise<PruneResult> {
  let notesPruned = 0;

  for (const treeHash of await listRunCacheTreeHashes()) {
    const entries = await getAllRunCacheForTree(treeHash);
    if (entries.length === 0) {
      continue;
    }
    notesPruned += dryRun ? entries.length : removeNotesRefs(`refs/notes/vibe-validate/run/${treeHash}`);
  }

  return { notesPruned };
}

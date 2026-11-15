/**
 * Worker thread for ledger-writer.integration.test.ts: runs one ordinary
 * `git update-ref` off the main thread, so a reference-transaction hook can
 * hold it at "prepared" (its ref locks held) while the writer runs.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { executeGitCommand } from '@vibe-validate/git';

const { repo, ref, oid } = workerData;
const result = executeGitCommand(['update-ref', ref, oid], { cwd: repo, scrubGitEnv: true, ignoreErrors: true, suppressStderr: true });
parentPort.postMessage(result.success);

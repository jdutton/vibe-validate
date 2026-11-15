/**
 * One interactive `git cat-file --batch` process.
 *
 * The ledger writer must read the ledger ref and then, by the object ids that
 * answer names, the tip's tree, a subtree and a blob, all pinned to one tip
 * (spec 2.6 step 1). `executeGitCommand` spawns through `spawnSync`, which
 * cannot send a request that depends on an earlier answer, so this module is
 * the one place in vibe-validate outside `executeGitCommand` that spawns git:
 * an async `spawn` with `shell: false`, the ambient environment and
 * `LC_ALL=C`.
 *
 * Nothing here reads stderr. Every decision comes from stdout and the exit
 * code.
 *
 * @packageDocumentation
 */

import { spawn, type ChildProcess } from 'node:child_process';

/** One answer from `cat-file --batch`. */
export type BatchResponse =
  | { kind: 'missing'; name: string }
  | { kind: 'object'; oid: string; type: string; content: Buffer };

const MISSING_SUFFIX = ' missing';
const OBJECT_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (\d+)$/;

function protocolError(detail: string): Error {
  return new Error(`unexpected cat-file response: ${detail}`);
}

/**
 * Parse the first complete response at the start of `buf`.
 *
 * @param buf - Bytes received so far
 * @returns The response and how many bytes it used, or `null` when more bytes
 *   are needed
 * @throws Error when the bytes are not a `cat-file --batch` response
 */
export function parseBatchResponse(buf: Buffer): { response: BatchResponse; consumed: number } | null {
  const newline = buf.indexOf(0x0a);
  if (newline === -1) return null;
  const header = buf.subarray(0, newline).toString('utf8');

  const match = OBJECT_HEADER.exec(header);
  if (match) {
    const [, oid = '', type = '', sizeText = ''] = match;
    const size = Number(sizeText);
    const start = newline + 1;
    const end = start + size;
    if (buf.length < end + 1) return null;
    if (buf[end] !== 0x0a) throw protocolError(`object ${oid} not followed by a newline`);
    return { response: { kind: 'object', oid, type, content: buf.subarray(start, end) }, consumed: end + 1 };
  }
  if (header.endsWith(MISSING_SUFFIX)) {
    return { response: { kind: 'missing', name: header.slice(0, -MISSING_SUFFIX.length) }, consumed: newline + 1 };
  }
  throw protocolError(JSON.stringify(header));
}

/** A live `cat-file --batch` process answering requests in order. */
export interface CatFileSession {
  /**
   * Ask for one object by name or id.
   *
   * @param name - Anything `cat-file --batch` accepts on one line
   * @returns The object, or `missing`
   * @throws Error when the process failed or exited before answering
   */
  request(name: string): Promise<BatchResponse>;
  /**
   * End the process and wait for it to exit.
   *
   * @returns The exit code (1 when killed by a signal)
   */
  close(): Promise<number>;
}

interface Pending {
  resolve: (response: BatchResponse) => void;
  reject: (error: Error) => void;
}

/**
 * Start one `git cat-file --batch` in the current directory.
 *
 * Requests may be pipelined; answers arrive in request order. A process that
 * exits or fails to spawn rejects every pending and later request.
 *
 * @returns The session; callers must `close()` it
 */
export function openCatFileSession(): CatFileSession {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- git is a standard system command; shell-free spawn, the batch protocol needs a live process
  const child: ChildProcess = spawn('git', ['cat-file', '--batch'], {
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, LC_ALL: 'C' },
  });

  const pending: Pending[] = [];
  let received: Buffer = Buffer.alloc(0);
  let failure: Error | undefined;
  let exitCode: number | undefined;
  let onExit: ((code: number) => void) | undefined;

  const fail = (error: Error): void => {
    failure ??= error;
    for (const waiter of pending.splice(0)) waiter.reject(failure);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    received = Buffer.concat([received, chunk]);
    try {
      let parsed = parseBatchResponse(received);
      while (parsed !== null && pending.length > 0) {
        received = received.subarray(parsed.consumed);
        pending.shift()?.resolve(parsed.response);
        parsed = parseBatchResponse(received);
      }
    } catch (error) {
      fail(error as Error);
      child.kill();
    }
  });
  child.stdin?.on('error', (error: Error) => fail(error));
  child.on('error', (error: Error) => fail(error));
  child.on('close', (code: number | null) => {
    exitCode = code ?? 1;
    fail(new Error(`git cat-file --batch exited with code ${exitCode}`));
    onExit?.(exitCode);
  });

  return {
    request(name: string): Promise<BatchResponse> {
      if (/[\n\r]/.test(name)) return Promise.reject(new Error(`cat-file request holds a newline: ${JSON.stringify(name)}`));
      if (failure) return Promise.reject(failure);
      return new Promise<BatchResponse>((resolve, reject) => {
        pending.push({ resolve, reject });
        child.stdin?.write(`${name}\n`);
      });
    },
    close(): Promise<number> {
      if (exitCode !== undefined) return Promise.resolve(exitCode);
      return new Promise<number>((resolve) => {
        onExit = resolve;
        child.stdin?.end();
      });
    },
  };
}

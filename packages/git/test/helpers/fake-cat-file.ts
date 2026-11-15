/**
 * An in-memory stand-in for a `git cat-file --batch` child process, for unit
 * tests that stub `node:child_process` `spawn`. It answers each request line
 * the way git does: `<oid> <type> <size>\n<content>\n`, or `<name> missing\n`.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { vi } from 'vitest';

export interface FakeObject {
  type: 'blob' | 'tree' | 'commit';
  content: Buffer;
  /** The id reported for a request by name; defaults to the name itself. */
  oid?: string;
}

export interface FakeCatFileOptions {
  /** Exit with this code, unanswered, when the Nth request (1-based) arrives. */
  dieOnRequest?: number;
  /** Exit code on a normal close. */
  exitCode?: number;
  /** Record requests but never answer them (the test writes stdout itself). */
  silent?: boolean;
  /** Deliver each response in data events of at most this many bytes (1 = byte by byte). */
  chunkSize?: number;
}

export interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  requests: string[];
  kill: () => boolean;
}

/** Write `bytes` to the fake's stdout, in separate writes of `chunkSize` when set. */
function writeChunked(child: FakeChild, bytes: Buffer, chunkSize?: number): void {
  const step = chunkSize ?? bytes.length;
  for (let offset = 0; offset < bytes.length && !child.stdout.writableEnded; offset += step) {
    child.stdout.write(bytes.subarray(offset, offset + step));
  }
}

/** Encode raw tree object content, as `cat-file --batch` returns it. */
export function encodeTree(entries: Array<{ mode: string; name: string; oid: string }>): Buffer {
  return Buffer.concat(
    entries.map((entry) =>
      Buffer.concat([Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.oid, 'hex')]),
    ),
  );
}

/** A fake `cat-file --batch` child answering from `objects` (keyed by name or oid). */
export function createFakeCatFile(
  objects: Map<string, FakeObject>,
  options: FakeCatFileOptions = {},
): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.requests = [];
  let pending = '';
  let closed = false;

  const finish = (code: number): void => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    setImmediate(() => child.emit('close', code, null));
  };
  child.kill = () => {
    finish(1);
    return true;
  };

  child.stdin.on('data', (chunk: Buffer) => {
    pending += chunk.toString();
    let newline = pending.indexOf('\n');
    while (newline !== -1 && !closed) {
      const name = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      child.requests.push(name);
      if (options.dieOnRequest === child.requests.length) {
        finish(128);
        return;
      }
      const object = objects.get(name);
      if (options.silent) {
        // Leave the answer to the test.
      } else if (object) {
        const header = Buffer.from(`${object.oid ?? name} ${object.type} ${object.content.length}\n`);
        writeChunked(child, Buffer.concat([header, object.content, Buffer.from('\n')]), options.chunkSize);
      } else {
        writeChunked(child, Buffer.from(`${name} missing\n`), options.chunkSize);
      }
      newline = pending.indexOf('\n');
    }
  });
  child.stdin.on('end', () => finish(options.exitCode ?? 0));
  return child;
}

/**
 * Make the next `spawn` return a fake cat-file answering from `objects`. The
 * calling test file must `vi.mock('node:child_process')` with `spawn: vi.fn()`.
 */
export function stubNextSpawn(objects: Record<string, FakeObject>, options: FakeCatFileOptions = {}): FakeChild {
  const child = createFakeCatFile(new Map(Object.entries(objects)), options);
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

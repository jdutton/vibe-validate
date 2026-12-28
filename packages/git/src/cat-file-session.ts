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

import { GIT_TIMEOUT } from './git-executor.js';

/** One answer from `cat-file --batch`. */
export type BatchResponse =
  | { kind: 'missing'; name: string }
  | { kind: 'object'; oid: string; type: string; content: Buffer }
  | { kind: 'oversize'; oid: string; type: string; size: number };

/** A parsed `cat-file --batch` header line (without its newline). */
export type BatchHeader =
  | { kind: 'missing'; name: string }
  | { kind: 'object'; oid: string; type: string; size: number };

const MISSING_SUFFIX = ' missing';
const OBJECT_HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (\d+)$/;
const NEWLINE = 0x0a;

function protocolError(detail: string): Error {
  return new Error(`unexpected cat-file response: ${detail}`);
}

/**
 * Parse one `cat-file --batch` header line.
 *
 * @param line - The header, without its trailing newline
 * @throws Error when the line is not a header `cat-file --batch` writes
 */
export function parseBatchHeader(line: string): BatchHeader {
  const match = OBJECT_HEADER.exec(line);
  if (match) {
    const [, oid = '', type = '', sizeText = ''] = match;
    return { kind: 'object', oid, type, size: Number(sizeText) };
  }
  if (line.endsWith(MISSING_SUFFIX)) return { kind: 'missing', name: line.slice(0, -MISSING_SUFFIX.length) };
  throw protocolError(JSON.stringify(line));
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
  const newline = buf.indexOf(NEWLINE);
  if (newline === -1) return null;
  const header = parseBatchHeader(buf.subarray(0, newline).toString('utf8'));
  if (header.kind === 'missing') return { response: header, consumed: newline + 1 };
  const start = newline + 1;
  const end = start + header.size;
  if (buf.length < end + 1) return null;
  if (buf[end] !== NEWLINE) throw protocolError(`object ${header.oid} not followed by a newline`);
  const { oid, type } = header;
  return { response: { kind: 'object', oid, type, content: buf.subarray(start, end) }, consumed: end + 1 };
}

/** A live `cat-file --batch` process answering requests in order. */
export interface CatFileSession {
  /**
   * Ask for one object by name or id.
   *
   * @param name - Anything `cat-file --batch` accepts on one line
   * @param maxBytes - Largest content to buffer; a larger object is answered
   *   `oversize` from its header and its content is discarded as it streams,
   *   never held in memory. Default: no limit.
   * @returns The object, `oversize`, or `missing`
   * @throws Error when the process failed or exited before answering
   */
  request(name: string, maxBytes?: number): Promise<BatchResponse>;
  /**
   * End the process and wait for it to exit. Safe to call more than once;
   * every call resolves with the same exit code.
   *
   * @returns The exit code (1 when killed by a signal or never started)
   */
  close(): Promise<number>;
}

interface Pending {
  maxBytes: number;
  resolve: (response: BatchResponse) => void;
  reject: (error: Error) => void;
}

/** The object whose content is arriving: kept, or discarded as oversize. */
interface Body {
  header: { oid: string; type: string; size: number };
  keep: boolean;
  /** Content bytes plus the trailing newline still to come. */
  remaining: number;
  /** The last byte discarded, to check the trailing newline of a skipped body. */
  lastByte: number;
}

/**
 * Incremental parser for the batch output stream. Chunks are held as received
 * and concatenated only once a complete header or a complete kept body is
 * present, so a large object costs one copy, not one per chunk; an oversize
 * body is discarded as it arrives.
 */
class BatchStream {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private body: Body | null = null;

  constructor(
    private readonly nextLimit: () => number | undefined,
    private readonly emit: (response: BatchResponse) => void,
  ) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    while (this.step()) {
      // Each step consumes one header or finishes one body.
    }
  }

  /** Advance by one header or one finished body; false when more bytes are needed. */
  private step(): boolean {
    if (this.body) return this.body.keep ? this.finishKept(this.body) : this.skip(this.body);
    const newline = this.indexOfNewline();
    if (newline === -1) return false;
    const limit = this.nextLimit();
    if (limit === undefined) throw protocolError('output with no request pending');
    const header = parseBatchHeader(this.take(newline + 1).subarray(0, newline).toString('utf8'));
    if (header.kind === 'missing') {
      this.emit(header);
      return true;
    }
    this.body = { header, keep: header.size <= limit, remaining: header.size + 1, lastByte: NEWLINE };
    return true;
  }

  private finishKept(body: Body): boolean {
    if (this.buffered < body.remaining) return false;
    const data = this.take(body.remaining);
    if (data[body.header.size] !== NEWLINE) throw protocolError(`object ${body.header.oid} not followed by a newline`);
    this.body = null;
    const { oid, type } = body.header;
    this.emit({ kind: 'object', oid, type, content: data.subarray(0, body.header.size) });
    return true;
  }

  private skip(body: Body): boolean {
    while (body.remaining > 0 && this.chunks.length > 0) {
      const first = this.chunks[0];
      const used = Math.min(first.length, body.remaining);
      body.lastByte = first[used - 1] ?? body.lastByte;
      body.remaining -= used;
      this.buffered -= used;
      if (used === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(used);
    }
    if (body.remaining > 0) return false;
    if (body.lastByte !== NEWLINE) throw protocolError(`object ${body.header.oid} not followed by a newline`);
    this.body = null;
    const { oid, type, size } = body.header;
    this.emit({ kind: 'oversize', oid, type, size });
    return true;
  }

  /** Position of the first newline across the held chunks, or -1. */
  private indexOfNewline(): number {
    let offset = 0;
    for (const chunk of this.chunks) {
      const at = chunk.indexOf(NEWLINE);
      if (at !== -1) return offset + at;
      offset += chunk.length;
    }
    return -1;
  }

  /** Remove and return the first `n` held bytes (no copy when one chunk holds them). */
  private take(n: number): Buffer {
    const first = this.chunks[0];
    let out: Buffer;
    if (first.length >= n) {
      out = first.subarray(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
    } else {
      const all = Buffer.concat(this.chunks, this.buffered);
      out = all.subarray(0, n);
      this.chunks = all.length > n ? [all.subarray(n)] : [];
    }
    this.buffered -= n;
    return out;
  }
}

/**
 * Start one `git cat-file --batch` in the current directory.
 *
 * Requests may be pipelined; answers arrive in request order. A process that
 * exits, fails to spawn or sends nothing for {@link GIT_TIMEOUT} while an answer
 * or its exit is awaited rejects every pending and later request.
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
  let failure: Error | undefined;
  // Assigned synchronously by the Promise executor below.
  let markExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    markExited = resolve;
  });

  const fail = (error: Error): void => {
    failure ??= error;
    for (const waiter of pending.splice(0)) waiter.reject(failure);
  };
  let closing = false;
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const stopTimer = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const settleExit = (code: number): void => {
    ended = true;
    stopTimer();
    markExited(code);
  };
  /** Limit the silence from now on, unless it is limited already. */
  const startTimer = (): void => {
    if (ended) return;
    timer ??= setTimeout(() => {
      fail(new Error(`git cat-file --batch sent nothing for ${GIT_TIMEOUT / 1000} s`));
      child.kill('SIGKILL');
      // A process that git started can keep the pipe open, and then no close comes
      settleExit(1);
    }, GIT_TIMEOUT).unref();
  };
  const stream = new BatchStream(
    () => pending[0]?.maxBytes,
    (response) => pending.shift()?.resolve(response),
  );

  child.stdout?.on('data', (chunk: Buffer) => {
    if (failure) return;
    stopTimer();
    try {
      stream.push(chunk);
    } catch (error) {
      fail(error as Error);
      child.kill();
    }
    if (pending.length > 0 || closing) startTimer();
  });
  child.stdin?.on('error', (error: Error) => fail(error));
  child.on('error', (error: Error) => {
    fail(error);
    // A process that never started emits no exit; close() must still settle.
    settleExit(1);
  });
  child.on('close', (code: number | null) => {
    const exitCode = code ?? 1;
    fail(new Error(`git cat-file --batch exited with code ${exitCode}`));
    settleExit(exitCode);
  });

  return {
    request(name: string, maxBytes = Number.POSITIVE_INFINITY): Promise<BatchResponse> {
      if (/[\n\r]/.test(name)) return Promise.reject(new Error(`cat-file request holds a newline: ${JSON.stringify(name)}`));
      if (failure) return Promise.reject(failure);
      return new Promise<BatchResponse>((resolve, reject) => {
        pending.push({ maxBytes, resolve, reject });
        startTimer();
        child.stdin?.write(`${name}\n`);
      });
    },
    close(): Promise<number> {
      if (child.stdin && !child.stdin.writableEnded) child.stdin.end();
      closing = true;
      startTimer();
      return exited;
    },
  };
}

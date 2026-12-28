/**
 * Unit tests for the `cat-file --batch` session and its response parser, with
 * `spawn` stubbed by an in-memory cat-file. Real-git behaviour is pinned in
 * ledger-plumbing.integration.test.ts.
 */

import type * as ChildProcessModule from 'node:child_process';
import { spawn } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openCatFileSession, parseBatchResponse } from '../src/cat-file-session.js';
import { GIT_TIMEOUT } from '../src/git-executor.js';

import { stubNextSpawn, type FakeObject } from './helpers/fake-cat-file.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return { ...actual, spawn: vi.fn() };
});

const OID = 'a'.repeat(40);
const OID_TWO = 'b'.repeat(40);

function blob(text: string, oid = OID): FakeObject {
  return { type: 'blob', oid, content: Buffer.from(text) };
}

beforeEach(() => {
  vi.mocked(spawn).mockReset();
});

describe('parseBatchResponse', () => {
  it('returns null until the header line is complete', () => {
    expect(parseBatchResponse(Buffer.from(`${OID} blob 3`))).toBeNull();
  });

  it('returns null until the content and its trailing newline have arrived', () => {
    expect(parseBatchResponse(Buffer.from(`${OID} blob 3\nab`))).toBeNull();
    expect(parseBatchResponse(Buffer.from(`${OID} blob 3\nabc`))).toBeNull();
  });

  it('parses a missing response and reports the bytes consumed', () => {
    const buf = Buffer.from('refs/x:ab/cd missing\nrest');
    expect(parseBatchResponse(buf)).toEqual({
      response: { kind: 'missing', name: 'refs/x:ab/cd' },
      consumed: 'refs/x:ab/cd missing\n'.length,
    });
  });

  it('parses an object with binary content exactly', () => {
    const content = Buffer.from([0x0a, 0xff, 0x0d, 0x00]);
    const buf = Buffer.concat([Buffer.from(`${OID} blob 4\n`), content, Buffer.from('\nnext')]);
    const parsed = parseBatchResponse(buf);
    expect(parsed?.consumed).toBe(buf.length - 'next'.length);
    expect(parsed?.response).toMatchObject({ kind: 'object', oid: OID, type: 'blob' });
    expect(parsed?.response.kind === 'object' && parsed.response.content.equals(content)).toBe(true);
  });

  it('rejects a header it does not understand', () => {
    expect(() => parseBatchResponse(Buffer.from('what is this\n'))).toThrow(/unexpected cat-file response/);
    expect(() => parseBatchResponse(Buffer.from(`${OID} blob -1\n`))).toThrow(/unexpected cat-file response/);
  });

  it('rejects an object not followed by a newline', () => {
    expect(() => parseBatchResponse(Buffer.from(`${OID} blob 1\naX`))).toThrow(/unexpected cat-file response/);
  });
});

describe('openCatFileSession', () => {
  it('spawns git cat-file --batch without a shell and with LC_ALL=C', async () => {
    stubNextSpawn({});
    const session = openCatFileSession();
    await session.close();
    const [command, args, options] = vi.mocked(spawn).mock.calls[0] ?? [];
    expect(command).toBe('git');
    expect(args).toEqual(['cat-file', '--batch']);
    expect(options).toMatchObject({ shell: false, env: expect.objectContaining({ LC_ALL: 'C' }) });
  });

  it('answers pipelined requests in order', async () => {
    stubNextSpawn({ one: blob('1'), two: blob('22', OID_TWO) });
    const session = openCatFileSession();
    const [a, b, c] = await Promise.all([session.request('one'), session.request('nope'), session.request('two')]);
    expect(a).toMatchObject({ kind: 'object', oid: OID });
    expect(b).toEqual({ kind: 'missing', name: 'nope' });
    expect(c.kind === 'object' && c.content.toString()).toBe('22');
    expect(await session.close()).toBe(0);
  });

  it('rejects a request name holding a newline before writing it', async () => {
    const child = stubNextSpawn({});
    const session = openCatFileSession();
    await expect(session.request('a\nb')).rejects.toThrow(/newline/);
    await session.close();
    expect(child.requests).toEqual([]);
  });

  it('rejects pending and later requests when git exits early', async () => {
    stubNextSpawn({ one: blob('1') }, { dieOnRequest: 2 });
    const session = openCatFileSession();
    await expect(session.request('one')).resolves.toMatchObject({ kind: 'object' });
    await expect(session.request('two')).rejects.toThrow(/exited with code 128/);
    await expect(session.request('three')).rejects.toThrow(/exited with code 128/);
    expect(await session.close()).toBe(128);
  });

  it('rejects requests when git cannot be spawned', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    const pending = session.request('x');
    child.emit('error', new Error('spawn git ENOENT'));
    await expect(pending).rejects.toThrow(/ENOENT/);
    await expect(session.request('y')).rejects.toThrow(/ENOENT/);
  });

  it('rejects a malformed response and stops the process', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    const pending = session.request('x');
    child.stdout.write('garbage line\n');
    await expect(pending).rejects.toThrow(/unexpected cat-file response/);
    await session.close();
  });
});

describe('openCatFileSession streaming and limits', () => {
  it('reassembles responses split byte by byte across data events', async () => {
    const content = Buffer.from([0x0a, 0x00, 0xff, 0x0d, 0x0a]);
    stubNextSpawn({ one: { type: 'blob', oid: OID, content } }, { chunkSize: 1 });
    const session = openCatFileSession();
    const [a, b] = await Promise.all([session.request('one'), session.request('nope')]);
    expect(a.kind === 'object' && a.content.equals(content)).toBe(true);
    expect(b).toEqual({ kind: 'missing', name: 'nope' });
    await session.close();
  });

  it('answers an object over maxBytes as oversize from its header, then keeps reading', async () => {
    stubNextSpawn({ big: blob('0123456789'), small: blob('ok', OID_TWO) }, { chunkSize: 3 });
    const session = openCatFileSession();
    const [big, small] = await Promise.all([session.request('big', 4), session.request('small', 4)]);
    expect(big).toEqual({ kind: 'oversize', oid: OID, type: 'blob', size: 10 });
    expect(small.kind === 'object' && small.content.toString()).toBe('ok');
    await session.close();
  });

  it('an object exactly at maxBytes is returned whole', async () => {
    stubNextSpawn({ one: blob('1234') });
    const session = openCatFileSession();
    const read = await session.request('one', 4);
    expect(read.kind === 'object' && read.content.toString()).toBe('1234');
    await session.close();
  });

  it('rejects a skipped oversize body not followed by a newline', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    const pending = session.request('x', 1);
    child.stdout.write(`${OID} blob 3\nabcX`);
    await expect(pending).rejects.toThrow(/not followed by a newline/);
    await session.close();
  });

  it('rejects output that arrives with no request pending', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    child.stdout.write('x missing\n');
    await expect(session.request('y')).rejects.toThrow(/no request pending/);
    await session.close();
  });

  it('close called twice before exit resolves both calls with the exit code', async () => {
    stubNextSpawn({});
    const session = openCatFileSession();
    const first = session.close();
    const second = session.close();
    expect(await Promise.all([first, second])).toEqual([0, 0]);
    expect(await session.close()).toBe(0);
  });

  it('close settles when git never started', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    child.emit('error', new Error('spawn git ENOENT'));
    expect(await session.close()).toBe(1);
  });
});

describe('openCatFileSession when git does not answer', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('kills git at the limit of every git command, and rejects pending and later requests', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const kill = vi.spyOn(child, 'kill');
    const session = openCatFileSession();
    const pending = expect(session.request('x')).rejects.toThrow(/sent nothing for 30 s/);
    vi.advanceTimersByTime(GIT_TIMEOUT - 1);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await pending;
    expect(kill).toHaveBeenCalled();
    await expect(session.request('y')).rejects.toThrow(/sent nothing for 30 s/);
    expect(await session.close()).toBe(1);
  });

  /** Let what was written to the fake's stdout arrive. */
  const arrive = () => new Promise((resolve) => { setImmediate(resolve); });

  it('starts the limit again with every piece of an answer', async () => {
    const child = stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    const answer = session.request('x');
    for (const piece of [`${OID} blob`, ' 3\n', 'abc', '\n']) {
      vi.advanceTimersByTime(GIT_TIMEOUT - 1);
      child.stdout.write(piece);
      await arrive();
    }
    expect(await answer).toMatchObject({ kind: 'object', oid: OID });
    await session.close();
  });

  it('does not start the limit again with another request', async () => {
    stubNextSpawn({}, { silent: true });
    const session = openCatFileSession();
    const requests = [expect(session.request('x')).rejects.toThrow(/sent nothing/)];
    vi.advanceTimersByTime(GIT_TIMEOUT - 1);
    requests.push(expect(session.request('y')).rejects.toThrow(/sent nothing/));
    vi.advanceTimersByTime(1);
    await Promise.all(requests);
  });

  it('has no limit while nothing is asked', async () => {
    const child = stubNextSpawn({ one: blob('1') });
    const kill = vi.spyOn(child, 'kill');
    const session = openCatFileSession();
    vi.advanceTimersByTime(GIT_TIMEOUT * 2);
    await session.request('one');
    vi.advanceTimersByTime(GIT_TIMEOUT * 2);
    expect(await session.request('one')).toMatchObject({ kind: 'object' });
    expect(kill).not.toHaveBeenCalled();
    expect(await session.close()).toBe(0);
  });

  it('does not keep the process alive by its timer', async () => {
    stubNextSpawn({}, { silent: true });
    const start = vi.spyOn(globalThis, 'setTimeout');
    const session = openCatFileSession();
    const pending = expect(session.request('x')).rejects.toThrow(/exited/);
    const timers = start.mock.results.map(({ value }) => (value as NodeJS.Timeout).hasRef());
    start.mockRestore();
    expect(timers).toEqual([false]);
    await session.close();
    await pending;
  });

  it('close settles at the limit even when killed git does not go away', async () => {
    const child = stubNextSpawn({}, { silent: true });
    child.kill = () => true;
    child.stdin.removeAllListeners('end');
    const closed = openCatFileSession().close();
    vi.advanceTimersByTime(GIT_TIMEOUT);
    expect(await closed).toBe(1);
  });

  it('leaves no timer behind once git has exited', async () => {
    stubNextSpawn({});
    await openCatFileSession().close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

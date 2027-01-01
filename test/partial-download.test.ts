import { bindArchive } from '../src/ownership.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BlackboardSession } from '../src/browser.ts';
import { ArchiveDatabase } from '../src/database.ts';
import { downloadContentFile } from '../src/downloads.ts';

function fileSession() {
  const session = new BlackboardSession({ baseUrl: 'https://example.invalid' });
  session.xsrfToken = 'synthetic';
  const reply = { status: 200, headers: {} as Record<string, string>, body: 'abc', disposed: 0, reads: 0 };
  const conditions: (string | undefined)[] = [];
  session.context = { request: { get: async (url, options) => {
    conditions.push(options.headers['If-None-Match']);
    return {
      status: () => reply.status, ok: () => reply.status >= 200 && reply.status < 300,
      headers: () => reply.headers, url: () => url,
      json: async () => { reply.reads++; return { results: [{ id: 'grade', score: 0 }] }; },
      body: async () => { reply.reads++; return Buffer.from(reply.body); },
      dispose: async () => { reply.disposed++; }
    };
  } } };
  return { session, reply, conditions };
}

test('a partial download cannot replace verified bytes or seed a subsequent 304', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-file-'));
  const database = new ArchiveDatabase(path.join(root, 'archive.sqlite'));
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { session, reply, conditions } = fileSession();
  const downloadRoot = path.join(root, 'downloads');
  bindArchive(database.db, 'student', downloadRoot);
  const download = () => downloadContentFile({ session, database, downloadRoot,
    course: { id: 'course' }, item: { id: 'file', title: 'notes.txt' } });
  reply.body = '0123456789';
  reply.headers = { etag: 'complete', 'content-length': '10' };
  const saved = await download();
  const previous = database.getFile('course', 'file');
  reply.status = 206;
  reply.body = 'abc';
  reply.headers = { etag: 'partial', 'content-range': 'bytes 0-2/10', 'content-length': '3' };
  await assert.rejects(download(), /206/);
  assert.deepEqual(database.getFile('course', 'file'), previous);
  assert.equal(database.db.prepare('SELECT count(*) n FROM file_versions').get()?.n, 1);
  reply.status = 304;
  reply.headers = { etag: 'complete', 'content-length': '10' };
  const reused = await download();
  assert.equal(reused.notModified, true);
  assert.equal(reused.path, saved.path);
  assert.equal(fs.readFileSync(reused.path, 'utf8'), '0123456789');
  assert.deepEqual(conditions, [undefined, 'complete', 'complete']);
  assert.deepEqual([reply.reads, reply.disposed, session.stats.fileBytes], [1, 3, 10]);
});

test('reject partial status without range headers and contradictory full file responses', async () => {
  const { session, reply } = fileSession();
  for (const status of [206, 204]) {
    reply.status = status;
    await assert.rejects(session.getBinary('/file'), new RegExp(String(status)));
  }
  reply.status = 200;
  reply.headers = { 'content-range': 'bytes 0-2/10' };
  await assert.rejects(session.getBinary('/file'), /range/i);
  for (const length of ['10', '2', '3.0']) {
    reply.headers = { 'content-length': length, 'content-encoding': 'identity' };
    await assert.rejects(session.getBinary('/file'), /length/i);
  }
  assert.equal(reply.disposed, 6);
  assert.equal(session.stats.fileBytes, 0);
});

test('full downloads allow unknown lengths, decoded bodies and empty files', async () => {
  const { session, reply } = fileSession();
  assert.equal((await session.getBinary('/file')).body?.toString(), 'abc');
  reply.headers = { 'content-length': '23', 'content-encoding': 'gzip' };
  assert.equal((await session.getBinary('/file')).body?.toString(), 'abc');
  reply.headers = { 'content-length': '0' };
  reply.body = '';
  assert.equal((await session.getBinary('/file')).body?.length, 0);
  assert.equal(session.stats.fileBytes, 6);
});

test('a first 206 cannot establish a file, version or validator in an empty archive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-first-partial-'));
  const database = new ArchiveDatabase(path.join(root, 'archive.sqlite'));
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { session, reply, conditions } = fileSession();
  const downloadRoot = path.join(root, 'downloads');
  bindArchive(database.db, 'student', downloadRoot);
  const download = () => downloadContentFile({ session, database, downloadRoot,
    course: { id: 'course' }, item: { id: 'file', title: 'notes.txt' } });
  reply.status = 206;
  reply.headers = { etag: 'partial' };
  await assert.rejects(download(), /206/);
  assert.equal(database.getFile('course', 'file'), null);
  assert.equal(database.db.prepare('SELECT count(*) n FROM file_versions').get()?.n, 0);
  assert.equal(fs.existsSync(path.join(downloadRoot, 'No term')), false);
  reply.status = 200;
  reply.headers = { etag: 'complete' };
  await download();
  assert.deepEqual(conditions, [undefined, undefined]);
  assert.equal(database.getFile('course', 'file')?.etag, 'complete');
});

test('partial JSON cannot supply a complete collection and responses are disposed', async () => {
  const { session, reply } = fileSession();
  reply.status = 206;
  await assert.rejects(session.getJson('/grades'), /Partial/);
  reply.status = 200;
  reply.headers = { 'Content-Range': 'items 0-0/2' };
  await assert.rejects(session.getJson('/grades'), /Partial/);
  reply.status = 401;
  assert.equal(await session.getJson('/grades', { allowAuthError: true }), null);
  assert.equal(reply.disposed, 3);
  assert.equal(reply.reads, 0);
});

import { bindArchive } from '../src/ownership.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { ContentItem, DownloadDatabase } from '../src/downloads.ts';
import { embeddedFiles, downloadContentFile } from '../src/downloads.ts';
import { BlackboardSession } from '../src/browser.ts';
import { ArchiveDatabase } from '../src/database.ts';
import { courseFromMembership, getAllPages, selectCourses } from '../src/api.ts';
import { syncArchive } from '../src/sync.ts';

const baseUrl = 'https://abdn.blackboard.com';
const anchor = (href: string, metadata = '{&quot;linkName&quot;:&quot;Exercise.ipynb&quot;}') => `<a href="${href}" data-bbfile="${metadata}">file</a>`;

test('embedded attachments decode attributes, deduplicate and exclude external/malformed links', () => {
  const html = anchor('/bbcswebdav/xid-1') + anchor(`${baseUrl}/bbcswebdav/xid-1`) + anchor('https://example.com/bbcswebdav/xid-2') + anchor('/bbcswebdav/xid-3', 'invalid');
  const items = embeddedFiles({ id: 'document', body: { rawText: html, displayText: html } }, baseUrl);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Exercise.ipynb');
  assert.equal(items[0].id, embeddedFiles({ id: 'document', body: { rawText: anchor('/bbcswebdav/xid-1') } }, baseUrl)[0].id);
});

test('nullable membership metadata does not block selection of another course', () => {
  const one = { id: 'one', courseId: 'CS1000' };
  const other = { id: 'other', termId: null, courseId: null, externalId: null, name: null,
    isAvailable: null, availability: null, effectiveAvailability: { available: null, extra: true }, extra: null };
  const courses = [{ course: one }, { courseMembership: { course: other } }]
    .map(courseFromMembership).filter(course => course !== null);
  assert.deepEqual(selectCourses(courses, 'one'), [one]);
  assert.deepEqual(selectCourses(courses, 'other'), [{ id: 'other', effectiveAvailability: { extra: true }, extra: null }]);
  assert.equal(other.termId, null);
  for (const membership of [
    { course: one, courseId: 'other' }, { courseMembership: { course: one, courseId: 'other' } },
    { course: { id: 'invalid', termId: {} } }, { course: { id: 'valid', courseId: 'a\0b' } },
    { course: { id: 'valid', externalId: '\udfff' } }, { course: { id: 'a', course: { id: 'b' } } },
    { course: { id: 'a' }, courseMembership: { course: { id: 'b' } } }
  ]) assert.throws(() => courseFromMembership(membership), /Unexpected Blackboard course/);
});

async function contentFixture(t: TestContext, items: ContentItem[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myab-metadata-'));
  const database = new ArchiveDatabase(path.join(dir, 'test.sqlite'));
  t.after(async () => {
    database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const attempts: string[] = [];
  const session = {
    getJson: async (route: string) => {
      const pathname = new URL(route, baseUrl).pathname;
      if (pathname.endsWith('/users/me')) return { id: 'user' };
      if (pathname.endsWith('/memberships')) return { results: [{ course: { id: 'course' } }] };
      if (pathname.endsWith('/courses/course')) return { id: 'course' };
      if (pathname.endsWith('/contents/ROOT/children')) return { results: items };
      return items.find(item => pathname.endsWith('/contents/' + item.id)) ?? { results: [] };
    },
    getBinary: async (route: string) => { attempts.push(route); throw new Error('Synthetic download failure'); }
  };
  return { attempts, options: { session, database, config: { baseUrl, downloadDir: path.join(dir, 'downloads') }, courseQuery: ['course'], deep: true } };
}

test('unexpanded memberships cannot break a scoped sync or supply a course ID', async t => {
  const { options } = await contentFixture(t, []);
  const read = options.session.getJson;
  const session = { getJson: async (route: string) => route.includes('/memberships?')
    ? { results: [{ id: 'membership', course: null }, { id: 'nested', courseMembership: null },
      { id: 'bare', userId: 'user', courseId: 'different' }, { id: 'flat' }, { course: { id: 'course' } }] }
    : read(route) };
  assert.deepEqual((await syncArchive({ ...options, session })).courseIds, ['course']);
  for (const id of ['membership', 'nested', 'bare', 'flat']) {
    await assert.rejects(syncArchive({ ...options, session, courseQuery: [id] }), /No course matched/);
  }
  assert.deepEqual((await syncArchive({ ...options, session, courseQuery: null })).courseIds, ['course']);
});

test('invalid course IDs cannot reach detail, replace an archived course or enter a resume selection', async t => {
  const { options } = await contentFixture(t, []);
  const { database } = options;
  database.upsertCourse({ id: '\uFFFD', courseId: 'ORIGINAL' });
  const run = database.startRun();
  for (const id of ['\ud800', '\udfff', 'a\0b', ' ', '.', '..']) {
    const session = { getJson: async (route: string) => route.includes('/memberships?')
      ? { results: [{ courseMembership: { course: { id, courseId: 'WRONG' } } }] } : options.session.getJson(route) };
    await assert.rejects(syncArchive({ ...options, session, courseQuery: null }), /Unexpected Blackboard course/);
    assert.throws(() => selectCourses([{ id }]), /Invalid course ID/);
    assert.throws(() => database.setScope(run, [{ id }]), /Invalid course ID/);
    assert.throws(() => database.upsertCourse({ id, courseId: 'WRONG' }), /Invalid course ID/);
    database.db.prepare('UPDATE sync_runs SET scope_json=? WHERE id=?').run(JSON.stringify([id]), run);
    assert.throws(() => database.resumeSelection(run), /Invalid saved course selection/);
  }
  assert.equal(database.db.prepare('SELECT course_code FROM courses WHERE id=?').get('\uFFFD')?.course_code, 'ORIGINAL');
  assert.equal(database.db.prepare('SELECT COUNT(*) AS n FROM courses').get()?.n, 1);
  for (const id of ['\uFFFD', '𐀀', 'é', 'e\u0301']) assert.equal(courseFromMembership({ course: { id } })?.id, id);
});

test('saved selections never fall back to partial course matches or the whole account', async t => {
  const { options } = await contentFixture(t, []);
  for (const selectedIds of [['cour'], [], ['course', 'absent']]) {
    await assert.rejects(syncArchive({ ...options, selectedIds }), /saved course selection/i);
  }
  assert.equal(options.database.db.prepare('SELECT COUNT(*) AS n FROM courses').get()?.n, 0);
  assert.deepEqual((await syncArchive({ ...options, selectedIds: ['course'] })).courseIds, ['course']);
});

test('declared profile codes must be unique and cannot substitute for undeclared IDs', () => {
  const courses = [{ id: 'one', courseId: 'CS1000_27' }, { id: 'two', courseId: 'cs1000_27' }];
  const profile = ['CS1000_27'];
  assert.throws(() => selectCourses(courses, { profile, codes: profile }), /unique full code/);
  assert.throws(() => selectCourses([courses[0]], { profile, codes: [] }), /profileCodes/);
  assert.throws(() => selectCourses([{ id: 'ONE' }], { profile: ['one'], codes: [] }), /exact ID/);
  assert.throws(() => selectCourses([courses[0], courses[0]], { profile: ['one'], codes: [] }), /exact ID/);
  const collision = [courses[0], { id: 'other', externalId: 'ONE' }];
  assert.throws(() => selectCourses(collision, { profile: ['one'] }), /profileCodes/);
  assert.deepEqual(selectCourses(collision, { profile: ['one'], codes: [] }), [courses[0]]);
});

test('legacy IDs use displayed codes for ambiguity checks and explicit CLI selectors retain aliases', () => {
  const original = { id: 'legacy-id', courseId: 'CS1000_27' };
  const other = { id: 'other', courseId: 'CS2000_27', externalId: 'LEGACY-ID' };
  const profile = ['legacy-id'];
  assert.deepEqual(selectCourses([original, other], { profile }), [original]);
  assert.throws(() => selectCourses([other], { profile }), /saved course selection/);
  assert.deepEqual(selectCourses([other], 'legacy-id'), [other]);
  assert.deepEqual(selectCourses([original, other], 'cs1000_27'), [original]);
  assert.deepEqual(selectCourses([original, other], { profile: ['legacy-id', 'cs2000_27'], codes: ['cs2000_27'] }), [original, other]);
});

test('direct resume cannot expand the remaining IDs or restart a finished run', async t => {
  const { options: { session, config, database } } = await contentFixture(t, []);
  bindArchive(database.db, 'user', config.downloadDir);
  const resumeFrom = database.startRun();
  database.setScope(resumeFrom, [{ id: 'done' }, { id: 'course' }]);
  database.courseResult(resumeFrom, 'done', 'completed');
  database.finishRun(resumeFrom, 'partial', 1);
  const read = session.getJson;
  session.getJson = async route => route.includes('/memberships?')
    ? { results: ['done', 'course', 'extra'].map(id => ({ course: { id } })) } : read(route);
  const args = { database, config, session, resumeFrom };
  for (const selectedIds of [['done'], ['course', 'extra'], []]) {
    await assert.rejects(syncArchive({ ...args, selectedIds }), /saved course selection/i);
  }
  const resumed = await syncArchive(args);
  assert.deepEqual(resumed.courseIds, ['course']);
  await assert.rejects(syncArchive({ ...args, resumeFrom: resumed.runId }), /saved course selection/i);
  assert.equal(database.db.prepare('SELECT COUNT(*) AS n FROM sync_runs').get()?.n, 2);
});

test('malformed attachment metadata keeps the previous candidate current until a complete refresh', async t => {
  const document = { id: 'doc', body: { rawText: anchor('/bbcswebdav/one') } };
  const id = embeddedFiles(document, baseUrl)[0].id;
  const { options } = await contentFixture(t, [document]);
  const { database } = options;
  assert.equal((await syncArchive(options)).status, 'completed');
  for (const metadata of ['{&quot;linkName&quot;:{}}', '{&quot;fileName&quot;:42}', 'null', 'invalid']) {
    document.body.rawText = anchor('/bbcswebdav/one', metadata) + anchor('/bbcswebdav/two');
    const result = await syncArchive(options);
    assert.equal(result.status, 'partial');
    assert.equal(database.sections('course').find(section => section.section === 'content')?.status, 'partial');
    assert.equal(database.fileState('course', id).presence, 'current');
    assert.equal(database.db.prepare('SELECT COUNT(*) AS n FROM file_candidates').get()?.n, 2);
  }
  document.body.rawText = anchor('https://example.invalid/bbcswebdav/one', 'invalid');
  assert.equal((await syncArchive(options)).status, 'completed');
  assert.equal(database.fileState('course', id).presence, 'historical');
});

test('file state reuses its query but reads fresh candidate and parent data per course', async t => {
  const { options: { database } } = await contentFixture(t, []);
  const write = database.db.prepare("INSERT INTO record_state(dataset,course_id,record_id,fingerprint,presence) VALUES (?,?,?,'x',?)");
  const prepare = t.mock.method(database.db, 'prepare');
  const id = 'doc:attachment:one';
  assert.equal(database.fileState('course', id).presence, 'unknown');
  write.run('content', 'course', 'doc', 'current');
  assert.equal(database.fileState('course', id).presence, 'current');
  write.run('file_candidates', 'course', id, 'historical');
  assert.equal(database.fileState('course', id).presence, 'historical');
  assert.equal(database.fileState('other', id).presence, 'unknown');
  assert.equal(prepare.mock.callCount(), 1);
  const lookup = prepare.mock.calls[0].result;
  assert.ok(lookup && 'stat' in lookup);
  const statement = lookup as { stat(counter: 'sort' | 'fullscanStep'): number };
  assert.equal(statement.stat('sort'), 0);
  assert.equal(statement.stat('fullscanStep'), 0);
});

test('file state uses the whole candidate row before the first attachment parent and observes commits', async t => {
  const { options: { database } } = await contentFixture(t, []);
  const reader = new ArchiveDatabase(database.path, { readOnly: true });
  const id = 'doc:attachment:one:attachment:two';
  const write = database.db.prepare("INSERT INTO record_state(dataset,course_id,record_id,fingerprint,presence,last_seen_at) VALUES(?,'course',?,'x',?,?)");
  const read = () => ({ ...reader.fileState('course', id) });
  try {
    write.run('content', 'doc', 'current', 'parent');
    write.run('content', 'doc:attachment:one', 'historical', 'other');
    assert.deepEqual(read(), { presence: 'current', last_seen_at: 'parent' });
    write.run('file_candidates', id, 'historical', null);
    assert.deepEqual(read(), { presence: 'historical', last_seen_at: null });
    database.db.exec("UPDATE record_state SET last_seen_at=X'FF' WHERE dataset='file_candidates'");
    assert.throws(read, /invalid archive row/);
    database.db.exec("DELETE FROM record_state WHERE dataset='file_candidates'");
    assert.deepEqual(read(), { presence: 'current', last_seen_at: 'parent' });
  } finally { reader.close(); }
});

test('malformed file metadata cannot exceed the attempt limit or consume excluded video slots', async t => {
  const file = (id: string, mimeType: unknown, fileName: string) => ({
    id, contentHandler: 'resource/x-bb-file', contentDetail: { 'resource/x-bb-file': { file: { mimeType, fileName } } }
  });
  const { options, attempts } = await contentFixture(t, [
    file('a', 'video/mp4', 'clip'), file('b', {}, 'clip.mp4'), file('c', 'application/pdf', 'notes.pdf'),
    file('d', {}, 'slides.pdf'), file('e', 123, 'more.pdf')
  ]);
  for (const expected of ['c', 'd', 'e']) {
    const result = await syncArchive({ ...options, downloadFiles: true, limitFiles: 1 });
    assert.equal(result.status, 'partial');
    assert.equal(result.errors, 1);
    assert.equal(result.deferredFiles, 2);
    const checks = options.database.db.prepare('SELECT content_id, status FROM file_checks WHERE run_id=?').all(result.runId);
    assert.deepEqual(checks.map(row => [row.content_id, row.status]), [[expected, 'failed']]);
  }
  assert.equal(attempts.length, 1);
  assert.match(attempts[0], /\/file\/c\?/);
});

test('pagination rejects malformed items and counts before inferring completeness', async () => {
  for (const payload of [{ results: [null] }, { results: [], paging: { count: 'two' } }, { results: [], paging: 1 }]) {
    await assert.rejects(getAllPages({ getJson: async () => payload }, '/items'), /pagination/);
  }
});

test('authenticated requests reject external origins before issuing requests', async () => {
  const session = new BlackboardSession({ baseUrl });
  await assert.rejects(session.getJson('https://example.com/private'), /outside/);
  await assert.rejects(session.getBinary('//example.com/private'), /outside/);
  session.captureXsrf({ url: () => 'https://example.com', headers: () => ({ 'x-blackboard-xsrf': 'external' }) });
  assert.equal(session.xsrfToken, null);
});

test('403 remains an access error, requests do not follow redirects or retry implicitly', async () => {
  const session = new BlackboardSession({ baseUrl });
  session.xsrfToken = 'synthetic-test-token';
  let calls = 0, disposed = false;
  session.context = { request: { get: async (_, options) => {
    calls++;
    assert.equal(options.maxRedirects, 0);
    return { status: () => 403, headers: () => ({}), ok: () => false, dispose: async () => { disposed = true; } };
  } } };
  await assert.rejects(session.getJson('/course'), /request failed \(403\)/);
  assert.equal(calls, 1);
  assert.equal(disposed, true);
});

test('downloads preserve previous versions and reject HTML without losing a good record', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myab-download-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const records: Parameters<DownloadDatabase['upsertFile']>[0][] = [];
  const database: DownloadDatabase = { findLocalFileByHash: () => null, upsertFile: item => records.push(item) };
  let body = 'version 1', contentType = 'application/pdf';
  const session = { getBinary: async () => ({ body: Buffer.from(body), contentType }) };
  const args = { session, database, downloadRoot: dir, course: { id: 'course' }, item: { id: 'file', title: 'slides.pdf' } };
  const paths: string[] = [];
  for (const value of ['version 1', 'version 2', 'version 3']) {
    body = value;
    paths.push((await downloadContentFile(args)).path);
  }
  assert.equal(new Set(paths).size, 3);
  assert.equal(await fs.readFile(paths[1], 'utf8'), 'version 2');
  contentType = 'text/html';
  await assert.rejects(downloadContentFile(args), /HTML viewer/);
  assert.equal(records.length, 3);
});

test('failed embedded downloads consume the budget and produce a partial run', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myab-sync-'));
  const database = new ArchiveDatabase(path.join(dir, 'test.sqlite'));
  t.after(async () => {
    database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  let attempts = 0;
  const document = { id: 'doc', body: { rawText: anchor('/bbcswebdav/one') + anchor('/bbcswebdav/two') } };
  const session = {
    getBinary: async () => { attempts++; throw new Error('Synthetic download failure'); },
    getJson: async (route: string) => {
      const pathname = new URL(route, baseUrl).pathname;
      if (pathname === '/learn/api/v1/users/me') return { id: 'user' };
      if (pathname.endsWith('/memberships')) return { results: [{ course: { id: 'course' } }] };
      if (pathname === '/learn/api/v1/courses/course') return { id: 'course' };
      if (pathname.endsWith('/contents/ROOT/children')) return { results: [document] };
      if (pathname.endsWith('/contents/doc')) return document;
      return { results: [] };
    }
  };
  const messages: string[] = [];
  const result = await syncArchive({ session, database, config: { baseUrl, downloadDir: path.join(dir, 'downloads') }, downloadFiles: true, limitFiles: 1, onProgress: message => messages.push(message) });
  assert.match(messages[0], /Course 1\/1/);
  assert.ok(messages.some(message => message.startsWith('File 1')));
  assert.match(messages.at(-1) ?? '', /partial.*1 deferred/);
  assert.equal(attempts, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.errors, 1);
  assert.equal(database.status().lastRun?.status, 'partial');
});

test('a mismatched detail retains the previous file and keeps the scoped refresh partial', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myab-scoped-'));
  const database = new ArchiveDatabase(path.join(dir, 'test.sqlite'));
  t.after(async () => {
    database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const course = { id: 'selected' };
  const file = { id: 'file', title: 'Slides https://example.invalid/?token=synthetic', contentHandler: 'resource/x-bb-file' };
  const messages: string[] = [];
  const routes: string[] = [];
  let mismatched = false;
  const session = {
    getJson: async (route: string) => {
      const pathname = new URL(route, baseUrl).pathname;
      routes.push(pathname);
      if (pathname.endsWith('/users/me')) return { id: 'user' };
      if (pathname.endsWith('/memberships')) return { results: [{ courseMembership: { course } }, { course: { id: 'other' } }] };
      if (pathname.endsWith('/courses/selected')) return course;
      if (pathname.endsWith('/contents/ROOT/children')) return { results: [{ id: 'file' }] };
      if (pathname.endsWith('/contents/file')) return mismatched ? { id: 'wrong' } : file;
      return { results: [] };
    },
    getBinary: async () => ({ body: Buffer.from('slides'), contentType: 'application/pdf' })
  };
  const options = { session, database, config: { baseUrl, downloadDir: path.join(dir, 'downloads') }, selectedIds: [course.id], deep: true,
    downloadFiles: true, onProgress: (message: string) => messages.push(message) };
  assert.equal((await syncArchive(options)).status, 'completed');
  mismatched = true;
  const result = await syncArchive(options);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.courseIds, [course.id]);
  assert.equal(routes.some(route => route.includes('/courses/other')), false);
  assert.deepEqual(database.getContent(course.id, 'file'), file);
  assert.equal(database.getContent(course.id, 'wrong'), null);
  assert.equal(database.sections(course.id).find(section => section.section === 'content')?.status, 'partial');
  assert.equal(database.sections(course.id).find(section => section.section === 'discussions')?.status, 'partial');
  assert.ok(messages.some(message => message.includes('[URL redacted]')));
  assert.ok(messages.every(message => !message.includes('synthetic')));
  assert.equal('reused' in result, false);
});

test('CLI rejects invalid argument values without a stack trace', () => {
  for (const args of [['sync', '--limit-files', '2junk'], ['sync', '--course', '--headed']]) {
    const result = spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Error:/m);
    assert.doesNotMatch(result.stderr, /at parseArgs/);
  }
});

test('redirects follow Blackboard hops but reject external destinations before sending headers', async () => {
  const session = new BlackboardSession({ baseUrl });
  session.xsrfToken = 'synthetic-test-token';
  const calls: string[] = [];
  session.context = { request: { get: async url => {
    calls.push(url);
    return { status: () => 302, headers: () => ({ location: calls.length === 1 ? '/second' : 'https://external.example/file' }), dispose: async () => {} };
  } } };
  await assert.rejects(session.getBinary('/first'), /outside/);
  assert.deepEqual(calls, [`${baseUrl}/first`, `${baseUrl}/second`]);
});

test('Blackboard file-host redirects use an isolated client with no authentication headers', async () => {
  const session = new BlackboardSession({ baseUrl });
  session.xsrfToken = 'synthetic-test-token';
  session.context = { request: { get: async () => ({ status: () => 302, headers: () => ({ location: 'https://alt-test.blackboard.com/file' }), dispose: async () => {} }) } };
  session.fileRequest = { get: async (url, options) => {
    assert.equal(url, 'https://alt-test.blackboard.com/file');
    assert.deepEqual(options.headers, { Accept: '*/*' });
    assert.equal(options.maxRedirects, 0);
    return { status: () => 200, ok: () => true, body: async () => Buffer.from('file'), headers: () => ({}), url: () => url, dispose: async () => {} };
  } };
  const response = await session.getBinary('/attachment');
  assert.ok(!response.notModified);
  assert.equal(response.body.toString(), 'file');
});

test('transport errors do not expose signed URLs or request headers', async () => {
  const session = new BlackboardSession({ baseUrl });
  session.xsrfToken = 'synthetic-test-token';
  session.context = { request: { get: async () => { throw new Error('secret-query-and-header'); } } };
  await assert.rejects(session.getBinary('/file?signature=secret'), error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /secret|signature/);
    return /transport failed/.test(error.message);
  });
});

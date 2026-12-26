import { bindArchive } from '../src/ownership.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ArchiveDatabase } from '../src/database.ts';
import { syncArchive } from '../src/sync.ts';
import { getAllPages, normaliseAvailability, selectCourses } from '../src/api.ts';
import { BlackboardSession, AuthenticationRequiredError } from '../src/browser.ts';
import { downloadContentFile, safeFilename } from '../src/downloads.ts';
import { mergeVault } from '../src/merge.ts';
import { exportArchive } from '../src/export.ts';
import { readCourseItems } from '../src/offline-reading.ts';
import { atomicWrite, hash, acquireLock, isRecord } from '../src/io.ts';
import { verifyFiles, relocationPlan, applyRelocation } from '../src/health.ts';
import { parseArgs, resumedOptions } from '../src/cli-options.ts';
import type { BinaryReader, Config, Course, FileValidators, JsonReader } from '../src/types.ts';

const baseUrl = 'https://abdn.blackboard.com';
const course = { id: 'course', courseId: 'CS1000_27', name: 'Test course', termId: 'term', isAvailable: true } satisfies Course;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-fixed-'));
  const stateDir = path.join(root, 'state');
  const config = {
    baseUrl, stateDir, configPath: path.join(stateDir, 'config.json'),
    profileDir: path.join(root, 'profile'), chromePath: process.execPath,
    databasePath: path.join(root, 'archive.sqlite'), downloadDir: path.join(root, 'downloads'),
    vaultRoot: path.join(root, 'vault'), academicStartYear: 2023
  } satisfies Config;
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, config, database };
}

function sessionFor(handler: (pathname: string) => unknown, getBinary: BinaryReader['getBinary'] = async () => {
  throw new Error('Unexpected binary request');
}): JsonReader & BinaryReader {
  return { getBinary, async getJson(route) {
    const p = new URL(route, baseUrl).pathname;
    const custom = await handler(p); if (custom !== undefined) return custom;
    if (p === '/learn/api/v1/users/me') return { id: 'user' };
    if (p.endsWith('/memberships')) return { results: [{ course }] };
    if (p.endsWith('/terms')) return { results: [{ id: 'term', name: 'Term 1, 2026-27' }] };
    if (p === '/learn/api/v1/courses/course') return course;
    return { results: [] };
  } };
}

test('failed detail refresh preserves full body and reports partial, then retries despite unchanged summary', async t => {
  const { database, config } = fixture(t);
  bindArchive(database.db, 'user', config.downloadDir);
  const old = { id: 'doc', title: 'Document', body: { rawText: 'valuable archived body' } };
  database.upsertContent(course.id, 'ROOT', old);
  let fails = true, detailCalls = 0;
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: [{ id: 'doc', title: 'New title' }] };
    if (p.endsWith('/contents/doc')) { detailCalls++; if (fails) throw new Error('503'); return { ...old, title: 'New title' }; }
  });
  const result = await syncArchive({ session, database, config });
  assert.equal(result.status, 'partial'); assert.deepEqual(database.getContent(course.id, 'doc')?.body, old.body);
  assert.equal(database.getSummary(course.id, 'doc')?.detail_status, 'stale');
  fails = false; await syncArchive({ session, database, config }); assert.equal(detailCalls, 2);
  await syncArchive({ session, database, config }); assert.equal(detailCalls, 2);
});

test('service failures preserve listed and linked content, attachments and retry eligibility', async t => {
  const { database, config } = fixture(t);
  const body = { rawText: 'An error message', error: 'ordinary user content' };
  const doc = { id: 'doc', body, contentDetailUrl: '/linked', contentDetail: { 'resource/x-bb-courselink': {} } };
  const file = { id: 'file', contentHandler: 'resource/x-bb-file' };
  const rows = [doc, file];
  let fail = false, calls = 0;
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: rows.map(({ id }) => ({ id })) };
    if (p === '/linked') return fail ? { id: 'linked', error: 'unavailable' } : { id: 'linked', body };
    const row = rows.find(r => p.endsWith('/contents/' + r.id));
    if (row) { calls++; return fail ? { id: row.id, error: 'unavailable' } : row; }
  });
  const run = (deep = false) => syncArchive({ session, database, config, deep });
  assert.equal((await run()).status, 'completed');
  fail = true;
  assert.equal((await run(true)).status, 'partial');
  assert.equal(database.getSummary(course.id, 'doc')?.detail_status, 'stale');
  for (const id of ['doc', 'linked']) assert.deepEqual(database.getContent(course.id, id)?.body, body);
  assert.equal(database.fileState(course.id, file.id).presence, 'current');
  fail = false;
  assert.equal((await run()).status, 'completed');
  assert.equal(calls, 6);
  database.upsertContent(course.id, 'ROOT', { id: 'doc', error: 'old failed reply' });
  assert.equal((await run()).status, 'completed');
  assert.deepEqual(database.getContent(course.id, 'doc')?.body, body);
  assert.equal(calls, 7);
});

test('service errors on account or membership evidence cannot start collection', async t => {
  const { database, config } = fixture(t);
  for (const [route, data] of [
    ['/users/me', { id: 'user', error: 'failed' }],
    ['/memberships', { results: [{ course: { ...course, error: 'failed' } }] }],
    ['/memberships', { results: [{ courseMembership: { course, error: 'failed' } }] }],
    ['/terms', { results: [{ id: 'term', error: 'failed' }] }]
  ] as const) {
    const session = sessionFor(p => p.endsWith(route) ? data : undefined);
    await assert.rejects(syncArchive({ session, database, config }), /Blackboard reported/);
  }
  assert.equal(database.db.prepare('SELECT count(*) n FROM sync_runs').get()?.n, 0);
  assert.equal(fs.existsSync(config.downloadDir), false);
});

test('service errors cannot establish a replacement course, schedule or collection', async t => {
  const { database, config } = fixture(t);
  let mode = 'seed';
  const session = sessionFor(p => {
    if (p.endsWith('/courses/course')) return mode === 'course' ? { ...course, error: true } : { ...course, name: 'Verified' };
    if (p.endsWith('/announcements') || p.endsWith('/schedule')) return { results: mode === 'rows'
      ? [{ id: 'one', title: 'Changed' }, { id: 'two', error: 'failed' }]
      : [{ id: 'one', title: 'Original' }, { id: 'two', title: 'Second', error: null }] };
  });
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const snapshot = () => ['announcements', 'schedules'].map(table => database.db.prepare('SELECT json FROM ' + table).all());
  const original = snapshot();
  for (mode of ['rows', 'course']) {
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(snapshot(), original);
    assert.equal(database.db.prepare('SELECT name FROM courses').get()?.name, 'Verified');
  }
});

test('failed folder does not prevent sibling traversal or mark prior rows removed', async t => {
  const { database, config } = fixture(t);
  bindArchive(database.db, 'user', config.downloadDir);
  database.upsertContent(course.id, 'bad', { id: 'old', title: 'Preserve visibility' });
  const folders = ['bad', 'good'].map(id => ({ id, hasChildren: true }));
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: folders };
    if (p.endsWith('/contents/bad') || p.endsWith('/contents/good')) return folders.find(x => p.endsWith('/' + x.id));
    if (p.endsWith('/bad/children')) throw new Error('403');
    if (p.endsWith('/good/children')) return { results: [{ id: 'child' }] };
    if (p.endsWith('/contents/child')) return { id: 'child' };
  });
  const result = await syncArchive({ session, database, config });
  assert.equal(result.status, 'partial'); assert.ok(database.getContent(course.id, 'child'));
  assert.equal(database.changes().some(c => c.kind === 'no-longer-visible'), false);
});

test('direct forums and nested replies are archived without cycles', async t => {
  const { database, config } = fixture(t);
  const item = { id: 'forum-item', contentDetail: { 'resource/x-bb-forumlink': { id: 'forum' } } };
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: [item] };
    if (p.endsWith('/contents/forum-item')) return item;
    if (p.endsWith('/forums/forum/messages')) return { results: [{ id: 'thread' }] };
    if (p.endsWith('/thread/replies')) return { results: [{ id: 'reply', parentId: 'thread' }] };
    if (p.endsWith('/reply/replies')) return { results: [{ id: 'nested', parentId: 'reply' }] };
    if (p.endsWith('/nested/replies')) return { results: [{ id: 'reply' }] };
  });
  const result = await syncArchive({ session, database, config });
  assert.equal(result.status, 'completed'); assert.equal(database.status().counts.discussion_posts, 3);
});

test('mid-sync authentication expiry stops immediately and keeps an explicit run status', async t => {
  const { database, config } = fixture(t); let expired = false, failures = 0;
  const session = sessionFor(p => { if (p.endsWith('/ROOT/children')) expired = true; if (expired) { failures++; throw new AuthenticationRequiredError(); } });
  await assert.rejects(syncArchive({ session, database, config }), AuthenticationRequiredError);
  assert.equal(failures, 1); assert.equal(database.status().lastRun?.status, 'authentication-required');
});

test('cancelled sync records cancellation and stops further reads', async t => {
  const { database, config } = fixture(t); const controller = new AbortController();
  const session = sessionFor(p => { if (p.endsWith('/courses/course')) controller.abort(new Error('cancelled')); });
  await assert.rejects(syncArchive({ session, database, config, signal: controller.signal }), /cancelled/);
  assert.equal(database.status().lastRun?.status, 'cancelled');
});

test('complete disappearance is historical, reappearance restores, unchanged runs add no changes', async t => {
  const { database, config } = fixture(t); let present = true;
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: present ? [{ id: 'doc', title: 'Document' }] : [] };
    if (p.endsWith('/contents/doc')) return { id: 'doc', title: 'Document' };
  });
  await syncArchive({ session, database, config }); const count = database.changes().length;
  await syncArchive({ session, database, config }); assert.equal(database.changes().length, count);
  present = false; await syncArchive({ session, database, config });
  assert.equal(database.changes().at(-1)?.kind, 'no-longer-visible'); assert.ok(database.getContent(course.id, 'doc'));
  exportArchive(database, config);
  const file = path.join(config.downloadDir, 'Term 1, 2026-27', course.courseId, '_course-data/content.json');
  const json: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(json));
  const first: unknown = json[0];
  assert.ok(isRecord(first) && isRecord(first._archive));
  assert.equal(first._archive.presence, 'historical');
  present = true; await syncArchive({ session, database, config }); assert.equal(database.changes().at(-1)?.kind, 'restored');
});

test('pagination rejects unexpected response shapes, repeated pages and silent truncation', async () => {
  await assert.rejects(getAllPages({ getJson: async () => ({ items: [] }) }, '/items'), /Unexpected/);
  await assert.rejects(getAllPages({ getJson: async () => ({ results: [{ id: 1 }, { id: 2 }] }) }, '/items', { limit: 2 }), /no progress/);
  for (const failure of [{ errors: ['unavailable'] }, { success: false }, { paging: { error: 'failed' } }]) {
    await assert.rejects(getAllPages({ getJson: async () => ({ ...failure, results: [] }) }, '/items'), /Blackboard reported/);
  }
  assert.deepEqual(await getAllPages({ getJson: async () => ({ errors: [], success: true, results: [] }) }, '/items'), []);
  let id = 0; await assert.rejects(getAllPages({ getJson: async () => ({ results: [{ id: ++id }, { id: ++id }] }) }, '/items', { limit: 2, maxItems: 3 }), /incomplete/);
});

test('availability preserves true, false and unknown; exact course selectors take precedence', () => {
  assert.equal(normaliseAvailability({ isAvailable: true }), 1); assert.equal(normaliseAvailability({ isAvailable: false }), 0); assert.equal(normaliseAvailability({}), null);
  assert.deepEqual(selectCourses([{ id: 'one', courseId: 'CS1000' }, { id: 'two', courseId: 'CS1000_27' }], 'CS1000').map(c => c.id), ['one']);
  assert.throws(() => parseArgs(['download']), /Choose/);
  assert.throws(() => parseArgs(['merge-vault', '--course', 'CS1000', '--headed']), /Unsupported/);
});

test('conditional file requests establish a trusted baseline and repair missing cached files', async t => {
  const { database, config } = fixture(t); const conditions: FileValidators[] = []; let version = 'one';
  const session: BinaryReader = { getBinary: async (_route, options = {}) => {
    conditions.push(options);
    if (options.etag === version) return { notModified: true, etag: version };
    return { body: Buffer.from(version), etag: version, contentType: 'application/pdf' };
  } };
  bindArchive(database.db, 'user', config.downloadDir);
  const args = { session, database, downloadRoot: config.downloadDir, course, item: { id: 'file', title: 'slides.pdf' } };
  const first = await downloadContentFile(args); assert.equal(conditions[0].etag, undefined);
  assert.equal((await downloadContentFile(args)).notModified, true);
  version = 'two'; const second = await downloadContentFile(args); assert.notEqual(second.path, first.path);
  assert.equal((await downloadContentFile(args)).notModified, true);
  fs.unlinkSync(second.path);
  assert.equal((await downloadContentFile(args)).downloaded, true);
  assert.deepEqual(conditions.map(request => request.etag), [undefined, 'one', 'one', 'two', undefined]);
  assert.equal(database.db.prepare('SELECT count(*) n FROM file_versions').get()?.n, 2);
});

test('unchanged hash-suffixed versions do not rewrite files even without HTTP validators', async t => {
  const { database, config } = fixture(t); let body = 'one';
  bindArchive(database.db, 'user', config.downloadDir);
  const args = { session: { getBinary: async () => ({ body: Buffer.from(body), contentType: 'application/pdf' }) }, database, downloadRoot: config.downloadDir, course, item: { id: 'file', title: 'slides.pdf' } };
  await downloadContentFile(args); body = 'two'; const result = await downloadContentFile(args);
  const before = fs.statSync(result.path).mtimeMs;
  assert.equal((await downloadContentFile(args)).downloaded, false); assert.equal(fs.statSync(result.path).mtimeMs, before);
});

test('conditional headers survive file redirects without session headers and 304 consumes no body', async () => {
  const session = new BlackboardSession({ baseUrl }); session.xsrfToken = 'test-secret';
  session.context = { request: { get: async () => ({ status: () => 302, headers: () => ({ location: 'https://files.blackboard.com/file' }), dispose: async () => {} }) } };
  session.fileRequest = { get: async (url, options) => {
    assert.deepEqual(options.headers, { Accept: '*/*', 'If-None-Match': 'opaque' });
    return { status: () => 304, headers: () => ({ etag: 'opaque' }), body: () => { throw new Error('Must not consume 304 body'); }, dispose: async () => {} };
  } };
  assert.equal((await session.getBinary('/file', { etag: 'opaque' })).notModified, true);
});

test('429 retries are bounded while 403 is not retried', async () => {
  const session = new BlackboardSession({ baseUrl }); session.xsrfToken = 'test'; let calls = 0;
  session.context = { request: { get: async () => { calls++; return { status: () => calls < 3 ? 429 : 403, headers: () => ({ 'retry-after': '0' }), ok: () => false, dispose: async () => {} }; } } };
  await assert.rejects(session.getJson('/items'), /403/); assert.equal(calls, 3);
});

test('browser navigation errors redact authentication URLs', async () => {
  const session = new BlackboardSession({ baseUrl }); session.page = { reload: async () => { throw new Error('Navigation https://login.example/?code=synthetic-secret failed'); } };
  await assert.rejects(session.ensureAuthentication(), e => e instanceof Error && !e.message.includes('synthetic-secret') && e.message.includes('redacted'));
});

test('scoped merge keeps other-course files/notes and prefers same-course duplicates', t => {
  const { database, config } = fixture(t); const raw = path.join(config.downloadDir, 'handout.pdf'); const body = Buffer.from('handout');
  bindArchive(database.db, 'user', config.downloadDir);
  fs.writeFileSync(raw, body);
  for (const code of ['CS1000', 'CS2000']) {
    const directory = path.join(config.vaultRoot, 'Uni/Year 4/Courses', `${code} - Test course`);
    fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'handout.pdf'), body);
    database.upsertCourse({ ...course, id: code, courseId: `${code}_27` }, 'Term 1, 2026-27');
  }
  database.upsertFile({ courseId: 'CS2000', contentId: 'file', title: 'handout.pdf', sourceUrl: '/file', localPath: raw, sha256: hash(body), byteSize: body.length });
  const preview = mergeVault(database, config, { courseIds: ['CS1000'], dryRun: true }); assert.equal(preview.duplicateRemovals.length, 0);
  mergeVault(database, config, { courseIds: ['CS1000'] }); assert.ok(fs.existsSync(raw));
  assert.equal(fs.existsSync(path.join(config.vaultRoot, 'Uni/Year 4/Courses/CS2000 - Test course/MyAberdeen/Index.md')), false);
  mergeVault(database, config, { courseIds: ['CS2000'] });
  assert.equal(database.getFile('CS2000', 'file')?.local_path, raw);
  const directory = path.join(config.vaultRoot, 'Uni/Year 4/Courses/CS2000 - Test course');
  const note = fs.readFileSync(path.join(directory, 'MyAberdeen', 'Files.md'), 'utf8');
  assert.ok(note.includes(pathToFileURL(path.join(directory, 'handout.pdf')).href));
  assert.doesNotMatch(note, /CS1000/);
  assert.equal(database.db.prepare('SELECT count(*) n FROM local_files WHERE course_code IS NULL').get()?.n, 0);
});

test('same module in different years keeps separate generated archives', t => {
  const { database, config } = fixture(t); fs.mkdirSync(path.join(config.vaultRoot, 'Uni'), { recursive: true });
  bindArchive(database.db, 'user', config.downloadDir);
  database.upsertCourse({ ...course, id: 'old', courseId: 'CS1000_26' }, 'Term 1, 2025-26');
  database.upsertCourse({ ...course, id: 'new', courseId: 'CS1000_27' }, 'Term 1, 2026-27');
  mergeVault(database, config);
  for (const [year, id] of [['Year 3', 'old'], ['Year 4', 'new']]) assert.ok(fs.readFileSync(path.join(config.vaultRoot, `Uni/${year}/Courses/CS1000 - Test course/MyAberdeen/Index.md`), 'utf8').includes('`' + id + '`'));
});

test('relocation checks destination hashes and updates catalogue without deleting source files', t => {
  const { database, config, root } = fixture(t); const to = path.join(root, 'NAS'); fs.mkdirSync(to); fs.mkdirSync(config.downloadDir);
  const fromFile = path.join(config.downloadDir, 'file.pdf'), destination = path.join(to, 'file.pdf');
  fs.writeFileSync(fromFile, 'good'); fs.writeFileSync(destination, 'wrong');
  database.upsertFile({ courseId: 'course', contentId: 'file', title: 'file.pdf', sourceUrl: '/file', localPath: fromFile, sha256: hash('good'), byteSize: 4 });
  assert.equal(relocationPlan(database, { from: config.downloadDir, to }).plan.length, 0);
  fs.writeFileSync(destination, 'good'); const plan = relocationPlan(database, { from: config.downloadDir, to });
  assert.equal(applyRelocation(database, plan), 1); assert.ok(fs.existsSync(fromFile)); assert.equal(database.getFile('course', 'file')?.local_path, destination);
  assert.equal(verifyFiles(database).verified, 1);
});

test('atomic writes leave unchanged content untouched and handle multibyte filenames', t => {
  const { root } = fixture(t), target = path.join(root, 'notes.md');
  assert.equal(atomicWrite(target, 'content'), true); const before = fs.statSync(target).mtimeMs;
  assert.equal(atomicWrite(target, 'content'), false); assert.equal(fs.statSync(target).mtimeMs, before);
  assert.ok(Buffer.byteLength(safeFilename('界'.repeat(180))) <= 180);
});

test('archive lock excludes another process and read-only inspection creates no backup', t => {
  const { root, config } = fixture(t); const release = acquireLock(root);
  assert.throws(() => acquireLock(root), /Another/); release(); const second = acquireLock(root); second();
  const read = new ArchiveDatabase(config.databasePath, { readOnly: true }); read.close(); assert.equal(fs.readdirSync(root).some(p => p.endsWith('.bak')), false);
});

test('CLI scope rejection occurs before opening Chrome or creating state', t => {
  const { root } = fixture(t), state = path.join(root, 'state');
  const run = spawnSync(process.execPath, ['src/cli.ts', 'download'], { encoding: 'utf8', env: { ...process.env, MYAB_STATE_DIR: state } });
  assert.equal(run.status, 1); assert.match(run.stderr, /Choose/); assert.equal(fs.existsSync(state), false);
});

test('metadata refresh preserves grade-column detail after a failed column lookup', async t => {
  const { database, config } = fixture(t);
  bindArchive(database.db, 'user', config.downloadDir);
  database.upsertGrade(course.id, { id: 'grade', score: 1, gradebookColumn: { id: 'column', columnName: 'Assessment' } });
  const session = sessionFor(p => {
    if (p.endsWith('/gradebook/grades')) return { results: [{ id: 'grade', score: 2, columnUrl: '/column' }] };
    if (p === '/column') throw new Error('503');
  });
  const result = await syncArchive({ session, database, config });
  const row = database.db.prepare('SELECT * FROM grades').get();
  assert.ok(row);
  assert.equal(result.status, 'partial'); assert.equal(row.title, 'Assessment'); assert.equal(row.score, 2);
});

function collectionSnapshot(database: ArchiveDatabase, dataset: 'grades' | 'schedules' | 'announcements') {
  return [
    database.db.prepare(`SELECT * FROM ${dataset} ORDER BY id`).all(),
    database.db.prepare('SELECT * FROM record_state WHERE dataset=? ORDER BY record_id').all(dataset),
    database.db.prepare('SELECT * FROM archive_changes WHERE dataset=? ORDER BY id').all(dataset)
  ];
}

test('malformed scores preserve the entire grade batch while nulls and numeric strings remain valid', async t => {
  const { database, config } = fixture(t);
  const a = { id: 'a', score: 19, gradebookColumn: { name: 'Quiz' } };
  let results: unknown[] = [a, { id: 'b', score: 1 }];
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'grades');
  for (const fields of [{ score: {} }, { displayGrade: { score: [1] } }, { grade: { score: false } },
    ...['   ', '17,5', '0x10', '1e400', Infinity].map(score => ({ score }))]) {
    results = [{ id: 'b', score: 0 }, { id: 'a', ...fields }];
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  results = [{ ...a, score: null, userId: null, courseId: null }, { id: 'b', displayGrade: { score: '2.5' } }];
  assert.equal((await run()).status, 'completed');
  assert.deepEqual(collectionSnapshot(database, 'grades')[0].map(row => row.score), [null, 2.5]);
});

test('empty or conflicting column replies cannot overwrite an archived grade or its details', async t => {
  const { database, config } = fixture(t);
  const original = { id: 'col', courseId: course.id, name: 'Quiz', contentId: 'test' };
  let column: unknown = original, score = 19, fields = {};
  const session = sessionFor(p => {
    if (p.endsWith('/gradebook/grades')) return { results: [{ id: 'g', columnId: 'col', columnUrl: '/column', score, ...fields }] };
    if (p === '/column') {
      if (column === null) throw new Error('Service unavailable');
      return column;
    }
  });
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'grades');
  score = 0;
  for (const bad of [{}, { error: 'missing' }, { ...original, userId: 'other' }, { ...original, courseId: 'other' }, { ...original, id: 'other' }, { ...original, contentId: 'test\ud800' }]) {
    column = bad;
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  column = null;
  for (fields of [{ columnId: 'other' }, { gradebookColumn: { id: 'other' } }, { column: { id: 'other' } }]) {
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  fields = {};
  column = { ...original, name: 'Revised', userId: null };
  assert.equal((await run()).status, 'completed');
  const row = collectionSnapshot(database, 'grades')[0][0];
  assert.deepEqual([row.title, row.score], ['Revised', 0]);
});

test('fallback grade keys cannot take over a stored primary key without matching column evidence', async t => {
  const { database, config } = fixture(t);
  let results: unknown[] = [{ id: 'row', score: 19 }, { id: 'shared', columnId: 'shared', score: 12 }];
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'grades');
  for (const row of [{ columnId: 'row' }, { id: 'shared', columnId: 'different' }, { gradebookColumn: { id: 'row' } }]) {
    results = [{ ...row, score: 0 }];
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  results = [{ id: 'row', columnId: 'column', score: 0 }, { columnId: 'shared', score: 13 }];
  assert.equal((await run()).status, 'completed');
  assert.deepEqual(collectionSnapshot(database, 'grades')[0].map(row => row.score), [0, 13]);
});

test('schedule key collisions and malformed IDs retain old events and history', async t => {
  const { database, config } = fixture(t);
  let results: unknown[] = [{ id: 'a', title: 'Old' }, { eventId: 'b' }];
  const session = sessionFor(p => p.endsWith('/schedule') ? { results, totalCount: results.length } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'schedules');
  for (const pair of [
    [{ id: 'a' }, { eventId: 'a' }], [{ id: 'event-1' }, {}],
    [{ id: 'a' }, { eventId: 'b\ud800' }], [{ id: 'a' }, { id: {} }],
    [{ id: 'a' }, { id: 'b', title: {} }]
  ]) {
    results = pair;
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'schedules'), before);
  }
  results = [{ id: null, eventId: 'a' }, { start: 'day' }];
  assert.equal((await run()).status, 'completed');
  const state = collectionSnapshot(database, 'schedules')[1];
  assert.deepEqual(state.map(row => [row.record_id, row.presence]), [['a', 'current'], ['b', 'historical'], ['day-1', 'current']]);
});

test('malformed announcement IDs cannot alias valid SQLite keys with or without counts', async t => {
  const { database, config } = fixture(t);
  const a = { id: 'a\ufffd', title: 'Original' };
  let response: unknown = [a, { id: 'b' }];
  const session = sessionFor(p => p.endsWith('/announcements') ? response : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'announcements');
  const results = [{ ...a, title: 'New' }, { id: 'a\ud800' }];
  for (const page of [{ results, totalCount: 2 }, results]) {
    response = page;
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'announcements'), before);
  }
  response = [a, { id: 'a\ud83d\udca1' }, { id: 'a\0b' }];
  assert.equal((await run()).status, 'completed');
});

test('grade pagination rejects stale or skipped offsets without reading the continuation URL', async t => {
  const { database, config } = fixture(t);
  const initial = [{ id: 'a', score: 19 }, { id: 'b' }, { id: 'c' }];
  let pages: unknown[] = [initial];
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? pages.shift() : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'grades');
  for (const nextPage of ['?offset=5', '/grades?offset=0', '?offset=1&offset=7', '?offset=bad']) {
    pages = [{ results: [{ id: 'a', score: 0 }], paging: { nextPage } }, [{ id: 'c' }]];
    assert.equal((await run()).status, 'partial');
    assert.equal(pages.length, 1);
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
});

test('matching and opaque continuations use the original route, query and accumulated offsets', async () => {
  const offsets: number[] = [];
  const data = Array.from({ length: 203 }, (_, i) => ({ id: String(i) }));
  const output = await getAllPages({ async getJson(route) {
    const url = new URL(route, baseUrl);
    assert.equal(url.origin, baseUrl);
    assert.equal(url.pathname, '/grades');
    assert.equal(url.searchParams.get('userId'), 'user');
    const offset = Number(url.searchParams.get('offset'));
    offsets.push(offset);
    const nextPage = offset === 0 ? 'https://other.invalid/cursor?offset=100' : offset === 100 ? 'next' : null;
    return { results: data.slice(offset, offset + 100), paging: { nextPage, offset } };
  } }, '/grades?userId=user');
  assert.deepEqual(offsets, [0, 100, 200]);
  assert.deepEqual(output, data);
});

test('invalid or duplicate resolved grade IDs and incomplete pages preserve all grades and changes', async t => {
  const { database, config } = fixture(t);
  let pages: unknown[] = [];
  const session = sessionFor(p => {
    if (p === '/column') return { id: 'a' };
    if (p.endsWith('/gradebook/grades')) return pages.shift() ?? { results: [] };
  });
  const run = (...responses: unknown[]) => {
    pages = responses;
    return syncArchive({ session, database, config });
  };
  const snapshot = () => collectionSnapshot(database, 'grades');
  const original = { results: [{ id: 'a', score: 1 }, { id: 'b', score: 2 }, { id: 'x\ufffd', score: 3 }] };
  assert.equal((await run(original)).status, 'completed');
  const before = snapshot();
  const a = { id: 'a', score: 4 }, b = { id: 'b', score: 5 };
  for (const responses of [
    [{ results: [b, a, { id: 'a', score: 6 }] }],
    [{ results: [b, a], paging: { nextPage: 'next' } }, { results: [{ id: '', columnId: 'a' }] }],
    [{ results: [b, { columnUrl: '/column' }, { gradebookColumn: { id: 'a' } }] }],
    [{ results: [b, { id: 'x\ud800' }] }],
    [{ results: [b, { id: 7, columnId: 'a' }] }],
    [{ results: [b, {}] }],
    [{ results: [b, { id: 'a', status: {} }] }],
    [{ results: [a], paging: { count: 3 } }, { results: [b] }],
    [{ results: [a], totalCount: 3 }, { results: [b], paging: { count: 2 } }],
    [{ results: [a], paging: { count: 1 }, totalCount: 2 }],
    [{ results: [a], paging: { count: 1 }, totalCount: 'bad' }],
    [{ results: [a], paging: { offset: 1 } }],
    [{ results: [a], paging: { nextPage: 'next' } }, { results: [] }]
  ]) {
    const result = await run(...responses);
    assert.equal(result.status, 'partial', JSON.stringify(responses));
    assert.deepEqual(snapshot(), before);
    for (const name of ['grades', 'assessment-reviews']) {
      assert.equal(database.sections(course.id).find(s => s.section === name)?.status, 'partial');
    }
  }
  assert.equal((await run({ results: [b] })).status, 'completed');
  assert.equal((await run(original)).status, 'completed');
  assert.deepEqual(snapshot()[2].filter(r => r.record_id === 'a').map(r => r.kind), ['added', 'no-longer-visible', 'restored']);
});

test('distinct grade keys survive fallback IDs on successive pages and exact Unicode storage', async t => {
  const { database, config } = fixture(t);
  const ids = ['a', 'a\0b', 'x\ufffd', 'x\ud83d\udca1'];
  let index = 0;
  const session = sessionFor(p => {
    if (!p.endsWith('/gradebook/grades')) return;
    const id = ids[index++];
    return { results: [{ id: 0, columnId: id }],
      paging: { count: index === 1 ? ids.length : 1 } };
  });
  assert.equal((await syncArchive({ session, database, config })).status, 'completed');
  assert.deepEqual(database.db.prepare('SELECT id FROM grades ORDER BY id').all().map(r => r.id), ids);
});

test('overlapping announcements require enough distinct IDs to meet the advertised total', async t => {
  const { database, config } = fixture(t);
  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' }, d = { id: 'd' };
  let pages: unknown[] = [];
  const session = sessionFor(p => p.endsWith('/announcements') ? pages.shift() : undefined);
  const run = () => syncArchive({ session, database, config });
  pages = [{ results: [a, b, c, d] }];
  await run();
  for (const totalCount of [4, 3]) {
    pages = [{ results: [a, b], totalCount }, { results: [b, c], totalCount }];
    assert.equal((await run()).status, totalCount === 4 ? 'partial' : 'completed');
    const row = database.db.prepare("SELECT presence FROM record_state WHERE dataset='announcements' AND record_id='d'").get();
    assert.equal(row?.presence, totalCount === 4 ? 'current' : 'historical');
  }
});

test('incomplete schedule envelopes cannot retire an event', async t => {
  const { database, config } = fixture(t);
  let schedule: unknown = [{ id: 'event' }];
  const session = sessionFor(p => p.endsWith('/schedule') ? schedule : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  for (const response of [{ items: [], totalCount: 1 }, { results: [], paging: { nextPage: 'next' } }]) {
    schedule = response;
    assert.equal((await run()).status, 'partial');
    assert.equal(database.db.prepare("SELECT presence FROM record_state WHERE dataset='schedules'").get()?.presence, 'current');
  }
});

test('Blackboard video files require opt-in and count towards the file budget', async t => {
  const { database, config } = fixture(t);
  const files = [
    { id: 'a', title: 'Recorded lecture', contentDetail: { 'resource/x-bb-file': { file: { mimeType: 'video/mp4', permanentUrl: '/video-a' } } } },
    { id: 'b', title: 'lecture.mov' },
    { id: 'slides', title: 'slides.pdf' }
  ].map(item => ({ ...item, contentHandler: { id: 'resource/x-bb-file' } }));
  const attempts: string[] = [];
  const session = sessionFor(route => {
    if (route.endsWith('/ROOT/children')) return { results: files };
    return files.find(file => route.endsWith('/contents/' + file.id));
  }, async route => {
    attempts.push(route);
    const contentType = route === '/video-a' ? 'video/mp4' : route.includes('/file/b?') ? 'video/quicktime' : 'application/pdf';
    return { body: Buffer.from(route), contentType };
  });

  const args = { session, database, config, downloadFiles: true, limitFiles: 1 };
  const defaults = await syncArchive(args);
  assert.equal(defaults.status, 'completed');
  assert.deepEqual(attempts.splice(0), ['/ultra/courses/course/outline/file/slides?courseId=course']);

  const optedIn = await syncArchive({ ...args, includeVideos: true });
  assert.equal(optedIn.deferredFiles, 2);
  assert.deepEqual(attempts, ['/video-a']);
  const encoded = database.db.prepare('SELECT options_json FROM sync_runs WHERE id=?').get(optedIn.runId)?.options_json;
  assert.ok(typeof encoded === 'string');
  const saved: unknown = JSON.parse(encoded);
  assert.ok(isRecord(saved));
  assert.equal(saved.includeVideos, true);
  const resumed = await syncArchive({ ...args, ...resumedOptions({ limitFiles: 2 }, saved), resumeFrom: optedIn.runId });
  assert.equal(resumed.status, 'completed');
  assert.equal(attempts.filter(route => route === '/video-a').length, 1);
  assert.ok(database.getFile(course.id, 'a'));
  assert.ok(database.getFile(course.id, 'b'));
});

test('video opt-in is accepted on file download commands', () => {
  for (const command of ['download', 'refresh']) {
    assert.equal(parseArgs([command, '--course', 'CS1000', '--include-videos']).options.includeVideos, true);
  }
  assert.equal(parseArgs(['sync', '--course', 'CS1000', '--download-files', '--include-videos']).options.includeVideos, true);
  assert.throws(() => parseArgs(['sync', '--course', 'CS1000', '--include-videos']), /requires --download-files/);
  assert.throws(() => parseArgs(['check', '--course', 'CS1000', '--include-videos']), /Unsupported option/);
  assert.throws(() => resumedOptions({ includeVideos: true }, { downloadFiles: false }), /requires a file download run/);
});

test('resuming a bounded file run advances past already completed files', async t => {
  const { database, config } = fixture(t); const files = ['one', 'two'].map(id => ({ id, title: id + '.pdf', contentHandler: { id: 'resource/x-bb-file' } }));
  const session = sessionFor(p => {
    if (p.endsWith('/ROOT/children')) return { results: files };
    return files.find(f => p.endsWith('/contents/' + f.id));
  }, async () => ({ body: Buffer.from('file'), contentType: 'application/pdf' }));
  const first = await syncArchive({ session, database, config, downloadFiles: true, limitFiles: 1 });
  assert.equal(first.deferredFiles, 1);
  const second = await syncArchive({ session, database, config, downloadFiles: true, limitFiles: 1, resumeFrom: first.runId });
  assert.equal(second.status, 'completed'); assert.equal(database.status().counts.files, 2);
});

test('binary content changes produce change events even when item metadata stays the same', async t => {
  const { database, config } = fixture(t); let body = 'one';
  bindArchive(database.db, 'user', config.downloadDir);
  const args = { session: { getBinary: async () => ({ body: Buffer.from(body), contentType: 'application/pdf' }) }, database, downloadRoot: config.downloadDir, course, item: { id: 'file', title: 'slides.pdf' } };
  const runId = database.startRun(); await downloadContentFile(args); database.finishRun(runId, 'completed', 1);
  database.startRun(); body = 'two'; await downloadContentFile(args);
  assert.equal(database.changes().at(-1)?.dataset, 'files'); assert.equal(database.changes().at(-1)?.kind, 'changed');
});

test('unchanged source extraction reuses text by SHA and extractor version', async t => {
  const { database, config, root } = fixture(t);
  const file = path.join(root, 'notes.txt'); fs.writeFileSync(file, 'Lecture content');
  database.upsertFile({ courseId: course.id, contentId: 'file', title: 'notes.txt', sourceUrl: '/file', localPath: file, sha256: hash('Lecture content'), byteSize: 15 });
  const { extractFiles } = await import('../src/extract.ts');
  assert.equal(extractFiles(database, config).extracted, 1);
  const row = database.db.prepare('SELECT * FROM text_extractions').get();
  assert.ok(typeof row?.local_path === 'string');
  const before = fs.statSync(row.local_path).mtimeMs;
  assert.equal(extractFiles(database, config).cached, 1); assert.equal(fs.statSync(row.local_path).mtimeMs, before);
});

test('legacy migration creates a private consistent backup and repairs availability', t => {
  const { root } = fixture(t); const target = path.join(root, 'legacy.sqlite');
  const old = new DatabaseSync(target);
  old.exec('CREATE TABLE courses(id TEXT PRIMARY KEY,course_code TEXT,name TEXT,term_id TEXT,term_name TEXT,available INTEGER,synced_at TEXT,json TEXT)');
  old.prepare('INSERT INTO courses VALUES(?,?,?,?,?,?,?,?)').run('old', 'CS1000', 'Course', null, null, 0, '2020-01-01', JSON.stringify({ id: 'old', isAvailable: true })); old.close();
  const migrated = new ArchiveDatabase(target);
  try {
    assert.ok(migrated.backupPath);
    // Windows uses inherited ACLs rather than POSIX owner/group/other mode bits.
    if (process.platform !== 'win32') assert.equal(fs.statSync(migrated.backupPath).mode & 0o777, 0o600);
    assert.equal(migrated.db.prepare('SELECT available FROM courses').get()?.available, 1);
    const previous = new DatabaseSync(migrated.backupPath, { readOnly: true }); assert.equal(previous.prepare('SELECT available FROM courses').get()?.available, 0); previous.close();
  } finally { migrated.close(); }
});

test('scoped deduplication keeps a raw file still referenced by an unselected course', t => {
  const { database, config } = fixture(t), body = Buffer.from('shared');
  bindArchive(database.db, 'user', config.downloadDir);
  const dir = path.join(config.vaultRoot, 'Uni/Year 4/Courses/CS1000 - Test course'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'file.pdf'), body);
  const raw = path.join(config.downloadDir, 'file.pdf'); fs.writeFileSync(raw, body);
  for (const id of ['selected', 'other']) {
    database.upsertCourse({ ...course, id, courseId: id === 'selected' ? 'CS1000_27' : 'CS2000_27' }, 'Term 1, 2026-27');
    database.upsertFile({ courseId: id, contentId: 'file', title: 'file.pdf', sourceUrl: '/file', localPath: raw, sha256: hash(body), byteSize: body.length });
  }
  assert.equal(mergeVault(database, config, { courseIds: ['selected'], dryRun: true }).duplicateRemovals.length, 0);
  mergeVault(database, config, { courseIds: ['selected'] }); assert.ok(fs.existsSync(raw)); assert.equal(database.getFile('other', 'file')?.local_path, raw);
});

test('resume preserves bounded settings while allowing an explicit new file limit', () => {
  const saved = { downloadFiles: true, deep: true, limitFiles: 2 };
  assert.deepEqual(resumedOptions({ resume: 7 }, saved), { resume: 7, downloadFiles: true, includeVideos: false, roster: false, deep: true, limitFiles: 2 });
  assert.equal(resumedOptions({ resume: 7, limitFiles: 4 }, saved).limitFiles, 4);
  assert.equal(resumedOptions({ resume: 7 }, { downloadFiles: false, deep: false, limitFiles: null }).downloadFiles, false);
});

test('change cursors compare ISO offsets correctly and scope before applying the limit', t => {
  const { database } = fixture(t);
  const add = database.db.prepare('INSERT INTO archive_changes(course_id,dataset,record_id,kind,occurred_at) VALUES(?,?,?,?,?)');
  add.run('other', 'content', 'one', 'added', '2026-09-22T10:15:00.000Z');
  add.run('course', 'content', 'two', 'added', '2026-09-22T10:30:00.000Z');
  add.run('course', 'content', 'three', 'added', '2026-09-22T11:30:00.000Z');
  const since = '2026-09-22T11:00:00+01:00';
  assert.equal(parseArgs(['changes', '--since', since]).options.since, '2026-09-22T10:00:00.000Z');
  assert.equal(database.changes({ courseIds: ['course'], since, limit: 1 })[0].record_id, 'two');
  assert.deepEqual(database.changes({ courseIds: [], since }), []);
});

test('invalid freshness configuration fails instead of treating archives as indefinitely fresh', async t => {
  const { root } = fixture(t), configPath = path.join(root, 'config.json');
  const { getConfig } = await import('../src/config.ts');
  for (const settings of [{ freshnessMinutes: 'forever' }, { deepCheckHours: -1 }, { deepCheckHours: null }]) {
    fs.writeFileSync(configPath, JSON.stringify(settings));
    assert.throws(() => getConfig({ MYAB_CONFIG: configPath }), /non-negative number/);
  }
});

test('concurrent stale-lock recovery cannot remove a newly acquired writer lock', t => {
  const { root } = fixture(t), target = path.join(root, 'operation.lock');
  const finished = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.equal(finished.status, 0);
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify({ pid: finished.pid, nonce: 'stale' }));
  const read = fs.readFileSync;
  let competing = false;
  let competingError: unknown;
  let competingRelease: ReturnType<typeof acquireLock> | undefined;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const [file] = args;
    const result = read(...args);
    if (file === path.join(target, 'owner.json') && !competing) {
      competing = true;
      try { competingRelease = acquireLock(root); } catch (error) { competingError = error; }
    }
    return result;
  });
  const release = acquireLock(root);
  try {
    assert.ok(competingError instanceof Error);
    assert.match(competingError.message, /Another/);
    assert.throws(() => acquireLock(root), /Another/);
    assert.equal(fs.existsSync(`${target}.recovery`), false);
  } finally { release(); competingRelease?.(); }
});

test('vault merge keeps version history linked to the original file', t => {
  const { database, config } = fixture(t), body = Buffer.from('version');
  bindArchive(database.db, 'user', config.downloadDir);
  const dir = path.join(config.vaultRoot, 'Uni/Year 4/Courses/CS1000 - Test course');
  fs.mkdirSync(dir, { recursive: true }); const canonical = path.join(dir, 'file.pdf'); fs.writeFileSync(canonical, body);
  const raw = path.join(config.downloadDir, 'file.pdf'); fs.writeFileSync(raw, body);
  database.upsertCourse(course, 'Term 1, 2026-27');
  database.upsertFile({ courseId: course.id, contentId: 'file', title: 'file.pdf', sourceUrl: '/file', localPath: raw, sha256: hash(body), byteSize: body.length });
  database.setFileValidators(course.id, 'file');
  mergeVault(database, config, { courseIds: [course.id] });
  assert.deepEqual(fs.readFileSync(raw), body);
  assert.deepEqual(fs.readFileSync(canonical), body);
  assert.equal(database.getFile(course.id, 'file')?.local_path, raw);
  assert.equal(database.db.prepare('SELECT local_path FROM file_versions').get()?.local_path, raw);
});

test('scoped deduplication preserves a raw file referenced only by another course version', t => {
  const { database, config } = fixture(t), body = Buffer.from('old version');
  bindArchive(database.db, 'user', config.downloadDir);
  const dir = path.join(config.vaultRoot, 'Uni/Year 4/Courses/CS1000 - Test course');
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'file.pdf'), body);
  const raw = path.join(config.downloadDir, 'file.pdf'); fs.writeFileSync(raw, body);
  database.upsertCourse(course, 'Term 1, 2026-27');
  database.upsertFile({ courseId: course.id, contentId: 'file', title: 'file.pdf', sourceUrl: '/file', localPath: raw, sha256: hash(body), byteSize: body.length });
  database.setFileValidators(course.id, 'file');
  database.db.prepare('INSERT INTO file_versions VALUES(?,?,?,?,?,?)').run('other', 'old-file', hash(body), raw, body.length, new Date().toISOString());
  assert.deepEqual(mergeVault(database, config, { courseIds: [course.id], dryRun: true }).duplicateRemovals, []);
  mergeVault(database, config, { courseIds: [course.id] });
  assert.equal(fs.existsSync(raw), true);
});

test('cancellation during Chrome launch still closes the context returned after cleanup', async t => {
  const { config } = fixture(t), controller = new AbortController();
  const { chromium } = await import('playwright-core');
  const session = new BlackboardSession(config, { signal: controller.signal });
  let closes = 0;
  t.mock.method(chromium, 'launchPersistentContext', async () => {
    controller.abort(new Error('cancelled during launch'));
    await session.close();
    return { close: async () => { closes++; } };
  });
  await assert.rejects(session.open(), /cancelled during launch/);
  await session.close();
  assert.equal(closes, 1);
});

for (const shape of ['flat', 'column', 'gradebookColumn']) {
  test('column refresh retains ' + shape + ' details on failed and sparse responses', async t => {
    const { database, config } = fixture(t);
    const original = { id: 'col', columnName: 'Quiz', contentId: 'test', dueDate: '2026-04-01', possible: 20 };
    let grade: Record<string, unknown> = { id: 'g', score: 19,
      ...(shape === 'flat' ? { columnId: 'col', pointsPossible: 20, columnName: original.columnName, dueDate: original.dueDate } : { [shape]: original }) };
    let reply: unknown;
    const session = sessionFor(p => {
      if (p.endsWith('/gradebook/grades')) return { results: [grade] };
      if (p === '/column') {
        if (!reply) throw new Error('503');
        return reply;
      }
    });
    const run = () => syncArchive({ session, database, config });
    assert.equal((await run()).status, 'completed');
    grade = { id: 'g', columnId: 'col', score: 18, columnUrl: '/column' };
    for (reply of [undefined, { id: 'col' }, { name: 'Renamed' }]) {
      const result = await run();
      if (!isRecord(reply) || !reply.name) assert.equal(result.status, 'partial');
      const row = database.db.prepare('SELECT * FROM grades').get();
      const name = isRecord(reply) && reply.name ? 'Renamed' : 'Quiz';
      assert.deepEqual([row?.score, row?.title, row?.due_at], [18, name, original.dueDate]);
      exportArchive(database, config);
      const file = path.join(config.downloadDir, 'Term 1, 2026-27', course.courseId, '_course-data', 'grades.json');
      const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(Array.isArray(saved) && isRecord(saved[0]));
      assert.deepEqual([saved[0].id, saved[0].columnId], ['g', 'col']);
      const column = saved[0].gradebookColumn;
      const metadata = isRecord(column) ? column : saved[0];
      assert.deepEqual([metadata.columnName ?? metadata.name, metadata.dueDate], [name, original.dueDate]);
      if (shape !== 'flat') {
        assert.ok(isRecord(column));
        assert.deepEqual([column.id, column.contentId, column.possible], ['col', 'test', 20]);
      }
      assert.equal(saved[0].pointsPossible ?? (isRecord(column) && column.possible), 20);
      const context = readCourseItems(database, [course], 'grades')[0].items[0]._context;
      assert.deepEqual([context.title, context.dueAt, context.possible], [name, original.dueDate, 20]);
    }
    reply = { ...original, name: 'Updated', columnName: 'Updated', dueDate: '2026-04-02', possible: 21 };
    assert.equal((await run()).status, 'completed');
    const revised = readCourseItems(database, [course], 'grades')[0].items[0]._context;
    assert.deepEqual([revised.title, revised.dueAt, revised.possible], ['Updated', '2026-04-02', 21]);
    grade = { id: 'g', columnId: 'col', score: 0, pointsPossible: 0, title: 'New', dueDate: '2026-04-03' };
    assert.equal((await run()).status, 'completed');
    const flat = readCourseItems(database, [course], 'grades')[0].items[0];
    assert.ok(isRecord(flat.gradebookColumn));
    assert.equal(flat.gradebookColumn.possible, 0);
    const { title, dueAt, possible, score } = flat._context;
    assert.deepEqual([title, dueAt, possible, score], ['New', '2026-04-03', 0, 0]);
  });
}

test('grade errors and contradictory score or lookup evidence preserve the complete batch', async t => {
  const { database, config } = fixture(t);
  const base = { id: 'g', score: 19, gradebookColumn: { id: 'colA', name: 'Quiz', contentId: 'test' } };
  let page: unknown = { results: [base, { id: 'h', score: 18 }] }, reply: unknown = { name: 'Different' };
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? page : p === '/column' ? reply : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const before = collectionSnapshot(database, 'grades');
  for (page of [
    { results: [{ id: 'g', score: 0, gradebookColumn: { id: 'colB' }, columnUrl: '/column' }] },
    { results: [{ id: 'g', columnId: 'colA', grade: { score: 2, columnId: 'colB' } }] },
    { results: [{ id: 'g', displayGrade: { score: 2, columnId: 'colB' } }] },
    { results: [{ id: 'g', error: 'unavailable' }] },
    { results: [], error: 'unavailable' }, { results: [base], error: 'failed' }
  ]) {
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  reply = { id: 'colA', contentId: 'other', name: 'Other' };
  page = { results: [{ ...base, score: 0, columnUrl: '/column' }] };
  assert.equal((await run()).status, 'partial');
  assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  page = { results: [{ id: 'g', score: null, error: null }] };
  assert.equal((await run()).status, 'completed');
  page = { results: [] };
  assert.equal((await run()).status, 'completed');
});

test('a conflicting detail cannot change the course path or publish a download', async t => {
  const { database, config } = fixture(t);
  bindArchive(database.db, 'user', config.downloadDir);
  database.upsertCourse(course, 'Term 1, 2026-27');
  database.upsertCourse({ id: 'b', courseId: 'CS1000/27' }, 'Term 1, 2026-27');
  database.upsertCourse({ id: 'c', courseId: course.id }, 'Term 1, 2026-27');
  let detail: unknown = { ...course, courseId: 'CS1000:27' }, reads = 0;
  const file = { id: 'private', title: 'private.txt', contentHandler: 'resource/x-bb-file' };
  const session = sessionFor(p => {
    if (p.endsWith('/courses/course')) return detail;
    if (p.endsWith('/ROOT/children')) return { results: [file] };
    if (p.endsWith('/contents/private')) return file;
  }, async () => { reads++; return { contentType: 'text/plain', body: Buffer.from('private') }; });
  const run = () => syncArchive({ session, database, config, downloadFiles: true });
  await assert.rejects(run(), /conflict/i);
  assert.equal(reads, 0);
  assert.equal(database.db.prepare('SELECT course_code FROM courses WHERE id=?').get(course.id)?.course_code, course.courseId);
  detail = { id: course.id, termId: course.termId, course_code: 'unused' };
  await assert.rejects(run(), /conflict/i);
  assert.equal(reads, 0);
  exportArchive(database, config, { courseIds: ['b'] });
  database.upsertCourse({ id: 'b', courseId: 'CS3000_27' }, 'Term 1, 2026-27');
  exportArchive(database, config, { courseIds: ['b'] });
  detail = { ...course, courseId: 'CS1000:27' };
  await assert.rejects(run(), /conflicting export/);
  assert.equal(reads, 0);
  assert.equal(database.db.prepare('SELECT course_code FROM courses WHERE id=?').get(course.id)?.course_code, course.courseId);
  detail = course;
  assert.equal((await run()).status, 'completed');
  assert.equal(reads, 1);
});

test('draft grade errors allow compatible recovery without using failed details', async t => {
  const { database, config } = fixture(t);
  const failed = { error: 'unavailable', name: 'Discard', dueDate: '1990-01-01', possible: 987 };
  let score = 10;
  const session = sessionFor(p => {
    if (p.endsWith('/gradebook/grades')) return { results: [
      { id: 'other', score }, { id: 'g', columnId: 'col', score: 18, columnUrl: '/column' }
    ] };
    if (p === '/column') return { id: 'col', name: 'Updated' };
  });
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const cache = database.db.prepare("UPDATE grades SET json=? WHERE id='g'");
  for (const cached of [
    { id: 'g', ...failed, pointsPossible: 987 },
    { id: 'g', columnId: 'col', gradebookColumn: failed },
    { id: 'g', column: { id: 'col', ...failed } },
    { id: 'g', grade: { columnId: 'col', ...failed } }
  ]) {
    cache.run(JSON.stringify(cached));
    for (const next of [11, 12]) {
      score = next;
      assert.equal((await run()).status, 'completed');
      const [grade, other] = collectionSnapshot(database, 'grades')[0];
      assert.deepEqual([grade.score, grade.title, grade.due_at, other.score], [18, 'Updated', null, score]);
      assert.doesNotMatch(String(grade.json), /unavailable|Discard|1990|987/);
    }
  }
  cache.run(JSON.stringify({ id: 'g', columnId: 'col', column: { id: 'col', dueDate: '2026-05-01', possible: 21 },
    gradebookColumn: failed, displayGrade: failed }));
  assert.equal((await run()).status, 'completed');
  const [recovered] = collectionSnapshot(database, 'grades')[0];
  assert.equal(recovered.due_at, '2026-05-01');
  assert.match(String(recovered.json), /"possible":21/);
  assert.doesNotMatch(String(recovered.json), /unavailable|Discard|1990|987/);
});

test('draft grade errors never bypass stored ownership or conflicting identities', async t => {
  const { database, config } = fixture(t);
  const failed = { error: 'failed' };
  let score = 10;
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results: [
    { id: 'other', score }, { id: 'g', score, gradebookColumn: { id: 'col', name: 'Updated', contentId: 'quiz' } }
  ] } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  score = 11;
  const cache = database.db.prepare("UPDATE grades SET json=? WHERE id='g'");
  for (const cached of [
    { id: 'g', columnId: 'different', ...failed },
    { id: 'different', ...failed },
    { id: 'g', displayGrade: { columnId: 'different', ...failed } },
    { id: 'g', gradebookColumn: { id: 'different', ...failed } },
    { id: 'g', column: { id: 'col', contentId: 'different', ...failed } }
  ]) {
    cache.run(JSON.stringify(cached));
    const before = collectionSnapshot(database, 'grades');
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  cache.run(JSON.stringify({ id: 'g', gradebookColumn: { userId: 'other', ...failed } }));
  const before = collectionSnapshot(database, 'grades');
  await assert.rejects(run(), /owner/);
  assert.deepEqual(collectionSnapshot(database, 'grades'), before);
});

test('failed grade identities survive repeated sparse refreshes without importing failed details', async t => {
  const { database, config } = fixture(t);
  let grade: Record<string, unknown> = { id: 'g' }, score = 1;
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results: [{ id: 'other', score }, grade] } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const cache = database.db.prepare("UPDATE grades SET json=? WHERE id='g'");
  const failed = { error: 'unavailable', name: 'Discard', possible: 987 };
  for (const stored of [
    { columnId: 'col', ...failed },
    { grade: { columnId: 'col', ...failed } },
    { displayGrade: { columnId: 'col', ...failed } },
    { column: { id: 'col', ...failed } },
    { gradebookColumn: { id: 'col', ...failed } }
  ]) {
    cache.run(JSON.stringify({ id: 'g', ...stored }));
    for (const value of [0, 12, 13]) {
      grade = { id: 'g', score: value };
      score++;
      assert.equal((await run()).status, 'completed');
      const [saved, other] = collectionSnapshot(database, 'grades')[0];
      assert.deepEqual([saved.score, other.score], [value, score]);
      assert.deepEqual(JSON.parse(String(saved.json)), { ...grade, columnId: 'col' });
    }
    const before = collectionSnapshot(database, 'grades');
    score++;
    grade = { id: 'g', columnId: 'different', score: 22 };
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
});

test('failed grade keys can switch repeatedly only with matching column evidence', async t => {
  const { database, config } = fixture(t);
  const primary = { id: 'shared', columnId: 'shared' };
  const fallback = { columnId: 'shared' };
  let grade: Record<string, unknown> = primary, score = 0;
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results: [{ id: 'other', score }, grade] } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  const cache = database.db.prepare("UPDATE grades SET json=? WHERE id='shared'");
  for (const [start, next] of [[primary, fallback], [fallback, primary]]) {
    cache.run(JSON.stringify({ ...start, error: 'failed', pointsPossible: 987 }));
    for (const key of [next, start, next, { id: 0, ...fallback }, fallback, primary, { id: 'shared' }]) {
      grade = { ...key, score: 0, pointsPossible: 0 };
      score++;
      assert.equal((await run()).status, 'completed');
      const [other, saved] = collectionSnapshot(database, 'grades')[0];
      assert.deepEqual([other.score, saved.id, saved.score], [score, 'shared', 0]);
      assert.deepEqual(JSON.parse(String(saved.json)), { ...grade, columnId: 'shared' });
    }
  }
  grade = fallback;
  score++;
  for (const stored of [{ id: 'shared' }, { id: 'shared', columnId: 'wrong' }, { columnId: 'wrong' },
    { id: 'shared', columnId: 'shared', grade: { columnId: 'wrong' } }, { id: 'shared', column: { id: ' ' } }]) {
    cache.run(JSON.stringify({ ...stored, error: 'failed' }));
    const before = collectionSnapshot(database, 'grades');
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
});

test('a failed test link constrains later grades without authorising a review', async t => {
  const { database, config } = fixture(t);
  let grade: Record<string, unknown> = { id: 'g', score: 0 };
  const session = sessionFor(p => p.endsWith('/gradebook/grades') ? { results: [grade] } : undefined);
  const run = () => syncArchive({ session, database, config });
  assert.equal((await run()).status, 'completed');
  database.db.prepare("UPDATE grades SET json=? WHERE id='g'").run(JSON.stringify({
    id: 'g', gradebookColumn: { id: 'col', contentId: 'quiz', error: 'failed' }
  }));
  for (const score of [1, 2]) {
    grade = { id: 'g', score };
    assert.equal((await run()).status, 'completed');
    assert.doesNotMatch(String(collectionSnapshot(database, 'grades')[0][0].json), /gradebookColumn|failed/);
  }
  const before = collectionSnapshot(database, 'grades');
  for (grade of [
    { id: 'g', gradebookColumn: { id: 'col', contentId: 'different' } },
    { id: 'g', _archive: { pendingGradeContentId: 'quiz' } },
    { id: 'g', column: { id: 'col', contentId: 'quiz', error: 'failed' } },
    { id: 'g', gradebookColumn: { id: 'col', contentId: 'quiz', userId: 'different' } }
  ]) {
    assert.equal((await run()).status, 'partial');
    assert.deepEqual(collectionSnapshot(database, 'grades'), before);
  }
  grade = { id: 'g', gradebookColumn: { id: 'col', contentId: 'quiz' } };
  assert.equal((await run()).status, 'completed');
  assert.deepEqual(JSON.parse(String(collectionSnapshot(database, 'grades')[0][0].json)), grade);
});

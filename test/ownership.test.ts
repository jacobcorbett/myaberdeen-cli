import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ArchiveDatabase } from '../src/database.ts';
import { bindArchive, exportWriter } from '../src/ownership.ts';
import { syncArchive } from '../src/sync.ts';
import { exportArchive } from '../src/export.ts';
import { downloadRecording } from '../src/panopto-download.ts';
import { syncPanopto } from '../src/panopto-sync.ts';
import { storeRecording } from '../src/panopto-data.ts';
import { downloadContentFile } from '../src/downloads.ts';
import { acquireLock } from '../src/io.ts';

const course = { id: 'one', courseId: 'EX1000', isAvailable: true };
const recording = { id: '11111111-1111-1111-1111-111111111111', title: 'Lecture', transcripts: {} };
const scope = ['--course', course.id];
const preload = `
  import { BlackboardSession, AuthenticationRequiredError } from './src/browser.ts';
  import { PanoptoClient } from './src/panopto-browser.ts';
  PanoptoClient.prototype.open = async () => {};
  PanoptoClient.prototype.close = async () => {};
  PanoptoClient.prototype.searchSessions = async () => [];
  BlackboardSession.prototype.open = async function () {
    this.context = { newPage() { throw new Error('No browser'); } };
    if (process.env.ACCOUNT === 'expired') throw new AuthenticationRequiredError();
  };
  BlackboardSession.prototype.getJson = async route => {
    const course = ${JSON.stringify(course)};
    const id = process.env.ACCOUNT;
    if (route.includes('/users/me?')) return { id };
    if (route.includes('/memberships?')) return { results: [{ course }] };
    if (route.endsWith('/courses/one')) return course;
    if (route.includes('/gradebook/grades?')) return { results: [{ id:'grade', userId:id, score:id === 'first' ? 71 : 24 }] };
    return { results: [] };
  };
  await import('./src/cli.ts');
`;
const args = ['--input-type=module', '-e', preload, 'cli'];

function fixture(t: TestContext, close?: () => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-owner-'));
  t.after(() => { close?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const config = { databasePath: path.join(root, 'db #1.sqlite'), downloadDir: path.join(root, 'exports') };
  const env = (account: string, file = config.databasePath) => ({
    SystemRoot: process.env.SystemRoot, HOME: root, MYAB_DATABASE: file, MYAB_STATE_DIR: path.join(root, account),
    MYAB_DOWNLOAD_DIR: config.downloadDir, MYAB_CHROME: path.join(root, 'no-browser'), ACCOUNT: account
  });
  const cli = (account: string, ...command: string[]) => spawnSync(process.execPath, [...args, ...command], {
    env: env(account), encoding: 'utf8', timeout: 15000
  });
  return { root, config, env, cli };
}

function local(t: TestContext) {
  const f = fixture(t, () => database.close());
  const database = new ArchiveDatabase(f.config.databasePath);
  return { ...f, database };
}

test('wrong, missing and expired sessions cannot migrate, recover or export a legacy database', t => {
  const { root, config, cli } = fixture(t);
  const db = new ArchiveDatabase(config.databasePath);
  db.setMeta('user_id', 'first');
  db.upsertCourse(course);
  const run = db.startRun();
  db.setScope(run, [course], { downloadFiles: false });
  db.db.exec('DROP TABLE content_versions; PRAGMA user_version=5');
  db.close();
  const original = fs.readFileSync(config.databasePath);
  const resume = ['refresh', '--resume', String(run)];
  for (const [account, ...command] of [
    ['expired', ...resume], ['second', ...resume], ['second', ...resume, '--dry-run'],
    ['second', 'check', ...scope, '--confirm-archive-owner'], ['first', 'check', ...scope],
    ['second', 'panopto-sync', ...scope], ['first', 'export', ...scope]
  ]) {
    const result = cli(account, ...command);
    assert.equal(result.status, account === 'expired' ? 2 : 1, result.stderr);
    assert.doesNotMatch(result.stderr, /\b(first|second)\b/);
    assert.deepEqual(fs.readFileSync(config.databasePath), original);
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('db')), [path.basename(config.databasePath)]);
    assert.equal(fs.existsSync(config.downloadDir), false);
  }
  const confirm = ['check', ...scope, '--confirm-archive-owner'];
  assert.equal(cli('first', ...confirm, '--dry-run').status, 0);
  assert.deepEqual(fs.readFileSync(config.databasePath), original);
  const applied = cli('first', ...confirm);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith('.bak')).length, 1);
  assert.equal(cli('first', 'check', ...scope).status, 0);
});

test('failed selection, changing identity and malformed IDs never claim an empty archive', async t => {
  const { database, config } = local(t);
  const sync = (id: string, next = id, courseQuery = 'one') => {
    let seen = false;
    return syncArchive({ database, config, courseQuery, session: { getJson: async route => {
      if (route.includes('/users/me?')) { const value = seen ? next : id; seen = true; return { id: value }; }
      if (route.includes('/memberships?')) return { results: [{ course }] };
      if (route.endsWith('/courses/one')) return course;
      return { results: [] };
    } } });
  };
  for (const id of ['', ' ', 'first ', 'first\0second', '\ud800']) await assert.rejects(sync(id), /account ID/);
  await assert.rejects(sync('first', 'second'), /account changed/);
  await assert.rejects(sync('first', 'first', 'missing'), /No course/);
  assert.equal(database.status().lastRun, null);
  assert.equal(database.db.prepare('SELECT * FROM meta').get(), undefined);
  assert.equal(fs.existsSync(config.downloadDir), false);
  assert.equal((await sync('second')).status, 'completed');
  const writes = () => database.db.prepare('SELECT total_changes() n').get()?.n;
  const before = writes();
  await assert.rejects(sync('first'), /different Blackboard account/);
  assert.equal(writes(), before);
});

test('unidentified run history or local files, mixed grades and stale metadata block binding', t => {
  const { database, config } = local(t);
  const bind = (confirm = false) => bindArchive(database.db, 'first', config.downloadDir, confirm);
  database.startRun();
  assert.throws(() => bind(), /archive owner/);
  database.db.exec('DELETE FROM sync_runs');
  database.upsertLocalFile({ path: 'sample', courseCode: 'EX1000', sha256: 'example', byteSize: 1, source: 'test' });
  assert.throws(() => bind(), /archive owner/);
  assert.throws(() => bind(true), /archive owner/);
  database.setMeta('user_id', 'first');
  database.db.prepare('INSERT INTO grades(id,course_id,synced_at,json) VALUES(?,?,?,?)').run('grade', 'one', 'now', JSON.stringify({ userId: 'second' }));
  assert.throws(() => bind(true), /archive owner/);
  assert.equal(fs.existsSync(config.downloadDir), false);
});

test('direct writes reject a stale binding, even when the incoming grade matches stale metadata', t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertGrade(course.id, { id: 'grade', userId: 'first', score: 71 });
  storeRecording(database, course.id, recording, 'first');
  const grade = () => database.upsertGrade(course.id, { id: 'grade', userId: 'second', score: 24 });
  assert.throws(grade, /archive owner/);
  assert.throws(() => database.upsertGrade(course.id, { id: 'grade', gradebookColumn: { userId: 'second' } }), /archive owner/);
  assert.throws(() => database.upsertGrade(course.id, { id: 'grade', grade: { userId: 'second', score: 2 } }), /archive owner/);
  assert.throws(() => database.upsertGrade(course.id, { id: 'grade', displayGrade: { courseId: 'other', score: 2 } }), /grade course/);
  assert.throws(() => database.upsertGrade(course.id, { id: 'grade', courseId: 'other' }), /grade course/);
  database.setMeta('user_id', 'second');
  assert.throws(grade, /archive owner/);
  assert.throws(() => storeRecording(database, course.id, { ...recording, title: 'Changed' }, 'first'), /archive owner/);
  assert.throws(() => exportArchive(database, config), /archive owner/);
  assert.equal(database.db.prepare('SELECT score FROM grades').get()?.score, 71);
  assert.equal(database.db.prepare('SELECT title FROM recordings').get()?.title, 'Lecture');
});

test('a completed scope can recover only its own abandoned run under the correct account', t => {
  const { config, cli } = fixture(t);
  const db = new ArchiveDatabase(config.databasePath);
  bindArchive(db.db, 'first', config.downloadDir);
  const run = db.startRun();
  db.setScope(run, [course], { downloadFiles: false });
  db.courseResult(run, course.id, 'completed');
  db.startRun();
  db.close();
  const resume = ['refresh', '--resume', String(run)];
  const before = fs.readFileSync(config.databasePath);
  assert.equal(cli('second', ...resume).status, 1);
  assert.equal(cli('first', ...resume, '--dry-run').status, 0);
  assert.deepEqual(fs.readFileSync(config.databasePath), before);
  assert.equal(cli('first', ...resume).status, 0);
  const read = new ArchiveDatabase(config.databasePath, { readOnly: true });
  try { assert.deepEqual(read.db.prepare('SELECT status FROM sync_runs ORDER BY id').all().map(row => row.status), ['interrupted', 'running']); }
  finally { read.close(); }
});

test('two private states racing for one export root have one winner, even with separate databases', async t => {
  const { root, config, env } = fixture(t);
  const run = (account: string) => promisify(execFile)(process.execPath, [...args, 'check', ...scope], {
    env: env(account, path.join(root, account + '.sqlite')), timeout: 30000
  });
  const accounts = ['first', 'second'];
  const results = await Promise.allSettled(accounts.map(run));
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  const winner = results.findIndex(row => row.status === 'fulfilled');
  const grade = path.join(config.downloadDir, 'No term', course.courseId, '_course-data', 'grades.json');
  const before = fs.readFileSync(grade);
  await assert.rejects(run(accounts[1 - winner]), /downloadDir/);
  assert.deepEqual(fs.readFileSync(grade), before);
  assert.equal(fs.existsSync(path.join(root, accounts[1 - winner] + '.sqlite')), false);
  await run(accounts[winner]);
  assert.deepEqual(fs.readFileSync(grade), before);
});

test('a per-database lock excludes another state directory before the first open', t => {
  const { root, config, cli } = fixture(t);
  const release = acquireLock(root, '.' + path.basename(config.databasePath) + '.myab.lock');
  try {
    const result = cli('second', 'refresh', ...scope);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /lock/);
    assert.equal(fs.existsSync(config.databasePath), false);
  } finally { release(); }
});

test('unclaimed, shared, nested and redirected destinations preserve earlier exports and attachments', async t => {
  const { root, config, database } = local(t);
  const unknown = path.join(root, 'unknown');
  fs.mkdirSync(unknown);
  fs.writeFileSync(path.join(unknown, 'notes'), 'private');
  assert.throws(() => bindArchive(database.db, 'first', unknown), /downloadDir/);
  assert.deepEqual(fs.readdirSync(unknown), ['notes']);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertCourse(course);
  database.upsertGrade(course.id, { id: 'grade', userId: 'first', score: 71 });
  exportArchive(database, config);
  const folder = path.join(config.downloadDir, 'No term', course.courseId);
  const grade = path.join(folder, '_course-data', 'grades.json');
  const before = fs.readFileSync(grade);
  const other = new ArchiveDatabase(path.join(root, 'other.sqlite'));
  try {
    const otherRoot = path.join(root, 'other-files');
    bindArchive(other.db, 'second', otherRoot);
    other.upsertCourse(course);
    for (const downloadDir of [config.downloadDir, path.join(folder, 'nested')]) {
      assert.throws(() => exportArchive(other, { databasePath: other.path, downloadDir }), /downloadDir/);
    }
    const session = { getBinary: async () => ({ body: Buffer.from('new'), contentType: 'text/plain' }) };
    await assert.rejects(downloadContentFile({ database: other, session, course, downloadRoot: config.downloadDir, item: { id: 'file' } }), /downloadDir/);
    fs.symlinkSync(path.join(config.downloadDir, 'No term'), path.join(otherRoot, 'No term'), 'junction');
    assert.throws(() => exportArchive(other, { databasePath: other.path, downloadDir: otherRoot }), /downloadDir/);
    assert.deepEqual(fs.readFileSync(grade), before);
  } finally { other.close(); }
});

test('recording sync and media download reject another account before writes and recheck after reads', async t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertCourse(course);
  const run = database.startRun();
  let account = 'second';
  const session = { getJson: async () => ({ id: account }) };
  const client = {
    folderSessions: async () => [{ Id: recording.id }],
    recording: async () => {
      account = 'second';
      return { record: { ...recording, downloadable: true }, downloadUrl: 'https://abdn.cloud.panopto.eu/example.mp4' };
    },
    context: { cookies: async () => [] }
  };
  const common = { database, config, client, session };
  const sync = () => syncPanopto({ ...common, courses: [{ id: course.id, course_code: course.courseId, available: 1 }], folder: recording.id });
  const media = () => downloadRecording({ ...common, courseId: course.id, id: recording.id, fetchImpl: async () => { throw new Error('Unexpected media request'); } });
  await assert.rejects(sync(), /different Blackboard account/);
  await assert.rejects(media(), /different Blackboard account/);
  assert.equal(database.db.prepare('SELECT status FROM sync_runs WHERE id=?').get(run)?.status, 'running');
  account = 'first';
  await assert.rejects(sync(), /account changed/);
  account = 'first';
  await assert.rejects(media(), /different Blackboard account/);
  assert.equal(database.db.prepare('SELECT 1 FROM recordings').get(), undefined);
  assert.equal(database.db.prepare('SELECT 1 FROM recording_assets').get(), undefined);
  assert.equal(fs.existsSync(path.join(config.downloadDir, '_panopto-media')), false);
});

test('a stale saved current profile cannot enrol a different account with identical course IDs', t => {
  const { root, env, cli, config } = fixture(t);
  const setup = cli('first', 'setup', ...scope);
  assert.equal(setup.status, 0, setup.stderr);
  const settings = path.join(root, 'first', 'config.json');
  const before = fs.readFileSync(settings);
  const run = (...command: string[]) => spawnSync(process.execPath, [...args, ...command], {
    env: { ...env('second'), MYAB_CONFIG: settings }, encoding: 'utf8', timeout: 15000
  });
  for (const command of [['check', '--active'], ['setup', ...scope], ['refresh', '--active', '--dry-run']]) {
    const result = run(...command);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /current profile/);
    assert.deepEqual(fs.readFileSync(settings), before);
    assert.equal(fs.existsSync(config.databasePath), false);
    assert.equal(fs.existsSync(config.downloadDir), false);
  }
  const success = cli('first', 'check', '--active');
  assert.equal(success.status, 0, success.stderr);
  assert.equal(cli('second', 'setup', ...scope).status, 1);
});

test('a mixed record introduced after binding prevents direct grade, recording and export writes', t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.db.prepare('INSERT INTO grades(id,course_id,synced_at,json) VALUES(?,?,?,?)').run('grade', 'one', 'now', JSON.stringify({ userId: 'second' }));
  const changes = () => database.db.prepare('SELECT total_changes() n').get()?.n;
  const before = changes();
  assert.throws(() => database.upsertGrade('one', { id: 'grade', userId: 'first', score: 71 }), /archive owner/);
  assert.throws(() => storeRecording(database, 'one', recording, 'first'), /archive owner/);
  assert.throws(() => exportArchive(database, config), /archive owner/);
  assert.equal(changes(), before);
  assert.deepEqual(fs.readdirSync(config.downloadDir), ['.myab-archive']);
});

test('preflight never creates a missing shared-memory file or trusts a database without its pending WAL', t => {
  const { root, config, cli } = fixture(t);
  const source = new ArchiveDatabase(path.join(root, 'source.sqlite'));
  try {
    source.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    bindArchive(source.db, 'first', config.downloadDir);
    fs.copyFileSync(source.path, config.databasePath);
    fs.copyFileSync(source.path + '-wal', config.databasePath + '-wal');
  } finally { source.close(); }
  const main = fs.readFileSync(config.databasePath), wal = fs.readFileSync(config.databasePath + '-wal');
  assert.ok(wal.length);
  const result = cli('second', 'check', ...scope);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /incomplete SQLite/);
  assert.equal(fs.existsSync(config.databasePath + '-shm'), false);
  assert.deepEqual(fs.readFileSync(config.databasePath), main);
  assert.deepEqual(fs.readFileSync(config.databasePath + '-wal'), wal);
});

for (const phase of ['detail', 'messages', 'empty messages', 'binary', 'validator', 'unverifiable']) {
  test('refresh rejects a changed account during ' + phase + ' before publishing the response', async t => {
    const { config, database } = local(t);
    let changed = false, switchAt = '';
    const file = { id: 'file', title: 'paper.txt', contentHandler: 'resource/x-bb-file' };
    const session = {
      async getJson(route: string) {
        const endpoint = route.split('?')[0];
        if (endpoint.endsWith('/users/me')) {
          if (changed && phase === 'unverifiable') throw new Error('identity service unavailable');
          return { id: changed ? 'second' : 'first' };
        }
        if (endpoint.endsWith('/memberships')) return { results: [{ course }] };
        if (endpoint.endsWith('/courses/one')) return course;
        if (endpoint.endsWith('/contents/ROOT/children')) return { results: [file] };
        if (endpoint.endsWith('/contents/file')) {
          if (switchAt === 'detail') changed = true;
          return { ...file, body: changed ? 'foreign' : 'original' };
        }
        if (endpoint.endsWith('/gradebook/grades')) return { results: [{ id: 'grade', userId: 'first', score: 71 }] };
        if (endpoint.endsWith('/conversations')) return { results: [{ id: 'thread' }] };
        if (endpoint.endsWith('/conversations/thread/messages')) {
          if (['messages', 'empty messages', 'unverifiable'].includes(switchAt)) changed = true;
          return { results: switchAt === 'empty messages' ? [] : [{ id: changed ? 'foreign' : 'original' }] };
        }
        return { results: [] };
      },
      async getBinary() {
        if (switchAt === 'validator') { changed = true; return { notModified: true as const, etag: 'foreign' }; }
        if (switchAt === 'binary') changed = true;
        return { body: Buffer.from(changed ? 'foreign' : 'original'), etag: 'original', contentType: 'text/plain' };
      }
    };
    const refresh = () => syncArchive({ session, database, config: { ...config, baseUrl: 'https://example.invalid' }, deep: true, downloadFiles: true });
    assert.equal((await refresh()).status, 'completed');
    const original = database.getFile(course.id, file.id);
    assert.ok(original?.local_path);
    const folder = path.dirname(original.local_path);
    const before = fs.readdirSync(folder);
    switchAt = phase;
    await assert.rejects(refresh(), /account|authenticat/i);
    assert.ok(changed);
    assert.equal(database.getContent(course.id, file.id)?.body, 'original');
    assert.deepEqual(database.db.prepare("SELECT id FROM messages").all().map(row => row.id), ['original']);
    assert.equal(database.db.prepare("SELECT presence FROM record_state WHERE dataset='messages'").get()?.presence, 'current');
    assert.equal(database.getFile(course.id, file.id)?.etag, 'original');
    assert.deepEqual(fs.readdirSync(folder), before);
    assert.equal(fs.readFileSync(original.local_path, 'utf8'), 'original');
    assert.equal(database.status().lastRun?.status, 'authentication-required');
  });
}

test('combined resume never recovers another run during Panopto collection', t => {
  const { config, cli } = fixture(t);
  const db = new ArchiveDatabase(config.databasePath);
  bindArchive(db.db, 'first', config.downloadDir);
  const run = db.startRun();
  db.setScope(run, [course]);
  db.startRun();
  db.close();
  const result = cli('first', 'check', '--resume', String(run), '--panopto');
  assert.equal(result.status, 0, result.stderr);
  const read = new ArchiveDatabase(config.databasePath, { readOnly: true });
  try {
    assert.deepEqual(read.db.prepare('SELECT status FROM sync_runs ORDER BY id').all().map(r => r.status),
      ['interrupted', 'running', 'completed', 'completed']);
  } finally { read.close(); }
});

test('invalid Panopto folder is rejected before preview, recovery or collection', async t => {
  const { database, config, cli } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertCourse(course);
  database.startRun();
  for (const flags of [['--dry-run'], []]) {
    const result = cli('first', 'panopto-sync', ...scope, '--folder', 'invalid', ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /folder ID/);
  }
  await assert.rejects(syncPanopto({ database, config, courses: [{ id: course.id, course_code: course.courseId, available: 1 }],
    folder: 'invalid', session: { getJson: async () => ({ id: 'first' }) },
    client: { folderSessions: async () => [], recording: async () => ({ record: recording }) } }), /folder ID/);
  assert.deepEqual(database.db.prepare('SELECT status FROM sync_runs').all().map(r => r.status), ['running']);
});

test('repair cannot create an unowned archive or prevent first check', t => {
  const { env, root, config } = fixture(t);
  const vault = path.join(root, 'vault');
  fs.mkdirSync(path.join(vault, 'Uni'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Uni', 'notes.txt'), 'notes');
  const run = (...command: string[]) => spawnSync(process.execPath, [...args, ...command], {
    env: { ...env('first'), MYAB_VAULT: vault }, encoding: 'utf8', timeout: 15000
  });
  const repair = run('repair');
  assert.equal(repair.status, 1, repair.stderr);
  assert.match(repair.stderr, /myab check/);
  assert.equal(fs.existsSync(config.databasePath), false);
  const check = run('check', ...scope);
  assert.equal(check.status, 0, check.stderr);
  const after = run('repair');
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /"indexedFiles": 1/);
});

test('a copied older database cannot replace a newer export but can export separately', t => {
  const { root, config } = fixture(t);
  const db = new ArchiveDatabase(config.databasePath);
  bindArchive(db.db, 'first', config.downloadDir);
  db.upsertCourse(course);
  db.upsertGrade(course.id, { id: 'grade', score: 71 });
  const copy = path.join(root, 'backup.sqlite');
  db.db.prepare('VACUUM INTO ?').run(copy);
  db.upsertGrade(course.id, { id: 'grade', score: 87 });
  exportArchive(db, config);
  db.close();
  const grade = path.join('No term', course.courseId, '_course-data', 'grades.json');
  const old = new ArchiveDatabase(copy, { readOnly: true });
  try {
    assert.throws(() => exportArchive(old, { ...config, databasePath: copy }), /downloadDir/);
    assert.match(fs.readFileSync(path.join(config.downloadDir, grade), 'utf8'), /"score": 87/);
    const separate = path.join(root, 'recovered');
    exportArchive(old, { databasePath: copy, downloadDir: separate });
    assert.match(fs.readFileSync(path.join(separate, grade), 'utf8'), /"score": 71/);
  } finally { old.close(); }
});

test('caller transaction cannot bypass mixed grade evidence', t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.db.exec('BEGIN');
  try {
    database.db.prepare('INSERT INTO grades(id,course_id,synced_at,json) VALUES(?,?,?,?)').run('grade', 'one', 'now', JSON.stringify({ userId: 'second' }));
    assert.throws(() => database.upsertGrade('one', { id: 'grade', userId: 'first' }), /archive owner/);
    assert.equal(database.db.prepare('SELECT json FROM grades').get()?.json, JSON.stringify({ userId: 'second' }));
  } finally { database.db.exec('ROLLBACK'); }
});

for (const change of ['marker', 'database']) {
  test('cached export writer rejects a changed ' + change, t => {
    const { database, config } = local(t);
    bindArchive(database.db, 'first', config.downloadDir);
    const write = exportWriter(database.db, config.downloadDir);
    const target = path.join(config.downloadDir, 'test.json');
    write(target, 'original', 'one');
    if (change === 'marker') fs.writeFileSync(path.join(config.downloadDir, '.myab-archive'), 'changed');
    else database.setMeta('user_id', 'second');
    assert.throws(() => write(target, 'changed', 'one'), /archive owner|downloadDir/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  });
}

test('archived nested student evidence blocks writes even with a matching outer owner', t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertGrade(course.id, { id: 'grade', userId: 'first' });
  const update = () => database.upsertGrade(course.id, { id: 'grade', userId: 'first', score: 70 });
  for (const conflict of [{ grade: { userId: 'second' } }, { displayGrade: { courseId: 'other' } }]) {
    database.db.prepare('UPDATE grades SET json=?').run(JSON.stringify({ userId: 'first', ...conflict }));
    assert.throws(update, /archive owner/);
  }
  database.db.exec("UPDATE grades SET json='{}'");
  database.db.prepare('INSERT INTO assessment_reviews VALUES(?,?,?,?,?)').run(course.id, 'attempt', 'Quiz', 'now',
    JSON.stringify({ attempt: { userId: 'first' }, answers: [{ userId: 'second' }] }));
  assert.throws(update, /archive owner/);
  assert.equal(database.db.prepare('SELECT score FROM grades').get()?.score, null);
});

test('a changed root marker while staging prevents final export publication', t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  const write = exportWriter(database.db, config.downloadDir);
  const target = path.join(config.downloadDir, 'test.json');
  write(target, 'original', 'one');
  const flush = fs.fsyncSync;
  let staged = 0;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    flush(fd);
    if (++staged === 2) fs.writeFileSync(path.join(config.downloadDir, '.myab-archive'), 'changed');
  });
  assert.throws(() => write(target, 'changed', 'one'), /downloadDir/);
  assert.equal(staged, 2);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
});

test('known incoming raw links stop check, Panopto and local export before writes', t => {
  const { config, cli, database } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertCourse(course);
  database.upsertCourse({ id: 'two', courseId: 'EX2000' });
  const term = path.join(config.downloadDir, 'No term');
  fs.mkdirSync(term);
  const target = path.join(term, course.courseId);
  fs.symlinkSync(target, path.join(term, 'EX2000'), 'junction');
  for (const command of ['check', 'panopto-sync', 'export']) {
    for (const flags of [['--dry-run'], []]) {
      const result = cli('first', command, ...scope, ...flags);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /downloadDir/);
    }
  }
  assert.equal(fs.existsSync(target), false);
  assert.equal(database.db.prepare('SELECT count(*) n FROM sync_runs').get()?.n, 0);
});

test('membership destinations reject case collisions before insertion and allow a corrected live path', t => {
  const { cli, database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  const conflicting = { id: 'two', courseId: 'ex1000' };
  database.upsertCourse(conflicting);
  for (const flags of [['--dry-run'], []]) {
    const result = cli('first', 'check', ...scope, ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /conflicting course/i);
  }
  assert.equal(database.db.prepare('SELECT count(*) n FROM courses').get()?.n, 1);
  assert.equal(database.db.prepare('SELECT count(*) n FROM sync_runs').get()?.n, 0);
  database.upsertCourse({ id: 'two', courseId: 'OLD' });
  database.upsertCourse({ ...course, courseId: 'old' });
  for (const flags of [['--dry-run'], []]) {
    const result = cli('first', 'check', ...scope, ...flags);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(database.db.prepare('SELECT course_code FROM courses WHERE id=?').get(course.id)?.course_code, course.courseId);
  assert.equal(cli('first', 'export', '--course', 'two').status, 0);
});

test('completed collection resume explains how to retry an interrupted export', t => {
  const { env, cli, config } = fixture(t);
  assert.equal(cli('first', 'check', ...scope).status, 0);
  const file = path.join(config.downloadDir, 'No term', course.courseId, '_course-data', 'grades.json');
  const previous = fs.readFileSync(file);
  const mock = `
    import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('grades.json')) throw new Error('Interrupted replacement');
      return rename(from, to);
    };
  ` + preload.replace('? 71 : 24', '? 88 : 24');
  const fail = spawnSync(process.execPath, ['--input-type=module', '-e', mock, 'cli', 'refresh', ...scope],
    { env: env('first'), encoding: 'utf8', timeout: 15000 });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /Interrupted replacement/);
  const db = new ArchiveDatabase(config.databasePath, { readOnly: true });
  try { assert.equal(db.db.prepare('SELECT score FROM grades').get()?.score, 88); }
  finally { db.close(); }
  const resumed = cli('first', 'refresh', '--resume', '2');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /nothing-to-resume/);
  assert.deepEqual(fs.readFileSync(file), previous);
  assert.equal(cli('first', 'export', ...scope).status, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /"score": 88/);
  assert.match(fail.stderr, /myab export/);
  assert.match(resumed.stderr, /myab export/);
});

test('retired folders stay reserved through moves, previews and returning visits', t => {
  const { cli, database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  const previous = { id: 'two', courseId: course.courseId };
  const publish = (courseId: string) => {
    database.upsertCourse({ ...previous, courseId });
    exportArchive(database, config, { courseIds: [previous.id] });
  };
  publish(previous.courseId);
  const receipts = path.join(config.downloadDir, '.myab-exports');
  for (const name of fs.readdirSync(receipts)) {
    if (name.startsWith('course-')) fs.unlinkSync(path.join(receipts, name));
  }
  const file = path.join(config.downloadDir, 'No term', previous.courseId, '_course-data', 'course.json');
  const original = fs.readFileSync(file);
  publish('EX3000');
  for (const flags of [['--dry-run'], []]) {
    const result = cli('first', 'download', ...scope, ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /conflicting export/);
  }
  assert.equal(database.db.prepare('SELECT count(*) n FROM courses').get()?.n, 1);
  assert.equal(database.db.prepare('SELECT count(*) n FROM sync_runs').get()?.n, 0);
  assert.deepEqual(fs.readFileSync(file), original);
  publish(previous.courseId);
  publish('EX3000');
  fs.writeFileSync(file, JSON.stringify(course));
  assert.throws(() => publish(previous.courseId), /edited/);
  fs.writeFileSync(file, original);
  publish(previous.courseId);
});

test('a download before first export reserves its folder even after a code change', async t => {
  const { database, config } = local(t);
  bindArchive(database.db, 'first', config.downloadDir);
  database.upsertCourse(course);
  let reads = 0;
  const download = (id: string, courseId: string) => downloadContentFile({
    database, downloadRoot: config.downloadDir, course: { id, courseId }, item: { id: 'file', title: 'private.txt' },
    session: { async getBinary() { reads++; return { contentType: 'text/plain', body: Buffer.from(id) }; } }
  });
  const original = await download(course.id, course.courseId);
  database.upsertCourse({ ...course, courseId: 'EX3000' });
  await assert.rejects(download('two', course.courseId.toLowerCase()), /conflicting export/);
  assert.equal(reads, 1);
  assert.equal(database.getFile('two', 'file'), null);
  assert.equal(fs.readFileSync(original.path, 'utf8'), course.id);
  assert.equal((await download(course.id, course.courseId)).path, original.path);
});

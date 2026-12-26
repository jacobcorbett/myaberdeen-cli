import { bindArchive } from '../src/ownership.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ArchiveDatabase } from '../src/database.ts';
import { isRecord } from '../src/io.ts';
import { exportArchive } from '../src/export.ts';

test('exportArchive creates private per-course datasets', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-export-'));
  const database = new ArchiveDatabase(path.join(root, 'archive.sqlite'));
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'student', path.join(root, 'downloads'));
  database.upsertCourse({ id: '_1_1', courseId: 'CS1000', name: 'Test Course', termId: '_t_1' }, 'Term 1');
  database.upsertAnnouncement('_1_1', { id: '_a_1', title: 'Welcome' });
  const config = { databasePath: path.join(root, 'archive.sqlite'), downloadDir: path.join(root, 'downloads') };
  const result = exportArchive(database, config);
  const announcements = path.join(root, 'downloads', 'Term 1', 'CS1000', '_course-data', 'announcements.json');
  assert.equal(result.courses, 1);
  const records: unknown = JSON.parse(fs.readFileSync(announcements, 'utf8'));
  assert.ok(Array.isArray(records) && isRecord(records[0]));
  assert.equal(records[0].title, 'Welcome');
  // Windows uses inherited ACLs rather than POSIX owner/group/other mode bits.
  if (process.platform !== 'win32') assert.equal(fs.statSync(announcements).mode & 0o777, 0o600);
});

test('scoped exports retain other index entries and preserve the archived JSON shape', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-index-'));
  const config = { databasePath: path.join(root, 'archive.sqlite'), downloadDir: path.join(root, 'downloads') };
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'student', config.downloadDir);
  database.upsertCourse({ id: 'first', courseId: 'EX1000' });
  database.upsertCourse({ id: 'second', courseId: 'EX2000' });
  const { directory } = exportArchive(database, config);
  const indexPath = path.join(directory, 'index.json');
  const readIndex = () => {
    const index: unknown = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.ok(isRecord(index) && Array.isArray(index.courses) && index.courses.every(isRecord));
    return index.courses;
  };
  const before = readIndex();
  database.upsertAnnouncement('first', { id: 'a', title: 'First update' });
  database.upsertAnnouncement('second', { id: 'b', title: 'Outside selection' });
  assert.equal(exportArchive(database, config, { courseIds: ['first'] }).courses, 1);
  const after = readIndex();
  assert.deepEqual(after.map(course => course.id), ['first', 'second']);
  assert.deepEqual(after[1], before[1]);
  assert.equal(after[0].term, null);
  assert.ok(isRecord(after[0].counts));
  assert.equal(after[0].counts.announcements, 1);
  const file = path.join(config.downloadDir, 'No term', 'EX1000', '_course-data', 'announcements.json');
  const announcements: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(announcements, [{ id: 'a', title: 'First update', _archive: { presence: 'unknown' } }]);
});

test('edited outputs, raw files and an unselected course sharing a path are protected on repeat exports', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-export-collision-'));
  const config = { databasePath: path.join(root, 'db.sqlite'), downloadDir: path.join(root, 'raw') };
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'user', config.downloadDir);
  const course = { id: 'course', courseId: 'EX1000' };
  database.upsertCourse(course);
  exportArchive(database, config);
  const file = path.join(config.downloadDir, 'No term', 'EX1000', '_course-data', 'grades.json');
  const original = fs.readFileSync(file);
  const refresh = (id = course.id) => exportArchive(database, config, { courseIds: [id] });
  database.upsertCourse({ ...course, id: 'other' });
  assert.throws(() => refresh('other'), /Conflicting course/);
  assert.throws(() => refresh(), /Conflicting course/);
  database.upsertCourse({ id: 'other', courseId: 'EX2000' });
  assert.deepEqual(fs.readFileSync(file), original);
  database.upsertGrade('course', { id: 'grade', userId: 'user', score: 72 });
  fs.writeFileSync(file, 'private');
  assert.throws(() => refresh(), /edited/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'private');
  fs.writeFileSync(file, original);
  refresh();
  const verified = fs.readFileSync(file, 'utf8');
  assert.match(verified, /72/);
  database.upsertFile({ courseId: 'other', contentId: 'raw', localPath: file, title: 'private', sourceUrl: '/file' });
  database.upsertGrade('course', { id: 'grade', userId: 'user', score: 10 });
  assert.throws(() => refresh(), /conflicting export/);
  assert.equal(fs.readFileSync(file, 'utf8'), verified);
});

test('existing unknown files inside a marked export root cannot be adopted', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-export-unknown-'));
  const config = { databasePath: path.join(root, 'db.sqlite'), downloadDir: path.join(root, 'raw') };
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'user', config.downloadDir);
  database.upsertCourse({ id: 'course', courseId: 'EX1000' });
  const destination = path.join(config.downloadDir, 'No term', 'EX1000', '_course-data', 'course.json');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, 'keep');
  assert.throws(() => exportArchive(database, config), /Unverified/);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(config.downloadDir, '_archive')), false);
});

test('fresh, stale and retained index destinations protect unselected courses', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-export-reserved-'));
  const config = { databasePath: path.join(root, 'db.sqlite'), downloadDir: path.join(root, 'raw') };
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'user', config.downloadDir);
  const put = (id: string, courseId: string) => database.upsertCourse({ id, courseId });
  const refresh = (id: string) => exportArchive(database, config, { courseIds: [id] });
  put('a', 'EX1000'); put('b', 'ex1000');
  assert.throws(() => refresh('a'), /Conflicting course/);
  put('b', 'EX2000');
  refresh('b');
  put('b', 'EX1000');
  assert.throws(() => refresh('a'), /Conflicting course/);
  put('b', 'EX3000'); put('a', 'EX2000');
  assert.throws(() => refresh('a'), /Conflicting course/);
  assert.equal(fs.existsSync(path.join(config.downloadDir, 'No term', 'EX1000')), false);
});

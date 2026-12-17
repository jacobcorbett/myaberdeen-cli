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

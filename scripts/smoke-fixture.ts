import { bindArchive } from '../src/ownership.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, request } from 'playwright-core';
import { ArchiveDatabase } from '../src/database.js';
import { storeRecording, viewerUrl } from '../src/panopto-data.js';

const databasePath = process.env.MYAB_DATABASE;
assert.ok(databasePath && !existsSync(databasePath), 'Smoke fixture requires a fresh database');
const db = new ArchiveDatabase(databasePath);
try {
  assert.equal(db.db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
  assert.ok(process.env.MYAB_DOWNLOAD_DIR);
  bindArchive(db.db, 'student', process.env.MYAB_DOWNLOAD_DIR);
  db.upsertCourse({ id: 'synthetic', courseId: 'CS1000_27', name: 'Synthetic course', isAvailable: true }, null);
  db.startRun();
  db.upsertContent('synthetic', null, { id: 'page', title: 'Synthetic page', body: 'Synthetic baseline wording' });
  const id = '11111111-1111-1111-1111-111111111111';
  storeRecording(db, 'synthetic', {
    id, url: viewerUrl(id), title: 'Synthetic recording', duration: 3,
    transcripts: { '1': { captions: [{ start: 0, duration: 3, text: 'Synthetic transcript' }] } }
  }, 'student');
} finally {
  db.close();
}
assert.equal(chromium.name(), 'chromium');
const context = await request.newContext();
await context.dispose();

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { safeFilename, fileRoute, sourceRoute, isBlackboardFile } from '../src/downloads.ts';
import { getAllPages, selectCourses } from '../src/api.ts';
import { ArchiveDatabase } from '../src/database.ts';

test('safeFilename removes path traversal and forbidden characters', () => {
  assert.equal(safeFilename('../Week 1: slides?.pptx'), 'Week 1- slides-.pptx');
  assert.equal(safeFilename('  .  '), 'untitled');
});

test('fileRoute safely encodes Blackboard identifiers', () => {
  assert.equal(fileRoute('_1 2_1', '_3/4_1'), '/ultra/courses/_1%202_1/outline/file/_3%2F4_1?courseId=_1%202_1');
});

test('sourceRoute prefers the canonical Blackboard file URL', () => {
  const item = { id: '_2_1', contentDetail: { 'resource/x-bb-file': { file: { permanentUrl: '/bbcswebdav/pid-2-dt-content-rid-3_1/xid-3_1' } } } };
  assert.equal(sourceRoute('_1_1', item), '/bbcswebdav/pid-2-dt-content-rid-3_1/xid-3_1');
});

test('file handler detection is conservative', () => {
  assert.equal(isBlackboardFile({ id: 'attachment', contentHandler: { id: 'resource/x-bb-file' } }), true);
  assert.equal(isBlackboardFile({ id: 'external', contentHandler: { id: 'resource/x-bb-lti-link' } }), false);
});

test('getAllPages follows offset pagination', async () => {
  const calls: string[] = [];
  const session = {
    async getJson(route: string) {
      calls.push(route);
      const offset = Number(new URL(route, 'https://x').searchParams.get('offset'));
      return { results: offset === 0 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }] };
    }
  };
  const output = await getAllPages(session, '/items?sort=name', { limit: 2 });
  assert.deepEqual(output.map(item => item.id), [1, 2, 3]);
  assert.equal(calls.length, 2);
});

test('course selection matches ID, code and name', () => {
  const memberships = [
    { course: { id: '_1_1', courseId: 'CS3524', name: 'Enterprise Security Architecture' } },
    { course: { id: '_2_1', courseId: 'LX1501', name: 'Spanish' } }
  ];
  assert.deepEqual(selectCourses(memberships, 'security').map(course => course.id), ['_1_1']);
  assert.deepEqual(selectCourses(memberships, 'LX1501').map(course => course.id), ['_2_1']);
});

test('archive database upserts durable records', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-test-'));
  const databasePath = path.join(directory, 'archive.sqlite');
  const database = new ArchiveDatabase(databasePath);
  database.upsertCourse({ id: '_1_1', courseId: 'CS3524', name: 'Course', termId: '_t_1' }, '2025/26');
  database.upsertContent('_1_1', 'ROOT', { id: '_c_1', title: 'Slides', contentHandler: { id: 'resource/x-bb-file' } });
  const status = database.status();
  assert.equal(status.counts.courses, 1);
  assert.equal(status.counts.content, 1);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('resume rejects a malformed stored selection and skips a completed scope before opening Chrome', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-resume-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    SystemRoot: process.env.SystemRoot, MYAB_STATE_DIR: root, MYAB_CONFIG: path.join(root, 'config.json'),
    MYAB_DATABASE: path.join(root, 'resume.sqlite'), MYAB_CHROME: path.join(root, 'no-browser'),
    MYAB_PROFILE_DIR: path.join(root, 'profile'), MYAB_DOWNLOAD_DIR: path.join(root, 'downloads')
  };
  const database = new ArchiveDatabase(env.MYAB_DATABASE);
  const invalid = database.startRun();
  database.db.prepare('UPDATE sync_runs SET scope_json=? WHERE id=?').run('["one",null]', invalid);
  database.finishRun(invalid, 'partial', 0);
  const complete = database.startRun();
  database.setScope(complete, [{ id: 'one' }], { downloadFiles: true, limitFiles: 1 });
  database.courseResult(complete, 'one', 'completed');
  database.finishRun(complete, 'completed', 1);
  database.close();
  const resume = (id: number) => spawnSync(process.execPath, ['src/cli.ts', 'refresh', '--resume', String(id), '--dry-run'],
    { env, encoding: 'utf8', timeout: 15000 });
  const rejected = resume(invalid);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Invalid saved course selection/);
  const skipped = resume(complete);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(JSON.parse(skipped.stdout), { status: 'nothing-to-resume' });
  assert.equal(fs.existsSync(env.MYAB_PROFILE_DIR), false);
  assert.equal(fs.existsSync(env.MYAB_DOWNLOAD_DIR), false);
});

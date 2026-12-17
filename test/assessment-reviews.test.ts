import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ArchiveDatabase } from '../src/database.ts';
import { errorCode } from '../src/io.ts';
import { syncArchive } from '../src/sync.ts';
import { getAssessmentReviews, renderAssessmentReviews, validateAnswers } from '../src/assessment-reviews.ts';
import { exportArchive } from '../src/export.ts';
import { mergeVault } from '../src/merge.ts';
import { parseArgs } from '../src/cli-options.ts';

const course = { id: 'course-a', courseId: 'CS1000_27', name: 'Synthetic test course' };
const content = { id: 'test', title: 'Example test', contentDetail: { 'resource/x-bb-asmt-test-link': { test: { assessment: { id: 'assessment', questionCount: 2 } } } } };
const grade = { id: 'grade', userId: 'user', pointsPossible: 2,
  gradebookColumn: { contentId: 'test', name: 'Example test' } };
const question = (i: number) => ({ id: `answer-${i}`, questionId: `question-${i}`, attemptId: 'attempt', givenAnswer: [true, false], order: [],
  isCorrectAnswersVisible: false, isScoreVisible: false, question: { id: `question-${i}`, questionType: 'multipleanswer', points: 1,
    questionText: { rawText: '<p>Which value is &lt; 3?</p>' }, answers: [{ answerText: { rawText: '<p>Two</p>' } }, { answerText: { rawText: 'Four' } }] } });
const structured = { ...question(1), givenAnswer: { pairs: [{ left: 'one', right: 'two' }] }, order: [1, 0],
  question: { id: 'question-1', questionType: 'matching', questionText: { displayText: '<p>Match these values</p>' } } };
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-test-reviews-'));
  const database = new ArchiveDatabase(path.join(dir, 'archive.sqlite'));
  t.after(() => { try { database.close(); } catch (error) { if (errorCode(error) !== 'ERR_INVALID_STATE') throw error; } fs.rmSync(dir, { recursive: true, force: true }); });
  const config = { baseUrl: 'https://example.test', downloadDir: path.join(dir, 'downloads'), databasePath: database.path, vaultRoot: path.join(dir, 'vault') };
  fs.mkdirSync(path.join(config.vaultRoot, 'Uni'), { recursive: true });
  let mode = 'complete';
  let attempts: Record<string, unknown> = { firstAttemptId: 'attempt', lastAttemptId: 'attempt' };
  const requests: string[] = [];
  const session = { getJson: async (route: string) => {
    requests.push(route);
    const url = new URL(route, config.baseUrl), p = url.pathname;
    if (p.endsWith('/users/me')) return { id: 'user' };
    if (p.endsWith('/memberships')) return { results: [{ course }] };
    if (p === '/learn/api/v1/courses/course-a') return course;
    if (p.endsWith('/contents/ROOT/children')) return { results: [content] };
    if (p.endsWith('/contents/test')) return content;
    if (p.endsWith('/gradebook/grades')) return { results: [{ ...grade, ...attempts }] };
    if (p.endsWith('/gradebook/attempts/attempt')) return { id: 'attempt', courseId: course.id,
      userId: mode === 'wrong-user' ? 'different' : 'user', status: mode === 'in-progress' ? 'IN_PROGRESS' : 'COMPLETED',
      ...(mode === 'restricted' ? { permissions: { viewAttempt: false } } : {}) };
    if (p.endsWith('/assessment/answers')) {
      if (mode === 'denied') throw Object.assign(new Error('Review denied'), { status: 403 });
      if (mode === 'malformed') return { error: 'not a collection' };
      if (mode === 'structured') return { results: [structured, question(2)] };
      // Two pages, including a short page with advertised continuation.
      if (mode === 'short') return { results: [question(1)] };
      return Number(url.searchParams.get('offset')) === 0 ? { results: [question(1)], paging: { count: 2, nextPage: 'next' } } : { results: [question(2)], paging: { count: 2 } };
    }
    return { results: [] };
  } };
  return { database, config, dir, requests, setMode: (value: string) => { mode = value; },
    setAttempts: (value: Record<string, unknown>) => { attempts = value; },
    run: () => syncArchive({ session, database, config, courseQuery: [course.id] }) };
}

test('sync captures paginated review questions once per referenced completed attempt; repeat is unchanged', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).status, 'completed');
  const reviews = getAssessmentReviews(f.database, [course.id]);
  assert.equal(reviews[0].questionCount, 2);
  assert.deepEqual(reviews[0].answers, [question(1), question(2)]);
  assert.equal(f.requests.filter(r => r.endsWith('/gradebook/attempts/attempt')).length, 1);
  assert.deepEqual(getAssessmentReviews(f.database, ['other-course']), []);
  const last = f.database.changes({ since: 0 }).at(-1);
  assert.ok(last);
  await f.run();
  assert.deepEqual(f.database.changes({ since: last.id }), []);
});

test('malformed attempt references keep the section partial and the previous review current without requesting attempts', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).status, 'completed');
  const before = getAssessmentReviews(f.database, [course.id]);
  assert.equal(before[0]._archive.presence, 'current');
  f.requests.length = 0;
  for (const attempts of [{ firstAttemptId: 123 }, { lastAttemptId: false }, { highestAttemptId: {} }, { lowestAttemptId: '' }, { firstAttemptId: '  ' }]) {
    f.setAttempts(attempts);
    const result = await f.run();
    assert.equal(result.status, 'partial');
    assert.equal(result.errors, 1);
    assert.equal(f.database.sections(course.id).find(s => s.section === 'assessment-reviews')?.status, 'partial');
    assert.deepEqual(getAssessmentReviews(f.database, [course.id]), before);
    assert.equal(f.requests.some(route => route.includes('/gradebook/attempts/')), false);
    assert.equal(f.database.changes().some(change => change.dataset === 'assessment_reviews' && change.kind === 'no-longer-visible'), false);
  }
  f.setAttempts({ firstAttemptId: null });
  assert.equal((await f.run()).status, 'completed');
  assert.equal(getAssessmentReviews(f.database, [course.id])[0]._archive.presence, 'historical');
});

test('a malformed attempt reference does not prevent a later valid reference being reviewed once', async t => {
  const f = fixture(t);
  f.setAttempts({ firstAttemptId: 123, lastAttemptId: 'attempt', highestAttemptId: 'attempt', lowestAttemptId: null });
  assert.equal((await f.run()).status, 'partial');
  assert.equal(f.requests.filter(route => route.endsWith('/gradebook/attempts/attempt')).length, 1);
  assert.deepEqual(getAssessmentReviews(f.database, [course.id])[0].answers, [question(1), question(2)]);
});

test('structured responses and display-only question text survive storage and rendering', async t => {
  const f = fixture(t);
  f.setMode('structured');
  assert.equal((await f.run()).status, 'completed');
  const reviews = getAssessmentReviews(f.database, [course.id]);
  assert.deepEqual(reviews[0].answers[0], structured);
  const rendered = renderAssessmentReviews(reviews);
  assert.match(rendered, /Match these values/);
  assert.match(rendered, /"pairs"/);
  assert.ok(rendered.includes('Answer order (as supplied): [1,0]'));
  assert.equal(rendered.match(/— selected/g)?.length, 1);
});

test('denied, malformed and incomplete review refreshes preserve the full previous snapshot and report partial', async t => {
  const f = fixture(t); await f.run();
  for (const mode of ['denied', 'malformed', 'short']) {
    f.setMode(mode);
    assert.equal((await f.run()).status, 'partial');
    const review = getAssessmentReviews(f.database, [course.id])[0];
    assert.equal(review.questionCount, 2);
    assert.equal(review._archive.presence, 'current');
    assert.equal(f.database.sections(course.id).find(s => s.section === 'assessment-reviews')?.status, 'partial');
  }
});

test('restricted and mismatched attempts never fetch answers or replace a completed review', async t => {
  const f = fixture(t);
  await f.run();
  const before = getAssessmentReviews(f.database, [course.id]);
  for (const mode of ['restricted', 'wrong-user']) {
    f.requests.length = 0;
    f.setMode(mode);
    assert.equal((await f.run()).status, 'partial');
    assert.equal(f.requests.some(route => route.includes('/assessment/answers')), false);
    assert.deepEqual(getAssessmentReviews(f.database, [course.id]), before);
  }
});

test('in-progress attempts are never opened for question review', async t => {
  const f = fixture(t); f.setMode('in-progress'); await f.run();
  assert.equal(f.requests.some(r => r.includes('/assessment/answers')), false);
  assert.deepEqual(getAssessmentReviews(f.database, [course.id]), []);
});

test('question identity/count validation rejects duplicates and mismatched attempts', () => {
  assert.throws(() => validateAnswers([question(1), question(1)], 'attempt', 2));
  assert.throws(() => validateAnswers([question(1)], 'other', 1));
  assert.throws(() => validateAnswers([question(1)], 'attempt', 2));
  const first = question(1);
  const missingOptions = { ...first, question: { ...first.question, answersCount: 3 } };
  assert.throws(() => validateAnswers([missingOptions], 'attempt', 1), /Incomplete answer options/);
  const { givenAnswer, ...missingResponse } = first;
  assert.throws(() => validateAnswers([missingResponse], 'attempt', 1), /Incomplete/);
});

test('private export and vault merge provide readable questions while retaining raw structure', async t => {
  const f = fixture(t); await f.run();
  exportArchive(f.database, f.config, { courseIds: [course.id] });
  const file = path.join(f.config.downloadDir, 'No term', course.courseId, '_course-data', 'assessment-reviews.json');
  const exported: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(exported, getAssessmentReviews(f.database, [course.id]));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const plan = mergeVault(f.database, f.config, { courseIds: [course.id], dryRun: true });
  assert.ok(plan.courses[0].notes.includes('Assessment-reviews.md'));
  mergeVault(f.database, f.config, { courseIds: [course.id], deduplicate: false });
  const note = path.join(plan.courses[0].directory, 'MyAberdeen', 'Assessment-reviews.md');
  assert.match(fs.readFileSync(note, 'utf8'), /Question 2/);
  const rendered = renderAssessmentReviews(getAssessmentReviews(f.database, [course.id]));
  assert.match(rendered, /Correct answers: not released/);
  assert.match(rendered, /Two/);
  assert.doesNotMatch(rendered, /<p>/);
});

test('v3 migration backs up the database and old read-only archives remain readable', t => {
  const f = fixture(t), filename = f.database.path;
  f.database.db.exec('DROP TABLE assessment_reviews; PRAGMA user_version=3'); f.database.close();
  const old = new ArchiveDatabase(filename, { readOnly: true });
  assert.deepEqual(getAssessmentReviews(old, [course.id]), []); old.close();
  const migrated = new ArchiveDatabase(filename);
  assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, 6);
  assert.ok(migrated.backupPath);
  const backup = new DatabaseSync(migrated.backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 3); backup.close(); migrated.close();
});

test('offline review command requires explicit scope and only supports JSON/text', () => {
  assert.throws(() => parseArgs(['test-reviews']));
  assert.throws(() => parseArgs(['test-reviews', '--course', 'CS1000', '--format', 'vtt']));
  assert.equal(parseArgs(['test-reviews', '--course', 'CS1000', '--format', 'text']).command, 'test-reviews');
});

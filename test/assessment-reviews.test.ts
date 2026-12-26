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
  const assessment = { id: 'assessment', questionCount: 2 as unknown };
  let answers: unknown[] | undefined;
  let attempts: Record<string, unknown> = { firstAttemptId: 'attempt', lastAttemptId: 'attempt' };
  const requests: string[] = [];
  const session = { getJson: async (route: string) => {
    requests.push(route);
    const url = new URL(route, config.baseUrl), p = url.pathname;
    if (p.endsWith('/users/me')) return { id: 'user' };
    if (p.endsWith('/memberships')) return { results: [{ course }] };
    if (p === '/learn/api/v1/courses/course-a') return course;
    if (p.endsWith('/contents/ROOT/children')) return { results: [content] };
    if (p.endsWith('/contents/test')) return { ...content, contentDetail: { 'resource/x-bb-asmt-test-link': { test: { assessment } } } };
    if (p.endsWith('/gradebook/grades')) return { results: [{ ...grade, ...attempts }] };
    if (p.endsWith('/gradebook/attempts/attempt')) return { id: 'attempt', courseId: course.id,
      ...(mode === 'failed-attempt' ? { error: 'Unavailable' } : {}),
      userId: mode === 'wrong-user' ? 'different' : 'user', status: mode === 'in-progress' ? 'IN_PROGRESS' : 'COMPLETED',
      ...(mode === 'restricted' ? { permissions: { viewAttempt: false } } : {}) };
    if (p.endsWith('/assessment/answers')) {
      if (answers) return { results: answers };
      if (mode === 'denied') throw Object.assign(new Error('Review denied'), { status: 403 });
      if (mode === 'malformed') return { error: 'not a collection' };
      if (mode === 'structured') return { results: [structured, question(2)] };
      // Two pages, including a short page with advertised continuation.
      if (mode === 'lost-total') return url.searchParams.get('offset') === '0'
        ? { results: [question(1)], totalCount: 3 } : { results: [question(2)] };
      if (mode === 'short') return { results: [question(1)] };
      return Number(url.searchParams.get('offset')) === 0 ? { results: [question(1)], paging: { count: 2, nextPage: 'next' } } : { results: [question(2)], paging: { count: 2 } };
    }
    return { results: [] };
  } };
  return { database, config, dir, requests, setMode: (value: string) => { mode = value; },
    review: (count: unknown, items: unknown[]) => { assessment.questionCount = count; answers = items; },
    setAttempts: (value: Record<string, unknown>) => { attempts = value; },
    run: (deep = false) => syncArchive({ session, database, config, courseQuery: [course.id], deep }) };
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

test('conflicting grade and embedded column owners stop the batch before any column requests', async t => {
  const f = fixture(t);
  f.setAttempts({ firstAttemptId: 'attempt', score: 19 });
  assert.equal((await f.run()).status, 'completed');
  const snapshot = () => [
    f.database.db.prepare('SELECT * FROM grades').all(),
    f.database.db.prepare("SELECT * FROM record_state WHERE dataset='grades'").all(),
    f.database.db.prepare("SELECT * FROM archive_changes WHERE dataset='grades'").all(),
    getAssessmentReviews(f.database)
  ];
  const before = snapshot();
  for (const conflict of [{ userId: 'other' }, { courseId: 'other' }, { gradebookColumn: { courseId: 'other' } }, { column: { userId: 'other' } },
    { grade: { score: 2, userId: 'other' }, score: undefined }, { displayGrade: { courseId: 'other', score: 2 }, score: undefined }]) {
    f.requests.length = 0;
    f.setAttempts({ score: 0, columnUrl: '/column', ...conflict });
    assert.equal((await f.run()).status, 'partial');
    assert.deepEqual(snapshot(), before);
    assert.equal(f.requests.includes('/column'), false);
  }
  f.setAttempts({ firstAttemptId: 'attempt', courseId: course.id, score: 0 });
  assert.equal((await f.run()).status, 'completed');
  assert.equal(f.database.db.prepare('SELECT score FROM grades').get()?.score, 0);
});

test('completed reviews retain questions, options and responses on incomplete or conflicting refresh', async t => {
  const f = fixture(t);
  const first = question(1), second = question(2);
  const options = (answersCount: unknown, ...ids: string[]) => ({ ...first,
    question: { ...first.question, answersCount, answers: ids.map(id => ({ id })) } });
  const full = options(2, 'a', 'b');
  f.review(2, [full, second]);
  assert.equal((await f.run()).status, 'completed');
  const before = getAssessmentReviews(f.database);
  for (const [count, answers] of [
    ['2', [full]], [undefined, [full]], [undefined, [full, question(3)]],
    [2, [options('2', 'a'), second]], [2, [options(2, 'a', 'a'), second]],
    [2, [options(undefined, 'a'), second]], [2, [options(null, 'a', 'c'), second]],
    [2, [{ ...full, userId: 'other' }, second]], [2, [{ ...full, courseId: 'wrong' }, second]],
    [2, [{ ...full, givenAnswer: { userId: 'other' } }, second]]
  ] as const) {
    f.review(count, [...answers]);
    assert.equal((await f.run(true)).status, 'partial');
    assert.deepEqual(getAssessmentReviews(f.database), before);
  }
  f.review(undefined, [options(undefined, 'b', 'a'), second]);
  assert.equal((await f.run(true)).status, 'completed');
});

test('failed review records and malformed options never replace completed answers', async t => {
  const f = fixture(t);
  const first = question(1), second = question(2);
  const choices = first.question.answers.map((option, id) => ({ ...option, id }));
  const full = { ...first, givenAnswer: [3], question: { ...first.question, answersCount: 2, answers: choices } };
  f.review(2, [full, second]);
  assert.equal((await f.run()).status, 'completed');
  const before = getAssessmentReviews(f.database);
  const error = 'temporarily unavailable';
  f.setMode('failed-attempt');
  f.requests.length = 0;
  assert.equal((await f.run()).status, 'partial');
  assert.ok(!f.requests.some(route => route.includes('/assessment/answers')));
  f.setMode('complete');
  for (const answer of [
    { ...full, error, givenAnswer: null },
    { ...full, givenAnswer: { error } },
    { ...full, givenAnswer: [{ error }] },
    { ...full, question: { ...full.question, error } },
    { ...full, question: { ...full.question, questionText: { ...first.question.questionText, error } } },
    { ...full, question: { ...first.question, answers: { error } } },
    { ...full, question: { ...full.question, answers: [null, null] } },
    { ...full, question: { ...full.question, answers: [choices[0], { answerText: { error } }] } },
    { ...full, question: { ...full.question, answers: [choices[0], { ...choices[1], error }] } },
    { ...full, question: { ...full.question, answers: [choices[0], 'invalid'] } }
  ]) {
    f.review(2, [answer, second]);
    assert.equal((await f.run()).status, 'partial');
    assert.equal(f.database.sections(course.id).find(s => s.section === 'assessment-reviews')?.status, 'partial');
    assert.deepEqual(getAssessmentReviews(f.database), before);
  }
  const revised = { ...first, error: null, givenAnswer: null, question: { ...first.question, answersCount: 2 } };
  f.review(2, [revised, second]);
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(getAssessmentReviews(f.database)[0].answers, [revised, second]);
});

test('older reviews with unavailable options remain readable and can be refreshed', async t => {
  const f = fixture(t);
  await f.run();
  const first = question(1);
  const legacy = { ...first, error: 'unavailable', givenAnswer: null, question: { ...first.question, answers: [null, null] } };
  f.database.db.prepare("UPDATE assessment_reviews SET json=json_set(json,'$.answers[0]',json(?))").run(JSON.stringify(legacy));
  assert.deepEqual(getAssessmentReviews(f.database)[0].answers[0], legacy);
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(getAssessmentReviews(f.database)[0].answers[0], first);
});

test('malformed attempt references cannot retire a review when the test link disappears', async t => {
  const f = fixture(t);
  await f.run();
  const before = getAssessmentReviews(f.database);
  f.requests.length = 0;
  for (const firstAttemptId of [27, 'a\ud800', '  ']) {
    f.setAttempts({ firstAttemptId, gradebookColumn: null });
    assert.equal((await f.run()).status, 'partial');
    assert.deepEqual(getAssessmentReviews(f.database), before);
  }
  assert.equal(f.requests.some(route => route.includes('/gradebook/attempts/')), false);
  f.setAttempts({ firstAttemptId: null, gradebookColumn: null });
  assert.equal((await f.run()).status, 'completed');
  assert.equal(getAssessmentReviews(f.database)[0]._archive.presence, 'historical');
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
  for (const mode of ['denied', 'malformed', 'short', 'lost-total']) {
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

test('a referenced completed review stays current if its test link or completion status disappears', async t => {
  const f = fixture(t);
  await f.run();
  const before = getAssessmentReviews(f.database);
  const previous = f.database.db.prepare('SELECT * FROM grades').all();
  for (const gradebookColumn of [{}, [], { contentId: 123 }]) {
    f.setAttempts({ firstAttemptId: 'attempt', gradebookColumn });
    assert.equal((await f.run()).status, 'partial');
    assert.deepEqual(f.database.db.prepare('SELECT * FROM grades').all(), previous);
  }
  assert.deepEqual(getAssessmentReviews(f.database), before);
  f.setAttempts({ firstAttemptId: 'attempt' });
  f.setMode('in-progress');
  assert.equal((await f.run()).status, 'partial');
  assert.deepEqual(getAssessmentReviews(f.database), before);
  f.setMode('complete');
  assert.equal((await f.run()).status, 'completed');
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

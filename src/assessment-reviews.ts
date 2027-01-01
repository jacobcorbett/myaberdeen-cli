import { checkReviewIdentity } from './ownership.ts';
import { checkBlackboardResponse, getAllPages, hasId } from './api.ts';
import { checkedRow, parseObject, schemaVersion } from './archive-state.ts';
import type { Provenance } from './archive-state.ts';
import { AuthenticationRequiredError } from './browser.ts';
import type { ArchiveDatabase } from './database.ts';
import { isRecord, throwIfAborted, safeMessage } from './io.ts';
import type { Course, JsonReader, Progress } from './types.ts';
import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

interface ReviewSync {
  database: Pick<ArchiveDatabase, 'db' | 'getContent' | 'observe' | 'recordSyncError'>;
  course: Pick<Course, 'id'>;
  userId: string;
  session: JsonReader;
  runId: number;
  signal?: AbortSignal;
  onProgress?: Progress;
}

export interface ReviewAnswer extends Record<string, unknown> {
  id: string;
  attemptId: string;
  questionId: string;
  givenAnswer: unknown;
  question: Record<string, unknown> & {
    id: string;
    questionText: Record<string, unknown>;
  };
}

export interface AssessmentReview extends Record<string, unknown> {
  id: string;
  courseId: string;
  title: string;
  questionCount: number;
  attempt: Record<string, unknown>;
  answers: ReviewAnswer[];
  archivedAt?: string;
  _archive?: Provenance;
}

export function migrateAssessmentReviews(archive: Pick<ArchiveDatabase, 'db'>) {
  if (schemaVersion(archive.db) >= 4) return;
  archive.db.exec('BEGIN IMMEDIATE');
  try {
    archive.db.exec(`
    CREATE TABLE IF NOT EXISTS assessment_reviews (
      course_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
      synced_at TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(course_id,id));
    PRAGMA user_version=4; COMMIT;`);
  } catch (error) { archive.db.exec('ROLLBACK'); throw error; }
}

export function getAssessmentReviews(database: Pick<ArchiveDatabase, 'db' | 'provenance'>, courseIds?: readonly string[] | null) {
  if (!database.db.prepare("SELECT 1 FROM sqlite_master WHERE name='assessment_reviews'").get()) return [];
  return database.db.prepare('SELECT * FROM assessment_reviews ORDER BY course_id,id').all()
    .filter(row => !courseIds || courseIds.includes(checkedRow(row, { course_id: 'text' }).course_id))
    .map(row => {
      const { json, synced_at } = checkedRow(row, { json: 'text', synced_at: 'text' });
      const data = parseObject(json);
      const { id, title, courseId, questionCount } = checkedRow(data, { id: 'text', title: 'text', courseId: 'text', questionCount: 'number' });
      const { attempt, answers } = data;
      if (!isRecord(attempt) || !Array.isArray(answers)) throw new Error('Invalid archived assessment review.');
      validateAnswers(answers, id, questionCount);
      return { ...data, id, title, courseId, questionCount, attempt, answers, archivedAt: synced_at,
        _archive: database.provenance('assessment_reviews', row) } satisfies AssessmentReview;
    });
}

export function storeAssessmentReview(database: Pick<ArchiveDatabase, 'db' | 'observe'>, courseId: string, review: AssessmentReview) {
  const { archivedAt, _archive, ...data } = review;
  database.db.prepare(`INSERT INTO assessment_reviews VALUES(?,?,?,?,?)
    ON CONFLICT(course_id,id) DO UPDATE SET title=excluded.title,synced_at=excluded.synced_at,json=excluded.json`)
    .run(courseId, data.id, data.title, new Date().toISOString(), JSON.stringify(data));
  database.observe('assessment_reviews', courseId, data.id, data, { title: data.title });
}

// Only follow existing gradebook references. Never create/start an attempt or
// request the instructor question bank. Answers contain the permitted review.
export async function syncAssessmentReviews(ctx: ReviewSync) {
  const { database, course, session, runId, signal, onProgress = () => {} } = ctx;
  const seen = new Set<string>(), referenced = new Set<string>();
  const keys = ['firstAttemptId', 'lastAttemptId', 'highestAttemptId', 'lowestAttemptId'];
  const grades = database.db.prepare(`SELECT g.* FROM grades g JOIN record_state r
    ON r.dataset='grades' AND r.course_id=g.course_id AND r.record_id=g.id
    WHERE g.course_id=? AND r.last_seen_run=?`).all(course.id, runId);
  for (const record of grades) {
    const row = checkedRow(record, { json: 'text', title: 'text?' });
    const grade = parseObject(row.json), column = grade.gradebookColumn;
    const attempts: string[] = [];
    for (const key of keys) {
      const id = grade[key];
      if (id == null) continue;
      if (typeof id !== 'string' || !id.trim() || !id.isWellFormed()) {
        throwIfAborted(signal);
        const message = `Invalid gradebook ${key}; assessment review coverage is incomplete.`;
        database.recordSyncError(runId, course.id, 'assessment-reviews', new Error(message));
        onProgress(message);
        continue;
      }
      attempts.push(id);
      if (!seen.has(id)) referenced.add(id);
    }
    if (!isRecord(column) || typeof column.contentId !== 'string' || !column.contentId) continue;
    const content = database.getContent(course.id, column.contentId);
    if (!content || !isRecord(content.contentDetail)) continue;
    const link = content.contentDetail['resource/x-bb-asmt-test-link'];
    if (!isRecord(link) || !isRecord(link.test)) continue;
    const assessment = isRecord(link.test.assessment) ? link.test.assessment : undefined;
    const title = row.title || (typeof content.title === 'string' ? content.title : '');
    for (const id of attempts) {
      if (seen.has(id)) continue;
      seen.add(id);
      throwIfAborted(signal);
      try {
        const base = `/learn/api/v1/courses/${encodeURIComponent(course.id)}/gradebook/attempts/${encodeURIComponent(id)}`;
        const attempt = await session.getJson(base);
        if (!hasId(attempt) || attempt.id !== id || attempt.courseId !== course.id || attempt.userId !== ctx.userId) throw new Error('Unexpected assessment attempt identity.');
        checkBlackboardResponse(attempt);
        if (attempt.status !== 'COMPLETED') continue;
        if (isRecord(attempt.permissions) && attempt.permissions.viewAttempt === false) throw new Error('Blackboard does not permit reviewing this attempt.');
        const answers = await getAllPages(session, `${base}/assessment/answers`, { signal });
        validateAnswers(answers, id, assessment?.questionCount);
        checkReviewIdentity({ attempt, answers }, course.id, ctx.userId);
        checkCoverage(database, course.id, id, answers, assessment?.questionCount);
        storeAssessmentReview(database, course.id, { id, courseId: course.id, title: title || id,
          contentId: column.contentId, assessmentId: assessment?.id || null,
          expectedQuestionCount: assessment?.questionCount ?? null,
          questionCount: answers.length, coverage: 'gradebook-referenced-completed-attempt', attempt, answers });
        onProgress(`Archived test review: ${row.title || id} (${answers.length} questions)`);
      } catch (error) {
        throwIfAborted(signal);
        referenced.delete(id);
        if (error instanceof AuthenticationRequiredError) throw error;
        database.recordSyncError(runId, course.id, 'assessment-reviews', new Error(`${id}: ${safeMessage(error)}`));
        onProgress(`Could not archive test review ${id}: ${safeMessage(error)}`);
      }
    }
  }
  if (referenced.size) {
    const current = database.db.prepare(`SELECT record_id FROM record_state WHERE dataset='assessment_reviews'
      AND course_id=? AND presence='current' AND last_seen_run IS NOT ?`).all(course.id, runId);
    if (current.some(row => referenced.has(checkedRow(row, { record_id: 'text' }).record_id))) {
      throw new Error('A previously completed review is still referenced but could not be verified.');
    }
  }
}

function checkCount(value: unknown) {
  if (value != null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('Invalid review count. Previous archive retained.');
  }
}

function optionIds(options: unknown[]) {
  const ids = new Set<string | number>();
  for (const option of options) {
    if (!isRecord(option) || option.id == null) continue;
    if ((typeof option.id !== 'string' && typeof option.id !== 'number') || ids.has(option.id)) {
      throw new Error('Invalid or duplicate answer option. Previous archive retained.');
    }
    ids.add(option.id);
  }
  return ids;
}

function checkCoverage(database: ReviewSync['database'], courseId: string, id: string, answers: ReviewAnswer[], count: unknown) {
  checkCount(count);
  const row = database.db.prepare('SELECT json FROM assessment_reviews WHERE course_id=? AND id=?').get(courseId, id);
  const previous = row ? parseObject(checkedRow(row, { json: 'text' }).json).answers : [];
  if (!Array.isArray(previous)) throw new Error('Invalid archived assessment review.');
  const current = new Map(answers.map(answer => [answer.questionId, answer.question]));
  for (const answer of answers) {
    const { question, givenAnswer } = answer;
    checkBlackboardResponse(answer, question, question.questionText);
    for (const response of Array.isArray(givenAnswer) ? givenAnswer : [givenAnswer]) checkBlackboardResponse(response);
    checkCount(question.answersCount);
    if (question.answers != null) {
      if (!Array.isArray(question.answers)) throw new Error('Invalid answer options. Previous archive retained.');
      for (const option of question.answers) {
        if (!isRecord(option)) throw new Error('Invalid answer option. Previous archive retained.');
        checkBlackboardResponse(option, option.answerText);
      }
      optionIds(question.answers);
    }
  }
  for (const prior of previous) {
    if (!isRecord(prior) || typeof prior.questionId !== 'string' || !isRecord(prior.question)) throw new Error('Invalid previous question.');
    const question = current.get(prior.questionId);
    if (!question && count == null) throw new Error('Missing previous question. Previous archive retained.');
    if (!question || question.answersCount != null || !Array.isArray(prior.question.answers)) continue;
    const options: unknown[] = Array.isArray(question.answers) ? question.answers : [];
    const ids = optionIds(options);
    if (options.length < prior.question.answers.length || [...optionIds(prior.question.answers)].some(key => !ids.has(key))) {
      throw new Error('Missing previous answer options. Previous archive retained.');
    }
  }
}

export function validateAnswers(answers: unknown[], attemptId: string, expectedCount?: unknown): asserts answers is ReviewAnswer[] {
  const ids = new Set<string>(), questions = new Set<string>();
  for (const answer of answers) {
    if (!hasId(answer) || ids.has(answer.id) || answer.attemptId !== attemptId || typeof answer.questionId !== 'string' ||
        !answer.questionId || questions.has(answer.questionId) || !hasId(answer.question) || answer.question.id !== answer.questionId ||
        !Object.hasOwn(answer, 'givenAnswer') || !isRecord(answer.question.questionText) ||
        typeof (answer.question.questionText.rawText ?? answer.question.questionText.displayText) !== 'string') {
      throw new Error('Incomplete or inconsistent question review; previous archive retained.');
    }
    const q = answer.question;
    if (Number.isSafeInteger(q.answersCount) && (!Array.isArray(q.answers) || q.answers.length !== q.answersCount)) {
      throw new Error('Incomplete answer options; previous archive retained.');
    }
    ids.add(answer.id); questions.add(answer.questionId);
  }
  if (Number.isSafeInteger(expectedCount) && answers.length !== expectedCount) throw new Error(`Expected ${expectedCount} questions, received ${answers.length}; previous archive retained.`);
  if (!answers.length) throw new Error('No question review returned; previous archive retained.');
}

function text(value: unknown) {
  const html = isRecord(value) ? value.rawText ?? value.displayText : value;
  if (typeof html !== 'string') return '';
  const walk = (node: DefaultTreeAdapterTypes.Node): string => {
    if ('value' in node) return node.value;
    if (!('childNodes' in node)) return '';
    const tag = 'tagName' in node ? node.tagName : '';
    return ['script', 'style'].includes(tag) ? '' :
      (tag === 'br' ? '\n' : '') + node.childNodes.map(walk).join('') + (['p', 'div', 'li'].includes(tag) ? '\n' : '');
  };
  return walk(parseFragment(html)).replace(/\u00a0/g, ' ').trim().replace(/[\\`*_{}[\]()#!|<>]/g, '\\$&');
}
export function renderAssessmentReviews(reviews: readonly AssessmentReview[]) {
  return ['# Completed test reviews', '',
    'Only completed attempts referenced by the gradebook are included. Blackboard controls which answers, scores and feedback are visible. Original HTML and structured responses are retained in the JSON export; embedded media is not downloaded.', '',
    ...reviews.flatMap(review => [`## ${text(review.title)}`, '', `Attempt: ${review.id}. Questions: ${review.questionCount}. Archived: ${review.archivedAt || 'this sync'}. Visibility: ${review._archive?.presence || 'unknown'}.`, '',
      ...review.answers.flatMap((answer, index) => {
        const q = answer.question;
        const lines = [`### Question ${index + 1}`, '', text(q.questionText), '', `Type: ${q.questionType}. Possible points: ${q.points ?? 'not supplied'}.`, ''];
        const options: unknown[] = Array.isArray(q.answers) ? q.answers : [];
        const selected = Array.isArray(answer.givenAnswer) && answer.givenAnswer.length === options.length &&
          answer.givenAnswer.every(value => typeof value === 'boolean') ? answer.givenAnswer : [];
        for (const [i, option] of options.entries()) {
          const label = isRecord(option) ? text(option.answerText) : '';
          lines.push(`${i + 1}. ${label}${selected[i] ? ' — selected' : ''}`);
        }
        const response = (JSON.stringify(answer.givenAnswer) ?? 'not supplied').replace(/[\\`*_{}[\]()#!|<>]/g, '\\$&');
        lines.push('', `Your response (original structured value): ${response}`, '',
          `Answer order (as supplied): ${JSON.stringify(answer.order ?? [])}`, '',
          `Correct answers: ${answer.isCorrectAnswersVisible ? 'released; see original JSON' : 'not released'}. Per-question score: ${answer.isScoreVisible ? 'released; see original JSON' : 'not released'}.`, '');
        if (answer.isFeedbackVisible && answer.feedback) lines.push(`Feedback: ${text(answer.feedback)}`, '');
        return lines;
      })]), ''].join('\n');
}

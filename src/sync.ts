import { randomUUID } from 'node:crypto';
import { type ArchiveDatabase, columnIdentity, hasColumnTitle, mergeColumns, numericScore, scheduleId } from './database.ts';
import type { BinaryReader, Config, Course, JsonReader, Progress, RunOutcome, Section } from './types.ts';
import type { ContentItem } from './downloads.ts';
import { checkedRow, parseContent } from './archive-state.ts';
import { clean } from './terminal.ts';
import { bindArchive, checkDestination, checkGradeIdentity, checkStudentRecord, inspectOwner } from './ownership.ts';
import { type CourseQuery, checkBlackboardResponse, reportedFailure, pageMetadata, currentUser, hasId, normaliseCourse, getAllPages, getAccountOverview, courseFromMembership, courseCode, selectCourseIds, selectCourses, normaliseAvailability } from './api.ts';
import { contentHandler, isVideo, isBlackboardFile, downloadContentFile, embeddedFiles } from './downloads.ts';
import type { BlackboardSession } from './browser.ts';
import { AuthenticationRequiredError } from './browser.ts';
import { baseCourseCode, liveDestination, type DirectoryCourse, type PathConfig } from './course-paths.ts';
import { planExport } from './export.ts';
import { syncRoster } from './roster.ts';
import { syncAssessmentReviews } from './assessment-reviews.ts';
import { isRecord, fingerprint, throwIfAborted, safeMessage } from './io.ts';

type SyncSession = JsonReader & Partial<BinaryReader & Pick<BlackboardSession, 'stats'>>;

export interface SyncOptions {
  session: SyncSession;
  database: ArchiveDatabase;
  config: PathConfig & Pick<Config, 'downloadDir' | 'deepCheckHours'> & Partial<Pick<Config, 'baseUrl'>>;
  courseQuery?: CourseQuery;
  selectedIds?: readonly string[] | null;
  resumeFrom?: number;
  limitCourses?: number;
  limitFiles?: number;
  downloadFiles?: boolean;
  includeVideos?: boolean;
  deep?: boolean;
  roster?: boolean;
  signal?: AbortSignal;
  onProgress?: Progress;
}

interface SyncContext extends Pick<SyncOptions, 'database' | 'session' | 'config' | 'signal'> {
  course: Course;
  runId: number;
  deep: boolean;
}

function canDownload(session: SyncSession): session is SyncSession & BinaryReader {
  return typeof session.getBinary === 'function';
}

function verifiedSession(session: SyncSession, expected: string, signal?: AbortSignal): SyncSession {
  const verify = async () => {
    throwIfAborted(signal);
    try {
      if ((await currentUser(session)).id === expected) return;
    } catch {
      throwIfAborted(signal);
      throw new AuthenticationRequiredError('Cannot verify the Blackboard account. Sign in again.');
    }
    throw new AuthenticationRequiredError('Blackboard account changed. Sign in again.');
  };
  const read = async <T>(request: Promise<T>) => {
    let result: T;
    try { result = await request; }
    catch (error) {
      fatal(error, signal);
      await verify();
      throw error;
    }
    await verify();
    return result;
  };
  const checked: SyncSession = {
    stats: session.stats,
    getJson: route => read(session.getJson(route))
  };
  if (canDownload(session)) checked.getBinary = (route, validators) => read(session.getBinary(route, validators));
  return checked;
}

function fileCandidate(json: string, contentId: string) {
  try {
    const item = parseContent(json);
    return item.id === contentId ? item : null;
  } catch { return null; }
}

function statusOf(error: unknown) {
  return isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
}

export async function syncArchive({ session, database: source, confirmLegacy, config, courseQuery, selectedIds, resumeFrom, limitCourses, limitFiles, downloadFiles = false, includeVideos = false, deep = false, roster = false, signal, onProgress: report = () => {} }: Omit<SyncOptions, 'database'> & {
  database: ArchiveDatabase | ((id: string, proposed: string, destinations: DirectoryCourse[]) => ArchiveDatabase);
  confirmLegacy?: boolean;
}) {
  if (resumeFrom !== undefined && typeof source !== 'function') {
    const { ids } = source.resumeSelection(resumeFrom);
    const remaining = new Set(ids);
    if (courseQuery || !ids.length || (selectedIds && (!selectedIds.length || selectedIds.some(id => !remaining.has(id))))) {
      throw new Error('Resume requires a nonempty subset of the remaining saved course selection.');
    }
    selectedIds = selectedIds ? [...selectedIds] : ids;
  }
  const onProgress: Progress = message => report(safeMessage(clean(message)));
  const sections: Section[] = ['content', 'announcements', 'grades', 'schedule', 'messages', 'discussions', 'assessment-reviews'];
  if (roster) sections.push('roster');
  const { user, memberships, terms } = await getAccountOverview(session);
  const termNames = new Map(terms.map(term => [term.id, term.name || term.id]));
  const accountCourses = memberships.map(courseFromMembership).filter(course => course !== null);
  let courses = selectedIds ? selectCourseIds(accountCourses, selectedIds) : selectCourses(accountCourses, courseQuery);
  if (limitCourses) courses = courses.slice(0, limitCourses);
  if (!courses.length) throw new Error('No courses match this selection.');
  if ((await currentUser(session)).id !== user.id) throw new Error('Blackboard account changed during selection. Sign in again.');
  throwIfAborted(signal);
  const proposed = randomUUID();
  const destinations = courses.map(course => liveDestination(course, course.termId ? termNames.get(course.termId) : null));
  const database = typeof source === 'function' ? source(user.id, proposed, destinations) : source;
  if (typeof source !== 'function') checkDestination(config.downloadDir, inspectOwner(database.db, user.id, confirmLegacy));
  const { checkCourse } = planExport(database, config, undefined, destinations);
  bindArchive(database.db, user.id, config.downloadDir, confirmLegacy, proposed);
  session = verifiedSession(session, user.id, signal);
  database.recoverInterruptedRuns(resumeFrom);
  const runId = database.startRun();
  const stats = { courses: 0, selected: 0, inaccessible: 0, downloaded: 0, notModified: 0, unchanged: 0, deferredFiles: 0 };
  let reused = 0;
  try {
    if (downloadFiles && limitFiles && !resumeFrom) {
      const lastAttempts = new Map(database.db.prepare('SELECT course_id,MAX(run_id) last_run FROM file_checks GROUP BY course_id').all().map(row => {
        const { course_id, last_run } = checkedRow(row, { course_id: 'text', last_run: 'number' });
        return [course_id, last_run];
      }));
      courses.sort((a, b) => (lastAttempts.get(a.id) || 0) - (lastAttempts.get(b.id) || 0));
    }
    stats.selected = courses.length;
    database.setScope(runId, courses, { downloadFiles, includeVideos, deep, roster, limitFiles: limitFiles || null });
    const budget = { remaining: limitFiles ?? Infinity };
    for (const [index, membership] of courses.entries()) {
      throwIfAborted(signal);
      onProgress(`Course ${index + 1}/${courses.length} · ${courseCode(membership)} · Checking metadata`);
      const before = errorCount(database, runId);
      let course: Course;
      try {
        const detail = normaliseCourse(await session.getJson(`/learn/api/v1/courses/${encodeURIComponent(membership.id)}`));
        if (!detail || detail.id !== membership.id) throw new Error('Unexpected Blackboard course detail.');
        course = detail;
      }
      catch (error) {
        fatal(error, signal);
        if (!database.db.prepare('SELECT 1 FROM courses WHERE id=?').get(membership.id)) {
          checkCourse(liveDestination(membership, membership.termId ? termNames.get(membership.termId) : null));
          database.upsertCourse(membership, membership.termId ? termNames.get(membership.termId) : null);
        }
        database.recordSyncError(runId, membership.id, 'course', error);
        const status = statusOf(error);
        const unavailable = status === 403 || status === 404;
        database.courseResult(runId, membership.id, unavailable ? 'inaccessible' : 'partial');
        if (unavailable) stats.inaccessible++;
        for (const section of sections) database.finishSection(runId, membership.id, section, unavailable ? 'unavailable' : 'partial');
        continue;
      }
      const termName = (course.termId && termNames.get(course.termId)) || null;
      checkCourse(liveDestination(course, termName));
      database.upsertCourse(course, termName);
      if (normaliseAvailability(course) === 0) {
        database.recordSyncError(runId, course.id, 'course', new Error('Course is marked unavailable by Blackboard.'));
        for (const section of sections) database.finishSection(runId, course.id, section, 'unavailable');
        database.courseResult(runId, course.id, 'inaccessible'); stats.inaccessible++;
        continue;
      }
      const context = { session, database, config, course, termName, runId, deep, signal };
      if (roster) await section(context, 'roster', () => syncRoster(context));
      const content = await section(context, 'content', () => syncContent(context)) ?? { forums: [] };
      await section(context, 'announcements', async () => {
        const items = await pages(context, `/announcements?sort=startDateRestriction(desc)`);
        for (const item of items) {
          if (!hasId(item)) throw new Error('Announcement returned without an ID.');
          database.upsertAnnouncement(course.id, item);
        }
      });
      await section(context, 'grades', () => syncGrades(context, user.id));
      if (database.sections(course.id).find(s => s.section === 'grades')?.status === 'completed') {
        await section(context, 'assessment-reviews', () => syncAssessmentReviews({ ...context, userId: user.id }),
          database.sections(course.id).find(s => s.section === 'content')?.status !== 'completed');
      } else database.finishSection(runId, course.id, 'assessment-reviews', 'partial');
      await section(context, 'schedule', async () => {
        const payload = await session.getJson(`/learn/api/v1/courses/${encodeURIComponent(course.id)}/schedule`);
        const items: unknown = isRecord(payload) ? payload.results || payload.items : payload;
        if (!Array.isArray(items) || !items.every(isRecord)) throw new Error('Unexpected schedule response; completeness is unknown.');
        const { minimum, next } = pageMetadata(payload, 0);
        for (const item of items) checkBlackboardResponse(item);
        const ids = new Set(items.map(scheduleId));
        if (next || ids.size < minimum || ids.size !== items.length) throw new Error('Incomplete or duplicate schedule records.');
        writeBatch(database, () => {
          items.forEach((item, index) => database.upsertSchedule(course.id, item, index));
        });
      });
      await section(context, 'messages', () => syncMessages(context));
      // If content discovery was partial, an empty forum list proves nothing about absences.
      await section(context, 'discussions', () => syncDiscussions(context, content.forums),
        database.sections(course.id).find(s => s.section === 'content')?.status !== 'completed');
      const deferredBefore = stats.deferredFiles;
      if (downloadFiles) await section(context, 'files', async () => {
        const candidates = database.db.prepare(`SELECT c.* FROM file_candidates c
          JOIN record_state r ON r.dataset='file_candidates' AND r.course_id=c.course_id AND r.record_id=c.content_id
          LEFT JOIN files f ON f.course_id=c.course_id AND f.content_id=c.content_id
          LEFT JOIN (SELECT course_id,content_id,MAX(run_id) last_run FROM file_checks GROUP BY course_id,content_id) checks ON checks.course_id=c.course_id AND checks.content_id=c.content_id
          WHERE c.course_id=? AND r.last_seen_run=?
          ORDER BY COALESCE(checks.last_run,0), CASE WHEN f.sha256 IS NULL OR f.local_path IS NULL THEN 0 ELSE 1 END, COALESCE(f.checked_at,''), c.content_id`).all(course.id, runId);
        const completed = new Set(resumeFrom ? database.db.prepare("SELECT content_id FROM file_checks WHERE run_id=? AND course_id=? AND status='completed'").all(resumeFrom, course.id).map(row => checkedRow(row, { content_id: 'text' }).content_id) : []);
        let attempted = 0;
        for (const candidate of candidates) {
          throwIfAborted(signal);
          const { json, content_id } = checkedRow(candidate, { json: 'text', content_id: 'text' });
          try {
            const item = fileCandidate(json, content_id);
            if (item && !includeVideos && isVideo(item)) continue;
            if (item && completed.has(item.id)) { database.db.prepare("INSERT OR REPLACE INTO file_checks VALUES(?,?,?,'completed')").run(runId, course.id, item.id); continue; }
            if (budget.remaining <= 0) { stats.deferredFiles++; continue; }
            budget.remaining--;
            onProgress(`File ${++attempted} · Checking ${item?.title || content_id}`);
            if (!item) throw new Error('Invalid stored file candidate.');
            if (!canDownload(session)) throw new Error('File downloads require a binary reader.');
            const result = await downloadContentFile({ session, database, downloadRoot: config.downloadDir, course, termName, item, canonicalCourseCode: baseCourseCode(course.courseId || course.id, config) });
            database.db.prepare("INSERT OR REPLACE INTO file_checks VALUES(?,?,?,'completed')").run(runId, course.id, item.id);
            if (result.notModified) stats.notModified++;
            else if (result.downloaded) stats.downloaded++;
            else {
              stats.unchanged++;
              if (result.reused) reused++;
            }
          } catch (error) {
            fatal(error, signal);
            database.db.prepare("INSERT OR REPLACE INTO file_checks VALUES(?,?,?,'failed')").run(runId, course.id, content_id);
            database.recordSyncError(runId, course.id, 'file-download', new Error(`${content_id}: ${safeMessage(error)}`));
          }
        }
        if (stats.deferredFiles > deferredBefore) database.finishSection(runId, course.id, 'files', 'limited');
      });
      stats.courses++;
      const partial = errorCount(database, runId) > before || stats.deferredFiles > deferredBefore;
      database.courseResult(runId, course.id, partial ? 'partial' : 'completed');
    }
    const errors = errorCount(database, runId);
    const status: RunOutcome = errors ? 'partial' : stats.deferredFiles ? 'limited' : 'completed';
    database.db.prepare('UPDATE sync_runs SET metrics_json=? WHERE id=?').run(JSON.stringify({ ...stats, ...session.stats }), runId);
    database.finishRun(runId, status, stats.courses);
    onProgress(`Blackboard ${status} · ${stats.courses}/${stats.selected} courses processed` +
      (downloadFiles ? ` · ${stats.downloaded} downloaded · ${reused} reused · ${stats.notModified + stats.unchanged - reused} unchanged · ${stats.deferredFiles} deferred` : ''));
    const network: Partial<BlackboardSession['stats']> = session.stats || {};
    return { ...stats, runId, courseIds: courses.map(c => c.id), errors, status, network };
  } catch (error) {
    const status = signal?.aborted ? 'cancelled' : error instanceof AuthenticationRequiredError ? 'authentication-required' : 'failed';
    database.finishRun(runId, status, stats.courses, safeMessage(error));
    throw error;
  }
}

function fatal(error: unknown, signal?: AbortSignal) { throwIfAborted(signal); if (error instanceof AuthenticationRequiredError) throw error; }
function errorCount(database: ArchiveDatabase, runId: number) {
  return checkedRow(database.db.prepare('SELECT COUNT(*) n FROM sync_errors WHERE run_id=?').get(runId), { n: 'number' }).n;
}
function pages(ctx: SyncContext, suffix: string, { distinctIds = true } = {}) {
  return getAllPages(ctx.session, `/learn/api/v1/courses/${encodeURIComponent(ctx.course.id)}${suffix}`, { signal: ctx.signal, distinctIds });
}
async function section<T>(ctx: SyncContext, name: Section, operation: () => Promise<T>, incomplete = false) {
  const { database, runId, course, signal } = ctx;
  throwIfAborted(signal);
  const before = errorCount(database, runId);
  database.finishSection(runId, course.id, name, 'running');
  try {
    const value = await operation();
    const limited = database.sections(course.id).find(s => s.section === name)?.status === 'limited';
    database.finishSection(runId, course.id, name, errorCount(database, runId) > before || incomplete ? 'partial' : limited ? 'limited' : 'completed');
    return value;
  } catch (error) {
    database.finishSection(runId, course.id, name, error instanceof AuthenticationRequiredError ? 'authentication-required' : signal?.aborted ? 'cancelled' : statusOf(error) === 403 ? 'unavailable' : 'partial');
    fatal(error, signal);
    database.recordSyncError(runId, course.id, name, error);
    return undefined;
  }
}

async function syncContent(ctx: SyncContext) {
  const { session, database, course, config, runId, deep, signal } = ctx;
  const seen = new Set<string>(), parents = new Set<string>(), forums = new Map<string, ContentItem>(), queue = ['ROOT'];
  const discover = (item: ContentItem) => {
    const forum = isRecord(item.contentDetail) ? item.contentDetail['resource/x-bb-forumlink'] : undefined;
    if (forum != null) {
      if (!hasId(forum)) throw new Error('Forum link returned without an ID.');
      forums.set(forum.id, forum);
    }
    if (!config.baseUrl) throw new Error('Missing Blackboard URL for attachment discovery.');
    if (isBlackboardFile(item)) database.discoverFile(course.id, item.id, item);
    const attachments = embeddedFiles(item, config.baseUrl, () => {
      database.recordSyncError(runId, course.id, 'content', new Error(`${item.id}: Invalid embedded attachment metadata.`));
    });
    for (const file of attachments) database.discoverFile(course.id, item.id, file);
  };
  while (queue.length) {
    throwIfAborted(signal);
    const parentId = queue.shift();
    if (parentId === undefined || parents.has(parentId)) continue; parents.add(parentId);
    let children;
    try { children = await pages(ctx, `/contents/${encodeURIComponent(parentId)}/children?@view=Summary&expand=assignedGroups,selfEnrollmentGroups.group,gradebookCategory&includeInActivityTracking=false`); }
    catch (error) { fatal(error, signal); database.recordSyncError(runId, course.id, 'content', new Error(`Folder ${parentId}: ${safeMessage(error)}`)); continue; }
    for (const summary of children) {
      throwIfAborted(signal);
      if (!hasId(summary)) throw new Error('Content listing returned an item without an ID.');
      if (seen.has(summary.id)) continue; seen.add(summary.id);
      const previous = database.getContent(course.id, summary.id);
      if (previous && previous.id !== summary.id) throw new Error('Unexpected stored content ID.');
      const priorSummary = database.getSummary(course.id, summary.id);
      const fullCheckDue = !priorSummary?.detail_checked_at || Date.now() - Date.parse(priorSummary.detail_checked_at) > (config.deepCheckHours ?? 24) * 3_600_000;
      const changed = fingerprint({ parentId, item: summary }) !== priorSummary?.fingerprint;
      let item = previous || summary, complete = false;
      if (deep || changed || !previous || reportedFailure(previous) || priorSummary?.detail_status !== 'complete' || fullCheckDue) {
        try {
          const detail = await session.getJson(`/learn/api/v1/courses/${encodeURIComponent(course.id)}/contents/${encodeURIComponent(summary.id)}?expand=assignedGroups,selfEnrollmentGroups.group,gradebookCategory`);
          checkBlackboardResponse(detail);
          if (!hasId(detail) || detail.id !== summary.id) throw new Error('Content detail returned an unexpected ID.');
          database.upsertContent(course.id, parentId, detail, { detailStatus: 'complete' });
          item = detail;
          complete = true;
        } catch (error) {
          fatal(error, signal);
          database.recordSyncError(runId, course.id, 'content-detail', new Error(`${summary.id}: ${safeMessage(error)}`));
          if (!previous) database.upsertContent(course.id, parentId, summary, { detailStatus: 'summary' });
          else database.observe('content', course.id, summary.id, previous, { unchanged: true });
        }
        database.rememberSummary(course.id, parentId, summary, complete);
      } else {
        database.observe('content', course.id, item.id, item, { unchanged: true });
        database.db.prepare('UPDATE content_summaries SET summary_checked_at=? WHERE course_id=? AND content_id=?').run(new Date().toISOString(), course.id, item.id);
      }
      discover(item);
      if (isContainer(item) || isContainer(summary)) queue.push(summary.id);
      if (item.contentDetailUrl && isRecord(item.contentDetail) && item.contentDetail['resource/x-bb-courselink']) {
        try {
          if (typeof item.contentDetailUrl !== 'string') throw new Error('Invalid linked content URL.');
          const linked = await session.getJson(item.contentDetailUrl);
          checkBlackboardResponse(linked);
          if (!hasId(linked)) throw new Error('Linked content returned no ID.');
          database.upsertContent(course.id, parentId, linked, { detailStatus: 'complete' }); discover(linked);
          if (isContainer(linked)) queue.push(linked.id);
        } catch (error) { fatal(error, signal); database.recordSyncError(runId, course.id, 'linked-content', error); }
      }
    }
  }
  return { forums: [...forums.values()] };
}
function isContainer(item: ContentItem) {
  if (item?.hasChildren) return true;
  return /folder|lesson|module/i.test(contentHandler(item));
}
function writeBatch(database: ArchiveDatabase, write: () => void) {
  database.db.exec('BEGIN IMMEDIATE');
  try {
    write();
    database.db.exec('COMMIT');
  } catch (error) { database.db.exec('ROLLBACK'); throw error; }
}

function checkGradeColumn(column: Record<string, unknown>, courseId: string, userId: string) {
  checkStudentRecord(column, courseId, userId);
  if (!hasColumnTitle(column) && !hasId(column) && !column.contentId) throw new Error('Invalid grade column.');
}

async function syncGrades(ctx: SyncContext, userId: string) {
  const { database, course, session, runId, signal } = ctx;
  const columns = new Map<string, Record<string, unknown>>();
  const grades = await pages(ctx, `/gradebook/grades?userId=${encodeURIComponent(userId)}`, { distinctIds: false });
  for (const item of grades) {
    checkGradeIdentity(item, course.id, userId);
    columnIdentity(item);
    for (const column of [item.gradebookColumn, item.column]) {
      if (column == null) continue;
      if (!isRecord(column)) throw new Error('Invalid embedded grade column.');
      checkGradeColumn(column, course.id, userId);
    }
    numericScore(item);
  }
  async function resolveColumn(item: Record<string, unknown>) {
    const url = item.columnUrl;
    if (typeof url !== 'string') throw new Error('Invalid grade column URL.');
    let column: unknown;
    try {
      column = columns.get(url) ?? await session.getJson(url);
    } catch (error) {
      fatal(error, signal);
      database.recordSyncError(runId, course.id, 'grade-column', error);
      return;
    }
    if (!isRecord(column)) throw new Error('Invalid grade column. Previous grades retained.');
    columnIdentity(item, { gradebookColumn: column });
    checkGradeColumn(column, course.id, userId);
    columns.set(url, column);
    if (!hasColumnTitle(column) && !column.contentId) {
      database.recordSyncError(runId, course.id, 'grade-column', new Error('Incomplete grade column. Retaining compatible cached details.'));
    }
    item.gradebookColumn = mergeColumns(item.column, item.gradebookColumn, column);
  }
  const gradeIds = new Set<string>();
  for (const item of grades) {
    if (item.columnUrl) await resolveColumn(item);
    const gradeId = item.id || item.columnId || (isRecord(item.gradebookColumn) && item.gradebookColumn.id);
    if (typeof gradeId !== 'string' || !gradeId.trim()) throw new Error('Grade returned without an ID.');
    if (!gradeId.isWellFormed()) throw new Error('Grade ID cannot be archived without losing information.');
    if (gradeIds.has(gradeId)) throw new Error('Duplicate grade ID after column resolution. Previous grades retained.');
    gradeIds.add(gradeId);
  }
  throwIfAborted(signal);
  writeBatch(database, () => database.upsertGrades(course.id, grades, userId));
}
async function syncMessages(ctx: SyncContext) {
  for (const conversation of await pages(ctx, '/conversations')) {
    if (!hasId(conversation)) throw new Error('Conversation returned without an ID.');
    ctx.database.upsertConversation(ctx.course.id, conversation);
    for (const message of await pages(ctx, `/conversations/${encodeURIComponent(conversation.id)}/messages`)) {
      if (!hasId(message)) throw new Error('Message returned without an ID.');
      ctx.database.upsertMessage(ctx.course.id, conversation.id, message);
    }
  }
}
async function syncDiscussions(ctx: SyncContext, forums: ContentItem[]) {
  for (const forum of forums) {
    const base = `/discussionboards/default/forums/${encodeURIComponent(forum.id)}/messages`;
    const queue = await pages(ctx, base), seen = new Set<string>();
    while (queue.length) {
      throwIfAborted(ctx.signal);
      const post = queue.shift();
      if (!hasId(post)) throw new Error('Discussion response contains a post without an ID.');
      if (seen.has(post.id)) continue;
      if (seen.size >= 50_000) throw new Error('Discussion traversal limit reached.');
      seen.add(post.id); ctx.database.upsertDiscussionPost(ctx.course.id, forum.id, post);
      const replies = await pages(ctx, `${base}/${encodeURIComponent(post.id)}/replies?sort=postDate(asc)`);
      for (const reply of replies) {
        if (!hasId(reply)) throw new Error('Discussion response contains a reply without an ID.');
        if (!seen.has(reply.id)) queue.push(reply);
      }
    }
  }
}

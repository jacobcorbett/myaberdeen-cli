import { archiveUser, checkGradeIdentity, requireOwner } from './ownership.ts';
import { liveDestination } from './course-paths.ts';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isCourseId, normaliseAvailability, reportedFailure } from './api.ts';
import { ArchiveState, checkedRow, migrateState, parseObject, schemaVersion } from './archive-state.ts';
import { migrateContentHistory, withContentHistory } from './content-history.ts';
import { isRecord, safeMessage, fileMatches } from './io.ts';
import { migratePanopto } from './panopto-data.ts';
import { migrateAssessmentReviews } from './assessment-reviews.ts';
import { migrateRoster } from './roster.ts';
import type { Course, RunOutcome } from './types.ts';

type Item = Record<string, unknown> & { id: string };

interface LocalFile {
  path: string;
  courseCode?: string | null;
  sha256: string;
  byteSize: number;
  source: string;
}

interface DownloadedFile {
  courseId: string;
  contentId: string;
  title: string | null;
  sourceUrl: string;
  localPath?: string | null;
  sha256?: string | null;
  byteSize?: number | null;
}

function field(value: unknown) {
  if (value == null || typeof value === 'string' || typeof value === 'number') return value ?? null;
  throw new TypeError('Invalid archive field.');
}

function title(value: unknown) {
  return String(value || '');
}

function preflightFile(file: string) {
  const sidecar = (suffix: string) => {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Use a private database and SQLite sidecars without links.');
    return stat;
  };
  sidecar('');
  const wal = sidecar('-wal'), shm = sidecar('-shm'), journal = sidecar('-journal');
  if (journal?.size || wal?.size && !shm) {
    throw new Error('Cannot verify an incomplete SQLite file set without recovery. Preserve the database and all sidecars. Restore a complete backup before retrying.');
  }
  return !wal?.size;
}

export class ArchiveDatabase extends ArchiveState {
  readonly path: string;
  readonly db: DatabaseSync;
  declare readonly backupPath?: string;

  constructor(databasePath: string, { readOnly = false, preflight = false } = {}) {
    super();
    if (!readOnly) fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.path = databasePath;
    const existed = fs.existsSync(databasePath);
    const immutable = preflight && readOnly && preflightFile(databasePath);
    this.db = new DatabaseSync(immutable ? pathToFileURL(databasePath).href + '?immutable=1' : databasePath, { readOnly });
    if (readOnly) return;
    if (existed && schemaVersion(this.db) < 6) {
      const version = 6;
      const backup = `${databasePath}.pre-v${version}-${Date.now()}.bak`;
      this.db.prepare('VACUUM INTO ?').run(backup); fs.chmodSync(backup, 0o600);
      this.backupPath = backup;
    }
    fs.chmodSync(databasePath, 0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    this.migrate();
    migrateState(this);
    migratePanopto(this);
    migrateAssessmentReviews(this);
    migrateRoster(this);
    migrateContentHistory(this);
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS file_checks (run_id INTEGER NOT NULL,course_id TEXT NOT NULL,content_id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(run_id,course_id,content_id));
      CREATE TABLE IF NOT EXISTS text_extractions (sha256 TEXT NOT NULL,extractor_version TEXT NOT NULL,local_path TEXT,status TEXT NOT NULL,updated_at TEXT NOT NULL,error TEXT,PRIMARY KEY(sha256,extractor_version));
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        course_count INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS courses (
        id TEXT PRIMARY KEY,
        course_code TEXT,
        name TEXT,
        term_id TEXT,
        term_name TEXT,
        available INTEGER,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS content (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        parent_id TEXT,
        title TEXT,
        handler TEXT,
        has_children INTEGER,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, id)
      );
      CREATE TABLE IF NOT EXISTS announcements (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT,
        modified_at TEXT,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, id)
      );
      CREATE TABLE IF NOT EXISTS grades (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        title TEXT,
        due_at TEXT,
        score REAL,
        status TEXT,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, id)
      );
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        title TEXT,
        start_at TEXT,
        end_at TEXT,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, id)
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        message_count INTEGER,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        sender_id TEXT,
        posted_at TEXT,
        message_type TEXT,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, conversation_id, id)
      );
      CREATE TABLE IF NOT EXISTS discussion_posts (
        id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        forum_id TEXT NOT NULL,
        thread_id TEXT,
        parent_id TEXT,
        subject TEXT,
        author_id TEXT,
        posted_at TEXT,
        synced_at TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (course_id, forum_id, id)
      );
      CREATE TABLE IF NOT EXISTS sync_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER,
        course_id TEXT,
        section TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        error TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_files (
        path TEXT PRIMARY KEY,
        course_code TEXT,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        source TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        course_id TEXT NOT NULL,
        content_id TEXT NOT NULL,
        title TEXT,
        source_url TEXT NOT NULL,
        local_path TEXT,
        sha256 TEXT,
        byte_size INTEGER,
        synced_at TEXT NOT NULL,
        PRIMARY KEY (course_id, content_id)
      );
      CREATE INDEX IF NOT EXISTS content_course_parent ON content(course_id, parent_id);
      CREATE INDEX IF NOT EXISTS announcements_course ON announcements(course_id);
      CREATE INDEX IF NOT EXISTS grades_course ON grades(course_id);
      CREATE INDEX IF NOT EXISTS messages_course ON messages(course_id);
      CREATE INDEX IF NOT EXISTS discussion_posts_course ON discussion_posts(course_id);
      CREATE INDEX IF NOT EXISTS sync_errors_run ON sync_errors(run_id);
      CREATE INDEX IF NOT EXISTS local_files_hash ON local_files(sha256);
    `);
  }

  startRun() {
    const result = this.db.prepare('INSERT INTO sync_runs(started_at, status) VALUES (?, ?)').run(new Date().toISOString(), 'running');
    this.activeRunId = Number(result.lastInsertRowid);
    return this.activeRunId;
  }

  finishRun(id: number, status: RunOutcome, courseCount: number, error: string | null = null) {
    this.activeRunId = null;
    this.db.prepare('UPDATE sync_runs SET finished_at=?, status=?, course_count=?, error=? WHERE id=?')
      .run(new Date().toISOString(), status, courseCount, error, id);
  }

  setMeta(key: string, value: string | boolean | number) {
    this.db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
  }

  upsertCourse(course: Course, termName?: string | null) {
    if (!isCourseId(course.id)) throw new Error('Invalid course ID in archive update.');
    const now = new Date().toISOString();
    const destination = liveDestination(course, termName);
    this.db.prepare(`INSERT INTO courses(id,course_code,name,term_id,term_name,available,synced_at,json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      course_code=excluded.course_code,name=excluded.name,term_id=excluded.term_id,term_name=excluded.term_name,
      available=excluded.available,synced_at=excluded.synced_at,json=excluded.json`)
      .run(course.id, destination.course_code, destination.name, course.termId || null,
        destination.term_name, normaliseAvailability(course),
        now, JSON.stringify(course));
  }

  upsertContent(courseId: string, parentId: string | null, item: Item, { detailStatus }: { detailStatus?: 'complete' | 'summary' } = {}) {
    withContentHistory(this, courseId, item.id, detailStatus, () => {
      this.writeContent(courseId, parentId, item);
      this.observe('content', courseId, item.id, { ...item, parentId }, { title: title(item.title) });
    });
  }

  private writeContent(courseId: string, parentId: string | null, item: Item) {
    const handler = (isRecord(item.contentHandler) && item.contentHandler.id) || item.contentHandler || item.type || '';
    this.db.prepare(`INSERT INTO content(id,course_id,parent_id,title,handler,has_children,synced_at,json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET
      parent_id=excluded.parent_id,title=excluded.title,handler=excluded.handler,has_children=excluded.has_children,
      synced_at=excluded.synced_at,json=excluded.json`)
      .run(item.id, courseId, parentId, field(item.title || item.name || ''), String(handler), item.hasChildren ? 1 : 0,
        new Date().toISOString(), JSON.stringify(item));
  }

  upsertAnnouncement(courseId: string, item: Item) {
    this.db.prepare(`INSERT INTO announcements(id,course_id,title,created_at,modified_at,synced_at,json)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET
      title=excluded.title,created_at=excluded.created_at,modified_at=excluded.modified_at,synced_at=excluded.synced_at,json=excluded.json`)
      .run(item.id, courseId, field(item.title || item.subject || ''), field(item.created || item.createdDate || null),
        field(item.modified || item.modifiedDate || null), new Date().toISOString(), JSON.stringify(item));
    this.observe('announcements', courseId, item.id, item, { title: title(item.title) });
  }

  upsertGrade(courseId: string, item: Record<string, unknown>) {
    this.upsertGrades(courseId, [item]);
  }

  upsertGrades(courseId: string, items: readonly Record<string, unknown>[], current?: string) {
    requireOwner(this.db, current);
    const user = archiveUser(this.db);
    for (const item of items) checkGradeIdentity(item, courseId, user);
    for (const item of items) this.#writeGrade(courseId, item);
  }

  #writeGrade(courseId: string, item: Record<string, unknown>) {
    const id = gradeKey(item);
    if (typeof id !== 'string' || !id.trim() || !id.isWellFormed()) throw new Error('Invalid grade ID.');
    const currentColumn = columnIdentity(item);
    const row = this.db.prepare('SELECT json FROM grades WHERE course_id=? AND id=?').get(courseId, id);
    if (row) {
      const stored = parseObject(checkedRow(row, { json: 'text' }).json);
      if (gradeKey(stored) !== id) throw new Error('Conflicting stored grade ID.');
      const { contentId } = matchingColumn(stored, item);
      const previousColumn = matchingColumn(stored).id;
      if (!!item.id !== !!stored.id && (!currentColumn || !previousColumn)) {
        throw new Error('Cannot match grade to its previous column. Previous grades retained.');
      }
      if (!currentColumn && previousColumn) item = { ...item, columnId: previousColumn };
      const previous = cachedGrade(stored);
      const cached = mergeColumns(previous.column, previous.gradebookColumn);
      const fresh = mergeColumns(item.column, item.gradebookColumn);
      const details = mergeColumns(flatColumn(previous), cached, flatColumn(item), fresh);
      if (contentId && !details?.contentId) item = { ...item, _archive: { pendingGradeContentId: contentId } };
      const previousMaximum = previous.pointsPossible ?? previous.possible;
      const maximum = item.pointsPossible ?? item.possible ?? fresh?.possible ?? previousMaximum;
      if (maximum != null && (previousMaximum != null || item.possible != null)) item = { ...item, pointsPossible: maximum };
      if (details) {
        if (details.possible != null && fresh?.possible == null && maximum != null) details.possible = maximum;
        if (cached || fresh) item = { ...item, gradebookColumn: details };
        else item = { ...item, ...details };
      }
    }
    const gradebookColumn = isRecord(item.gradebookColumn) ? item.gradebookColumn : undefined;
    const column = gradebookColumn || (isRecord(item.column) ? item.column : item);
    this.db.prepare(`INSERT INTO grades(id,course_id,title,due_at,score,status,synced_at,json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET
      title=excluded.title,due_at=excluded.due_at,score=excluded.score,status=excluded.status,synced_at=excluded.synced_at,json=excluded.json`)
      .run(field(id), courseId, field(column.effectiveColumnName || column.localizedColumnName || column.columnName || column.name || column.title || ''), field(column.dueDate || item.dueDate || null),
        numericScore(item), field(item.status || item.gradeStatus || null), new Date().toISOString(), JSON.stringify(item));
    this.observe('grades', courseId, String(id), item, { title: title(gradebookColumn?.name) });
  }

  upsertSchedule(courseId: string, item: Record<string, unknown>, index: number) {
    const id = scheduleId(item, index);
    this.db.prepare(`INSERT INTO schedules(id,course_id,title,start_at,end_at,synced_at,json)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET
      title=excluded.title,start_at=excluded.start_at,end_at=excluded.end_at,synced_at=excluded.synced_at,json=excluded.json`)
      .run(field(id), courseId, field(item.title || item.name || ''), field(item.start || item.startDate || null), field(item.end || item.endDate || null),
        new Date().toISOString(), JSON.stringify(item));
    this.observe('schedules', courseId, String(id), item, { title: title(item.title) });
  }

  upsertConversation(courseId: string, item: Item) {
    if (!item?.id) return;
    this.db.prepare(`INSERT INTO conversations(id,course_id,created_at,updated_at,message_count,synced_at,json)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET
      created_at=excluded.created_at,updated_at=excluded.updated_at,message_count=excluded.message_count,
      synced_at=excluded.synced_at,json=excluded.json`)
      .run(item.id, courseId, field(item.createdDate || null), field(item.updatedDate || null), field(item.totalCount),
        new Date().toISOString(), JSON.stringify(item));
    this.observe('conversations', courseId, item.id, item);
  }

  upsertMessage(courseId: string, conversationId: string, item: Item) {
    if (!item?.id) return;
    this.db.prepare(`INSERT INTO messages(id,course_id,conversation_id,sender_id,posted_at,message_type,synced_at,json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(course_id,conversation_id,id) DO UPDATE SET
      sender_id=excluded.sender_id,posted_at=excluded.posted_at,message_type=excluded.message_type,
      synced_at=excluded.synced_at,json=excluded.json`)
      .run(item.id, courseId, conversationId, field(item.senderId || (isRecord(item.sender) && item.sender.id) || null), field(item.postDate || null),
        field(item.type || null), new Date().toISOString(), JSON.stringify(item));
    this.observe('messages', courseId, `${conversationId}:${item.id}`, item);
  }

  upsertDiscussionPost(courseId: string, forumId: string, item: Item) {
    if (!item?.id) return;
    this.db.prepare(`INSERT INTO discussion_posts(id,course_id,forum_id,thread_id,parent_id,subject,author_id,posted_at,synced_at,json)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(course_id,forum_id,id) DO UPDATE SET
      thread_id=excluded.thread_id,parent_id=excluded.parent_id,subject=excluded.subject,author_id=excluded.author_id,
      posted_at=excluded.posted_at,synced_at=excluded.synced_at,json=excluded.json`)
      .run(item.id, courseId, forumId, field(item.threadId || null), field(item.parentId || null), field(item.subject || ''),
        field(item.lastUpdateUserId || item.userId || item.authorId || null), field(item.postDate || item.createdDate || null),
        new Date().toISOString(), JSON.stringify(item));
    this.observe('discussion_posts', courseId, `${forumId}:${item.id}`, item, { title: title(item.subject) });
  }

  recordSyncError(runId: number | null, courseId: string | null, section: string, error: unknown) {
    this.db.prepare('INSERT INTO sync_errors(run_id,course_id,section,occurred_at,error) VALUES (?,?,?,?,?)')
      .run(runId || null, courseId || null, section, new Date().toISOString(), safeMessage(error));
  }

  upsertLocalFile(record: LocalFile) {
    this.db.prepare(`INSERT INTO local_files(path,course_code,sha256,byte_size,source,indexed_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
      course_code=excluded.course_code,sha256=excluded.sha256,byte_size=excluded.byte_size,
      source=excluded.source,indexed_at=excluded.indexed_at`)
      .run(record.path, record.courseCode || null, record.sha256, record.byteSize, record.source, new Date().toISOString());
  }

  findLocalFileByHash(sha256: string, courseCode: string | null = null) {
    const rows = this.db.prepare('SELECT * FROM local_files WHERE sha256=? ORDER BY CASE WHEN course_code=? THEN 0 ELSE 1 END,path').all(sha256, courseCode);
    for (const row of rows) {
      const file = checkedRow(row, { path: 'text', course_code: 'text?', sha256: 'text', byte_size: 'number', source: 'text', indexed_at: 'text' });
      if (fileMatches(file.path, sha256)) return file;
    }
    return null;
  }

  repointDownloadedFiles(sha256: string, localPath: string) {
    return this.db.prepare('UPDATE files SET local_path=? WHERE sha256=?').run(localPath, sha256).changes;
  }

  upsertFile(record: DownloadedFile) {
    this.db.prepare(`INSERT INTO files(course_id,content_id,title,source_url,local_path,sha256,byte_size,synced_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(course_id,content_id) DO UPDATE SET
      title=excluded.title,source_url=excluded.source_url,local_path=excluded.local_path,sha256=excluded.sha256,
      byte_size=excluded.byte_size,synced_at=excluded.synced_at`)
      .run(record.courseId, record.contentId, record.title, record.sourceUrl, record.localPath || null,
        record.sha256 || null, record.byteSize ?? null, new Date().toISOString());
    this.observe('files', record.courseId, record.contentId, { sha256: record.sha256, title: record.title, sourceUrl: record.sourceUrl }, { title: record.title });
  }

  status() {
    const counts: Record<string, number> = {};
    for (const table of ['courses', 'content', 'announcements', 'grades', 'schedules', 'conversations', 'messages', 'discussion_posts', 'files', 'local_files', 'sync_errors']) {
      counts[table] = checkedRow(this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get(), { count: 'number' }).count;
    }
    const row = this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get();
    const lastRun = row ? checkedRow(row, { id: 'number', started_at: 'text', finished_at: 'text?', status: 'text', course_count: 'number', error: 'text?' }) : null;
    if (lastRun) counts.sync_errors = checkedRow(this.db.prepare('SELECT COUNT(*) AS count FROM sync_errors WHERE run_id=?').get(lastRun.id), { count: 'number' }).count;
    return { counts, lastRun };
  }

  close() {
    this.db.close();
  }
}

export function scheduleId(item: Record<string, unknown>, index: number) {
  const id = item.id || item.eventId || `${item.start || item.startDate || 'event'}-${index}`;
  if (typeof id !== 'string' || !id.isWellFormed()) throw new Error('Invalid schedule ID.');
  return id;
}

const columnTitles = ['effectiveColumnName', 'localizedColumnName', 'columnName', 'name', 'title'];

function flatColumn(grade: Record<string, unknown>) {
  if (!hasColumnTitle(grade) && !grade.dueDate) return;
  return Object.fromEntries([...columnTitles, 'dueDate'].map(key => [key, grade[key]]));
}

export function hasColumnTitle(column: Record<string, unknown>) {
  return columnTitles.some(key => typeof column[key] === 'string' && column[key].trim());
}

export function mergeColumns(...sources: unknown[]) {
  let merged: Record<string, unknown> | undefined;
  for (const source of sources) {
    if (!isRecord(source)) continue;
    merged ??= {};
    if (hasColumnTitle(source)) for (const key of columnTitles) delete merged[key];
    const values = Object.entries(source).filter(([, value]) => value != null && (typeof value !== 'string' || value.trim()));
    merged = { ...merged, ...Object.fromEntries(values) };
  }
  return merged;
}

function gradeKey(item: Record<string, unknown>) {
  if (item.id != null && item.id !== '' && item.id !== 0) return item.id;
  return item.columnId ?? (isRecord(item.gradebookColumn) && item.gradebookColumn.id);
}

function cachedGrade(grade: Record<string, unknown>): Record<string, unknown> {
  if (reportedFailure(grade)) return {};
  const cached = { ...grade };
  for (const key of ['grade', 'displayGrade', 'column', 'gradebookColumn']) {
    if (reportedFailure(cached[key])) delete cached[key];
  }
  return cached;
}

export function columnIdentity(...grades: Record<string, unknown>[]) {
  for (const item of grades) {
    if (isRecord(item._archive) && item._archive.pendingGradeContentId != null) throw new Error('Unexpected archive data in grade.');
    if ([item, item.grade, item.displayGrade].some(reportedFailure)) throw new Error('Blackboard reported a grade error. Previous grades retained.');
    if ([item.gradebookColumn, item.column].some(reportedFailure)) throw new Error('Invalid grade column.');
  }
  return matchingColumn(...grades).id;
}

function matchingColumn(...grades: Record<string, unknown>[]) {
  const ids = new Set<string>(), contentIds = new Set<string>();
  for (const item of grades) {
    const columns = [item.gradebookColumn, item.column].filter(isRecord);
    const scores = [item, item.grade, item.displayGrade].filter(isRecord);
    for (const id of [...scores.map(score => score.columnId), ...columns.map(column => column.id)]) {
      if (id == null) continue;
      if (typeof id !== 'string' || !id.trim() || !id.isWellFormed()) throw new Error('Invalid grade column identifier.');
      ids.add(id);
    }
    const pending = isRecord(item._archive) ? item._archive.pendingGradeContentId : undefined;
    for (const contentId of [...columns.map(column => column.contentId), pending]) {
      if (contentId == null) continue;
      if (typeof contentId !== 'string' || !contentId.trim() || !contentId.isWellFormed()) throw new Error('Invalid grade content identifier.');
      contentIds.add(contentId);
    }
  }
  if (ids.size > 1 || contentIds.size > 1) throw new Error('Conflicting grade columns. Previous grades retained.');
  return { id: [...ids][0], contentId: [...contentIds][0] };
}

export function numericScore(item: Record<string, unknown>) {
  const value = item.score ?? (isRecord(item.displayGrade) ? item.displayGrade.score : undefined) ?? (isRecord(item.grade) ? item.grade.score : undefined);
  if (value == null || value === '') return null;
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))) return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('Invalid grade score.');
}

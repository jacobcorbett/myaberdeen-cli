import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hasId, isCourseId, normaliseAvailability } from './api.ts';
import { fingerprint, isRecord } from './io.ts';
import type { Course, FileValidators, Section, SectionRow, SectionStatus } from './types.ts';

interface ColumnTypes {
  text: string;
  number: number;
  'text?': string | null;
  'number?': number | null;
}

type Column = keyof ColumnTypes;
export type Projection<S extends Record<string, Column>> = { [K in keyof S]: ColumnTypes[S[K]] };

function matches<S extends Record<string, Column>>(row: Record<string, unknown>, schema: S): row is Record<string, unknown> & Projection<S> {
  return Object.entries(schema).every(([key, type]) => {
    const value = row[key];
    if (value === null) return type === 'text?' || type === 'number?';
    return type === 'text' || type === 'text?' ? typeof value === 'string' : typeof value === 'number';
  });
}

export function checkedRow<S extends Record<string, Column>>(row: Record<string, unknown> | undefined, schema: S): Projection<S> {
  if (!row || !matches(row, schema)) throw new Error('Missing or invalid archive row.');
  return row;
}

export function schemaVersion(db: DatabaseSync) {
  return checkedRow(db.prepare('PRAGMA user_version').get(), { user_version: 'number' }).user_version;
}

export function parseObject(json: string) {
  const value: unknown = JSON.parse(json);
  if (!isRecord(value)) throw new Error('Expected a stored JSON object.');
  return value;
}

export function parseContent(json: string) {
  const item = parseObject(json);
  if (!hasId(item)) throw new Error('Missing or invalid stored content ID.');
  return item;
}

export const DATASETS = ['content', 'announcements', 'grades', 'schedules', 'conversations', 'messages', 'discussion_posts', 'file_candidates'];
export const SECTION_TABLES: Partial<Record<Section, string[]>> = { content: ['content', 'file_candidates'], announcements: ['announcements'], grades: ['grades'], schedule: ['schedules'], messages: ['conversations', 'messages'], discussions: ['discussion_posts'], panopto: ['recordings'], 'assessment-reviews': ['assessment_reviews'], roster: ['roster_members'] };
interface RecordReference {
  course_id?: unknown;
  id?: unknown;
  content_id?: unknown;
  conversation_id?: unknown;
  forum_id?: unknown;
  synced_at?: unknown;
}

function identifier(value: unknown) {
  if (typeof value !== 'string') throw new Error('Missing or invalid archive identifier.');
  return value;
}

export function recordKey(table: string, row: RecordReference) {
  if (table === 'file_candidates') return identifier(row.content_id);
  const id = identifier(row.id);
  if (table === 'messages') return `${identifier(row.conversation_id)}:${id}`;
  if (table === 'discussion_posts') return `${identifier(row.forum_id)}:${id}`;
  return id;
}

export function migrateState(archive: { db: DatabaseSync }) {
  const db = archive.db;
  if (schemaVersion(db) >= 2) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const add = (table: string, column: string, type: string) => { if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); };
    add('sync_runs', 'scope_json', "TEXT NOT NULL DEFAULT '[]'");
    add('sync_runs', 'options_json', "TEXT NOT NULL DEFAULT '{}'");
    add('sync_runs', 'metrics_json', "TEXT NOT NULL DEFAULT '{}'");
    for (const column of ['etag', 'last_modified', 'checked_at']) add('files', column, 'TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_sections (
        run_id INTEGER NOT NULL, course_id TEXT NOT NULL, section TEXT NOT NULL,
        status TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY(run_id,course_id,section));
      CREATE TABLE IF NOT EXISTS course_runs (run_id INTEGER NOT NULL,course_id TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(run_id,course_id));
      CREATE TABLE IF NOT EXISTS record_state (
        dataset TEXT NOT NULL,course_id TEXT NOT NULL,record_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
        presence TEXT NOT NULL DEFAULT 'unknown',last_seen_run INTEGER,last_seen_at TEXT,last_changed_at TEXT,
        PRIMARY KEY(dataset,course_id,record_id));
      CREATE TABLE IF NOT EXISTS archive_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,run_id INTEGER,course_id TEXT NOT NULL,dataset TEXT NOT NULL,
        record_id TEXT NOT NULL,kind TEXT NOT NULL,title TEXT,occurred_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS content_summaries (
        course_id TEXT NOT NULL,content_id TEXT NOT NULL,parent_id TEXT,fingerprint TEXT NOT NULL,json TEXT NOT NULL,
        summary_checked_at TEXT NOT NULL,detail_checked_at TEXT,detail_status TEXT NOT NULL DEFAULT 'summary',
        PRIMARY KEY(course_id,content_id));
      CREATE TABLE IF NOT EXISTS file_candidates (
        course_id TEXT NOT NULL,content_id TEXT NOT NULL,parent_id TEXT NOT NULL,title TEXT,json TEXT NOT NULL,
        synced_at TEXT NOT NULL,PRIMARY KEY(course_id,content_id));
      CREATE TABLE IF NOT EXISTS file_versions (
        course_id TEXT NOT NULL,content_id TEXT NOT NULL,sha256 TEXT NOT NULL,local_path TEXT NOT NULL,byte_size INTEGER,
        first_seen_at TEXT NOT NULL,PRIMARY KEY(course_id,content_id,sha256));
      CREATE INDEX IF NOT EXISTS archive_changes_course ON archive_changes(course_id,id);
      CREATE INDEX IF NOT EXISTS record_state_run ON record_state(dataset,course_id,last_seen_run);
    `);
    const state = db.prepare('INSERT OR IGNORE INTO record_state(dataset,course_id,record_id,fingerprint,last_seen_at,last_changed_at) VALUES(?,?,?,?,?,?)');
    for (const table of DATASETS) {
      for (const row of db.prepare(`SELECT * FROM ${table}`).all()) {
        const { json, course_id, synced_at } = checkedRow(row, { json: 'text', course_id: 'text', synced_at: 'text' });
        const value = parseObject(json);
        state.run(table, course_id, recordKey(table, row), fingerprint(table === 'content' ? { ...value, parentId: row.parent_id } : value), synced_at, synced_at);
      }
    }
    for (const row of db.prepare('SELECT id,json FROM courses').all()) {
      const { json, id } = checkedRow(row, { json: 'text', id: 'text' });
      db.prepare('UPDATE courses SET available=? WHERE id=?').run(normaliseAvailability({ id, ...parseObject(json) }), id);
    }
    for (const input of db.prepare('SELECT * FROM files').all()) {
      const row = checkedRow(input, { course_id: 'text', content_id: 'text', sha256: 'text?', title: 'text?', source_url: 'text', synced_at: 'text' });
      state.run('files', row.course_id, row.content_id, fingerprint({ sha256: row.sha256, title: row.title, sourceUrl: row.source_url }), row.synced_at, row.synced_at);
    }
    db.exec(`INSERT OR IGNORE INTO file_versions SELECT course_id,content_id,sha256,local_path,byte_size,synced_at FROM files WHERE local_path IS NOT NULL AND sha256 IS NOT NULL; PRAGMA user_version=2; COMMIT;`);
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const sections = ['content', 'announcements', 'grades', 'schedule', 'messages', 'discussions', 'assessment-reviews', 'roster', 'files', 'panopto', 'panopto-linked'] as const satisfies readonly Section[];
const statuses = ['running', 'completed', 'partial', 'limited', 'unavailable', 'authentication-required', 'cancelled'] as const satisfies readonly SectionStatus[];

function sectionRow(row: Record<string, unknown>): SectionRow {
  const data = checkedRow(row, { run_id: 'number', course_id: 'text', section: 'text', status: 'text', checked_at: 'text' });
  const section = sections.find(value => value === data.section);
  const status = statuses.find(value => value === data.status);
  if (!section || !status) throw new Error('Invalid archive section or status.');
  return { ...data, section, status };
}

export function changeRow(row: Record<string, unknown>) {
  return checkedRow(row, { id: 'number', run_id: 'number?', course_id: 'text', dataset: 'text',
    record_id: 'text', kind: 'text', title: 'text?', occurred_at: 'text' });
}

export interface Provenance {
  presence: string;
  last_seen_at?: string | null;
  last_changed_at?: string | null;
  last_seen_run?: number | null;
  detail_status?: string;
  detail_checked_at?: string | null;
}

export function readSnapshot<T>(db: DatabaseSync, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec('BEGIN');
  try { return read(); }
  finally { db.exec('ROLLBACK'); }
}

export function stateProvenance(row: Record<string, unknown> | undefined, syncedAt?: unknown): Provenance {
  if (!row || row.presence === null) return { presence: 'unknown', last_seen_at: typeof syncedAt === 'string' ? syncedAt : undefined };
  const { presence, last_seen_at, last_changed_at, last_seen_run } = checkedRow(row,
    { presence: 'text', last_seen_at: 'text?', last_changed_at: 'text?', last_seen_run: 'number?' });
  return { presence, last_seen_at, last_changed_at, last_seen_run };
}

export abstract class ArchiveState {
  abstract readonly db: DatabaseSync;
  declare activeRunId?: number | null;
  private fileStateStatement?: StatementSync;

  observe(dataset: string, courseId: string, recordId: string | undefined, value: unknown, { title = '', unchanged = false }: { title?: string | null; unchanged?: boolean } = {}) {
    if (!this.activeRunId || !recordId) return;
    const row = this.db.prepare('SELECT * FROM record_state WHERE dataset=? AND course_id=? AND record_id=?').get(dataset, courseId, recordId);
    const previous = row && checkedRow(row, { fingerprint: 'text', presence: 'text', last_changed_at: 'text?' });
    const currentHash = unchanged && previous ? previous.fingerprint : fingerprint(value);
    const kind = !previous ? 'added' : previous.presence === 'historical' ? 'restored' : previous.fingerprint !== currentHash ? 'changed' : null;
    const now = new Date().toISOString();
    if (kind) this.db.prepare('INSERT INTO archive_changes(run_id,course_id,dataset,record_id,kind,title,occurred_at) VALUES(?,?,?,?,?,?,?)').run(this.activeRunId, courseId, dataset, recordId, kind, title, now);
    this.db.prepare(`INSERT INTO record_state VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dataset,course_id,record_id) DO UPDATE SET fingerprint=excluded.fingerprint,presence='current',last_seen_run=excluded.last_seen_run,last_seen_at=excluded.last_seen_at,last_changed_at=excluded.last_changed_at`)
      .run(dataset, courseId, recordId, currentHash, 'current', this.activeRunId, now, kind ? now : previous?.last_changed_at || now);
  }

  resumeSelection(runId: number) {
    const row = this.db.prepare('SELECT status,options_json,scope_json FROM sync_runs WHERE id=?').get(runId);
    if (!row) throw new Error('Resume run does not exist.');
    const run = checkedRow(row, { options_json: 'text', scope_json: 'text' });
    const saved = parseObject(run.options_json);
    if (saved.kind === 'panopto') throw new Error('Repeat panopto-sync with its course selection; Blackboard resume cannot resume a Panopto run.');
    const scope: unknown = JSON.parse(run.scope_json);
    if (!Array.isArray(scope) || !scope.every(isCourseId)) throw new Error('Invalid saved course selection.');
    if (!scope.length) throw new Error('This run ended before selecting courses; rerun the original explicit selection.');
    const finished = new Set(this.db.prepare("SELECT course_id FROM course_runs WHERE run_id=? AND status='completed'").all(runId)
      .map(c => checkedRow(c, { course_id: 'text' }).course_id));
    return { status: row.status, saved, ids: scope.filter(id => !finished.has(id)) };
  }

  setScope(runId: number, courses: readonly Pick<Course, 'id'>[], options: object = {}) {
    if (courses.some(course => !isCourseId(course.id))) throw new Error('Invalid course ID in run scope.');
    this.db.prepare('UPDATE sync_runs SET scope_json=?,options_json=? WHERE id=?').run(JSON.stringify(courses.map(c => c.id)), JSON.stringify(options), runId);
  }

  courseResult(runId: number, courseId: string, status: 'completed' | 'partial' | 'inaccessible') { this.db.prepare('INSERT OR REPLACE INTO course_runs VALUES(?,?,?)').run(runId, courseId, status); }

  finishSection(runId: number, courseId: string, section: Section, status: SectionStatus) {
    this.db.prepare('INSERT OR REPLACE INTO sync_sections VALUES(?,?,?,?,?)').run(runId, courseId, section, status, new Date().toISOString());
    if (status !== 'completed') return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of SECTION_TABLES[section] || []) {
        const absent = this.db.prepare("SELECT * FROM record_state WHERE dataset=? AND course_id=? AND presence!='historical' AND (last_seen_run IS NULL OR last_seen_run!=?)").all(table, courseId, runId);
        for (const input of absent) {
          const row = checkedRow(input, { record_id: 'text' });
          this.db.prepare('INSERT INTO archive_changes(run_id,course_id,dataset,record_id,kind,occurred_at) VALUES(?,?,?,?,?,?)').run(runId, courseId, table, row.record_id, 'no-longer-visible', new Date().toISOString());
          this.db.prepare("UPDATE record_state SET presence='historical' WHERE dataset=? AND course_id=? AND record_id=?").run(table, courseId, row.record_id);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  getContent(courseId: string, id: string) {
    const row = this.db.prepare('SELECT json FROM content WHERE course_id=? AND id=?').get(courseId, id);
    return row ? parseContent(checkedRow(row, { json: 'text' }).json) : null;
  }

  getSummary(courseId: string, id: string) {
    const row = this.db.prepare('SELECT * FROM content_summaries WHERE course_id=? AND content_id=?').get(courseId, id);
    return row && checkedRow(row, { course_id: 'text', content_id: 'text', parent_id: 'text?', fingerprint: 'text', json: 'text',
      summary_checked_at: 'text', detail_checked_at: 'text?', detail_status: 'text' });
  }

  rememberSummary(courseId: string, parentId: string | null, item: { id: string }, complete: boolean) {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO content_summaries VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(course_id,content_id) DO UPDATE SET parent_id=excluded.parent_id,fingerprint=excluded.fingerprint,json=excluded.json,summary_checked_at=excluded.summary_checked_at,detail_checked_at=COALESCE(excluded.detail_checked_at,detail_checked_at),detail_status=excluded.detail_status`)
      .run(courseId, item.id, parentId, fingerprint({ parentId, item }), JSON.stringify(item), now, complete ? now : null, complete ? 'complete' : 'stale');
  }

  discoverFile(courseId: string, parentId: string, item: { id: string; title?: string }) {
    this.observe('file_candidates', courseId, item.id, item, { title: item.title || item.id });
    this.db.prepare('INSERT INTO file_candidates VALUES(?,?,?,?,?,?) ON CONFLICT(course_id,content_id) DO UPDATE SET parent_id=excluded.parent_id,title=excluded.title,json=excluded.json,synced_at=excluded.synced_at').run(courseId, item.id, parentId, item.title || '', JSON.stringify(item), new Date().toISOString());
  }

  getFile(courseId: string, id: string) {
    const row = this.db.prepare('SELECT * FROM files WHERE course_id=? AND content_id=?').get(courseId, id);
    return row ? checkedRow(row, { course_id: 'text', content_id: 'text', title: 'text?', source_url: 'text', local_path: 'text?',
      sha256: 'text?', byte_size: 'number?', synced_at: 'text', etag: 'text?', last_modified: 'text?', checked_at: 'text?' }) : null;
  }

  fileState(courseId: string, id: string): Pick<Provenance, 'presence' | 'last_seen_at'> {
    this.fileStateStatement ??= this.db.prepare(`SELECT presence,last_seen_at FROM record_state
      WHERE rowid=COALESCE(
        (SELECT rowid FROM record_state WHERE dataset='file_candidates' AND course_id=? AND record_id=?),
        (SELECT rowid FROM record_state WHERE dataset='content' AND course_id=? AND record_id=?)
      )`);
    const row = this.fileStateStatement.get(courseId, id, courseId, id.split(':attachment:')[0]);
    return row ? checkedRow(row, { presence: 'text', last_seen_at: 'text?' }) : { presence: 'unknown' };
  }

  setFileValidators(courseId: string, id: string, values: FileValidators = {}) {
    this.db.prepare('UPDATE files SET etag=?,last_modified=?,checked_at=? WHERE course_id=? AND content_id=?').run(values.etag || null, values.lastModified || null, new Date().toISOString(), courseId, id);
    this.db.prepare('INSERT OR IGNORE INTO file_versions SELECT course_id,content_id,sha256,local_path,byte_size,synced_at FROM files WHERE course_id=? AND content_id=? AND sha256 IS NOT NULL AND local_path IS NOT NULL').run(courseId, id);
  }

  provenance(table: string, row: RecordReference): Provenance {
    const courseId = identifier(row.course_id);
    const key = recordKey(table, row);
    const state = this.db.prepare('SELECT presence,last_seen_at,last_changed_at,last_seen_run FROM record_state WHERE dataset=? AND course_id=? AND record_id=?').get(table, courseId, key);
    const detail = table === 'content' ? this.getSummary(courseId, key) : null;
    const provenance = stateProvenance(state, row.synced_at);
    return { ...provenance, ...(detail ? { detail_status: detail.detail_status, detail_checked_at: detail.detail_checked_at } : {}) };
  }

  sections(courseId: string) {
    return this.db.prepare('SELECT * FROM sync_sections s WHERE course_id=? AND run_id=(SELECT MAX(run_id) FROM sync_sections WHERE course_id=s.course_id AND section=s.section) ORDER BY section')
      .all(courseId).map(sectionRow);
  }

  changes({ courseIds, since = 0, limit = 500 }: { courseIds?: readonly string[]; since?: number | string; limit?: number } = {}) {
    const numeric = /^\d+$/.test(String(since));
    if (courseIds && !courseIds.length) return [];
    const threshold = numeric ? Number(since) : new Date(since).toISOString();
    const scope = courseIds ? ` AND course_id IN (${courseIds.map(() => '?').join(',')})` : '';
    return this.db.prepare(`SELECT * FROM archive_changes WHERE ${numeric ? 'id>?' : 'occurred_at>?'}${scope} ORDER BY id LIMIT ?`)
      .all(threshold, ...(courseIds || []), limit).map(changeRow);
  }

  errors(runId: number) {
    return this.db.prepare('SELECT course_id,section,occurred_at,error FROM sync_errors WHERE run_id=? ORDER BY id')
      .all(runId).map(row => checkedRow(row, { course_id: 'text?', section: 'text', occurred_at: 'text', error: 'text' }));
  }

  recoverInterruptedRuns(runId?: number) {
    this.db.prepare("UPDATE sync_runs SET status='interrupted',finished_at=?,error='Previous process ended before completion.' WHERE status='running' AND (? IS NULL OR id=?)")
      .run(new Date().toISOString(), runId ?? null, runId ?? null);
  }
}

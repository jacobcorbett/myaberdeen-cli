import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { checkedRow, parseObject, readSnapshot, stateProvenance } from './archive-state.ts';
import type { ArchiveState, Provenance } from './archive-state.ts';
import { isRecord } from './io.ts';
import type { Course, CourseRow, SectionStatus } from './types.ts';

export const OFFLINE_READ_COMMANDS = ['announcements', 'grades', 'messages', 'discussions'] as const;
export type OfflineCommand = typeof OFFLINE_READ_COMMANDS[number];
const TABLES = { announcements: 'announcements', grades: 'grades', messages: 'messages', discussions: 'discussion_posts' };

type Reader = Pick<ArchiveState, 'db' | 'sections' | 'provenance'>;
type ReadingCourse = Pick<Course, 'id' | 'courseId'> & Partial<Pick<CourseRow, 'course_code'>>;
interface ReadOptions { id?: string; search?: string; limit?: number; freshnessMinutes?: number }
interface ItemContext {
  title: unknown;
  date: string | null;
  author: unknown;
  score?: number | null;
  status?: string | null;
  dueAt?: string | null;
  possible?: unknown;
  displayGrade?: unknown;
  conversationId?: string;
  conversation?: Record<string, unknown> | null;
  forumId?: string;
  threadId?: string | null;
  parentId?: string | null;
}
export interface CourseItem extends Record<string, unknown> {
  id: string;
  _context: ItemContext;
  _archive: Provenance & { archivedAt: string };
}
export interface CourseReading {
  courseId: string;
  courseCode: string;
  command: OfflineCommand;
  section: { status: SectionStatus | 'never-checked'; checkedAt: string | null; stale: boolean; accessible: boolean | null };
  totalItems: number;
  matchedItems: number;
  items: CourseItem[];
}

function plain(value: unknown) {
  if (typeof value !== 'string') return '';
  const block = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre']);
  const walk = (node: DefaultTreeAdapterTypes.Node): string => {
    if ('value' in node) return node.value;
    if (!('childNodes' in node)) return '';
    const tag = 'tagName' in node ? node.tagName : '';
    if (['script', 'style'].includes(tag)) return '';
    const edge = block.has(tag) ? '\n' : '';
    return edge + (tag === 'br' ? '\n' : '') + node.childNodes.map(walk).join('') + edge;
  };
  return walk(parseFragment(value)).replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
function body(data: Record<string, unknown>) {
  const value = data.body ?? data.message ?? data.description ?? data.text;
  return plain(isRecord(value) ? value.rawText ?? value.displayText ?? value.text : value);
}
function author(data: Record<string, unknown>, fallback: unknown) {
  const person = data.sender || data.author || data.user;
  const name = isRecord(person) && (person.displayName || [person.givenName, person.familyName].filter(Boolean).join(' '));
  return name || fallback || null;
}
function context(command: OfflineCommand, row: Record<string, unknown>, data: Record<string, unknown>): ItemContext {
  const result: ItemContext = { title: row.title || row.subject || data.subject || null,
    date: null,
    author: author(data, row.sender_id || row.author_id) };
  if (command === 'grades') {
    const grade = checkedRow(row, { due_at: 'text?', score: 'number?', status: 'text?' });
    const column = isRecord(data.gradebookColumn) ? data.gradebookColumn : undefined;
    const display = isRecord(data.displayGrade) ? data.displayGrade.displayValue : undefined;
    return { ...result, date: grade.due_at, score: grade.score, status: grade.status, dueAt: grade.due_at,
      possible: data.pointsPossible ?? column?.possible ?? null,
      displayGrade: typeof data.displayGrade === 'string' ? data.displayGrade : display ?? (isRecord(data.grade) ? data.grade.displayValue : null) ?? null };
  }
  result.date = command === 'announcements' ? checkedRow(row, { created_at: 'text?' }).created_at || null :
    checkedRow(row, { posted_at: 'text?' }).posted_at || null;
  if (command === 'messages') {
    const message = checkedRow(row, { conversation_id: 'text', conversation_json: 'text?' });
    result.conversationId = message.conversation_id;
    result.conversation = message.conversation_json === null ? null : parseObject(message.conversation_json);
    result.title ||= result.conversation?.subject || result.conversation?.title || null;
  }
  if (command === 'discussions') {
    const post = checkedRow(row, { forum_id: 'text', thread_id: 'text?', parent_id: 'text?' });
    return { ...result, forumId: post.forum_id, threadId: post.thread_id, parentId: post.parent_id };
  }
  return result;
}

export function readCourseItems(database: Reader, courses: readonly ReadingCourse[], requested: string,
  { id, search, limit, freshnessMinutes = 60 }: ReadOptions = {}): CourseReading[] {
  const command = OFFLINE_READ_COMMANDS.find(value => value === requested);
  if (!command) throw new Error('Unsupported offline reading command.');
  if (!courses.length) return [];
  const table = TABLES[command], needle = search?.toLocaleLowerCase();
  const messages = command === 'messages';
  const key = messages ? "i.conversation_id || ':' || i.id" : command === 'discussions' ? "i.forum_id || ':' || i.id" : 'i.id';
  const query = database.db.prepare(`SELECT i.*, s.presence, s.last_seen_at, s.last_changed_at, s.last_seen_run
    ${messages ? ', c.json AS conversation_json' : ''}
    FROM ${table} i
    ${messages ? 'LEFT JOIN conversations c ON c.course_id=i.course_id AND c.id=i.conversation_id' : ''}
    LEFT JOIN record_state s ON s.dataset=? AND s.course_id=i.course_id AND s.record_id=${key}
    WHERE i.course_id=?${id ? ' AND i.id=?' : ''}`);
  const count = id && database.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE course_id=?`);
  const readCourse = (course: ReadingCourse): CourseReading => {
    const row = database.sections(course.id).find(s => s.section === command);
    const checkedAt = row?.checked_at || null;
    const age = Date.now() - Date.parse(checkedAt ?? '');
    const section: CourseReading['section'] = { status: row?.status || 'never-checked', checkedAt,
      stale: !Number.isFinite(age) || age > freshnessMinutes * 60_000 || (row?.status !== 'completed' && row?.status !== 'unavailable'),
      accessible: row ? row.status !== 'unavailable' : null };
    const records = id ? query.all(table, course.id, id) : query.all(table, course.id);
    const totalItems = count ? checkedRow(count.get(course.id), { n: 'number' }).n : records.length;
    const all = records.map((record): CourseItem => {
      const { json, id, synced_at } = checkedRow(record, { json: 'text', id: 'text', synced_at: 'text' });
      const data = parseObject(json);
      return { ...data, id, _context: context(command, record, data),
        _archive: { ...stateProvenance(record, synced_at), archivedAt: synced_at } };
    });
    const filtered = needle ? all.filter(item =>
      [item.id, ...Object.values(item._context).filter(v => typeof v === 'string'), body(item)].join('\n').toLocaleLowerCase().includes(needle)) : all;
    const timestamp = (item: CourseItem) => { const n = Date.parse(item._context.date ?? ''); return Number.isFinite(n) ? n : -Infinity; };
    filtered.sort((a, b) => {
      const first = timestamp(a), second = timestamp(b);
      return (first === second ? 0 : first > second ? -1 : 1) ||
        String(a._context.conversationId || a._context.forumId || '').localeCompare(String(b._context.conversationId || b._context.forumId || '')) || a.id.localeCompare(b.id);
    });
    return { courseId: course.id, courseCode: course.course_code || course.courseId || course.id, command, section,
      totalItems, matchedItems: filtered.length, items: limit ? filtered.slice(0, limit) : filtered };
  };
  return readSnapshot(database.db, () => courses.map(readCourse));
}

function text(value: unknown) {
  return String(value ?? 'not supplied').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => c === '\n' || c === '\t' ? c : ' ')
    .replace(/[\\`*_{}[\]()#!|<>]/g, '\\$&');
}
export function renderCourseItems(courses: readonly CourseReading[]) {
  const lines = ['# Offline course archive', '', 'Cached data only. Section status and check time describe the last refresh; historical records are retained and labelled.', ''];
  for (const course of courses) {
    lines.push(`## ${text(course.courseCode)} — ${text(course.command)}`, '',
      `Section: ${text(course.section.status)}. Checked: ${text(course.section.checkedAt || 'never')}. Stale: ${course.section.stale ? 'yes' : 'no'}.`,
      `Showing ${course.items.length} of ${course.matchedItems} matching records (${course.totalItems} archived).`, '');
    if (!course.items.length) lines.push(course.totalItems ? 'No matching cached records.' :
      course.section.status === 'completed' ? 'No records were returned at the last completed refresh.' :
        'No cached records. This does not establish that the section is empty. Run check for this course and inspect section status.', '');
    for (const item of course.items) {
      const c = item._context;
      lines.push(`### ${text(c.title || item.id)}`, '', `ID: ${text(item.id)}. Visibility: ${text(item._archive.presence)}. Archived: ${text(item._archive.archivedAt)}.`, '');
      if (course.command === 'grades') lines.push(`Score: ${text(c.score)} / ${text(c.possible)}. Display grade: ${text(c.displayGrade)}. Status: ${text(c.status)}. Due: ${text(c.dueAt)}.`, '');
      else lines.push(`Posted: ${text(c.date)}. Author: ${text(c.author)}.`, '');
      if (course.command === 'messages') lines.push(`Conversation: ${text(c.conversationId)}.`, '');
      if (course.command === 'discussions') lines.push(`Forum: ${text(c.forumId)}. Thread: ${text(c.threadId)}. Parent: ${text(c.parentId)}.`, '');
      if (course.command !== 'grades') lines.push(text(body(item) || 'No text body archived.'), '');
    }
  }
  return lines.join('\n') + '\n';
}

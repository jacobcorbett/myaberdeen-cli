import path from 'node:path';
import { parseFragment } from 'parse5';
import { requireVault } from './config.ts';
import fs from 'node:fs';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { ArchiveDatabase } from './database.ts';
import type { Config, CourseRow } from './types.ts';
import type { CourseDirectories } from './course-paths.ts';
import { checkedRow, parseObject } from './archive-state.ts';
import { pathToFileURL } from 'node:url';
import { safeFilename } from './downloads.ts';
import { atomicWrite, hash, isRecord } from './io.ts';
import { formatDuration, getRecordings } from './panopto-data.ts';
import { readRosters, renderRosters } from './roster.ts';
import { getAssessmentReviews, renderAssessmentReviews } from './assessment-reviews.ts';
import { baseCourseCode, courseDirectories as findCourseDirectories, resolveCourseDirectory } from './course-paths.ts';

type MergeConfig = Pick<Config, 'vaultRoot' | 'databasePath' | 'downloadDir' | 'academicStartYear' | 'courseDirectories' | 'courseAliases'>;
type MergeCourse = Pick<CourseRow, 'id' | 'course_code' | 'name' | 'term_name'>;

interface MergeOptions {
  deduplicate?: boolean;
  courseIds?: readonly string[];
  dryRun?: boolean;
}

function selectedCourses(database: ArchiveDatabase, courseIds: readonly string[] | undefined, order?: 'term' | 'code') {
  const sort = order === 'term' ? ' ORDER BY term_name,course_code' : order === 'code' ? ' ORDER BY course_code' : '';
  return database.db.prepare('SELECT id, course_code, name, term_name FROM courses' + sort).all()
    .map(row => checkedRow(row, { id: 'text', course_code: 'text?', name: 'text?', term_name: 'text?' }))
    .filter(course => !courseIds || courseIds.includes(course.id));
}

export function pluralise(n: number, noun: string, plural?: string) {
  return `${n} ${n === 1 ? noun : plural || noun.replace(/(?<![aeiou])y$/, 'ie') + 's'}`;
}

type MergePreview = ReturnType<typeof previewMerge>;
type MergeResult = { indexedFiles: number } & ReturnType<typeof connectExactDuplicates> & ReturnType<typeof integrateCourses>;

export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options: MergeOptions & { dryRun: true }): MergePreview;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options?: MergeOptions & { dryRun?: false }): MergeResult;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options: MergeOptions): MergePreview | MergeResult;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, { deduplicate = true, courseIds, dryRun = false }: MergeOptions = {}) {
  const uniRoot = requireVault(config);
  if (!database) throw new Error('An archive is required for vault integration.');
  const courseDirectories = findCourseDirectories(uniRoot);
  validateDestinations(database, config, courseDirectories, courseIds);
  if (dryRun) return previewMerge(database, config, uniRoot, courseDirectories, courseIds, deduplicate);
  const indexedFiles = indexVaultFiles(database, uniRoot, courseDirectories);
  const dedupe = connectExactDuplicates(database, config, deduplicate, courseIds);
  const integration = integrateCourses(database, config, courseDirectories, courseIds);
  return { indexedFiles, ...dedupe, ...integration };
}

export function indexVaultFiles(database: Pick<ArchiveDatabase, 'upsertLocalFile'>, uniRoot: string, courseDirectories: CourseDirectories) {
  const codeByDirectory = [...courseDirectories.entries()].map(([code, directory]) => [directory, code.split(':').at(-1)]);
  let count = 0;
  for (const target of walkFiles(uniRoot)) {
    if (target.endsWith('.md') || target.includes(`${path.sep}.obsidian${path.sep}`)) continue;
    const body = fs.readFileSync(target);
    const courseCode = codeByDirectory.find(([directory]) => target.startsWith(`${directory}${path.sep}`))?.[1] || null;
    database.upsertLocalFile({ path: target, courseCode, sha256: hash(body), byteSize: body.length, source: 'obsidian-vault' });
    count += 1;
  }
  return count;
}

function connectExactDuplicates(database: ArchiveDatabase, config: MergeConfig, deduplicate: boolean, courseIds?: readonly string[]) {
  const rows = database.db.prepare(`SELECT f.course_id,f.content_id,f.sha256,f.local_path,c.course_code
    FROM files f JOIN courses c ON c.id=f.course_id WHERE f.local_path IS NOT NULL`).all()
    .map(row => checkedRow(row, { course_id: 'text', content_id: 'text', sha256: 'text?', local_path: 'text', course_code: 'text?' }))
    .filter(row => !courseIds || courseIds.includes(row.course_id));
  const removals = new Map<string, string>();
  let linkedRecords = 0;
  for (const row of rows) {
    if (!row.sha256) continue;
    const canonical = database.findLocalFileByHash(row.sha256, baseCourseCode(row.course_code, config));
    if (!canonical || !fs.existsSync(canonical.path)) continue;
    if (hash(fs.readFileSync(canonical.path)) !== row.sha256) continue;
    const oldPath = row.local_path;
    database.db.exec('BEGIN IMMEDIATE');
    try {
      database.db.prepare('UPDATE files SET local_path=? WHERE course_id=? AND content_id=?').run(canonical.path, row.course_id, row.content_id);
      database.db.prepare('UPDATE file_versions SET local_path=? WHERE course_id=? AND content_id=? AND sha256=? AND local_path=?').run(canonical.path, row.course_id, row.content_id, row.sha256, oldPath);
      database.db.exec('COMMIT');
    } catch (error) { database.db.exec('ROLLBACK'); throw error; }
    linkedRecords += 1;
    if (oldPath !== canonical.path && isWithin(oldPath, config.downloadDir)) removals.set(oldPath, row.sha256);
  }
  let removedFiles = 0;
  let removedBytes = 0;
  if (deduplicate) {
    for (const [target, expectedHash] of removals) {
      if (!fs.existsSync(target)) continue;
      if (database.db.prepare('SELECT 1 FROM files WHERE local_path=? UNION ALL SELECT 1 FROM file_versions WHERE local_path=? LIMIT 1').get(target, target)) continue;
      const body = fs.readFileSync(target);
      if (hash(body) !== expectedHash) throw new Error(`Refusing to remove changed file: ${target}`);
      fs.unlinkSync(target);
      removedFiles += 1;
      removedBytes += body.length;
    }
  }
  return { linkedRecords, removedFiles, removedBytes };
}

function integrateCourses(database: ArchiveDatabase, config: MergeConfig, courseDirectories: CourseDirectories, courseIds?: readonly string[]) {
  const courses = selectedCourses(database, courseIds, 'term');
  let moduleCourses = 0;
  let resourceCourses = 0;
  for (const course of courses) {
    const code = baseCourseCode(course.course_code, config);
    const directory = resolveCourseDirectory(course, config, courseDirectories);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (/^[A-Z]{2}(?:\d{4}|\d{3}[A-Z])$/.test(code)) moduleCourses++; else resourceCourses++;
    const ownership = path.join(directory, 'MyAberdeen', 'Index.md');
    if (fs.existsSync(ownership)) {
      const previous = /Blackboard course ID: `([^`]+)`/.exec(fs.readFileSync(ownership, 'utf8'))?.[1];
      if (previous && previous !== course.id) throw new Error(`Course directory belongs to ${previous}; configure a separate path for ${course.id}.`);
    }
    writeCourseIntegration(database, config, course, directory);
    connectMainNote(directory, code, course.name);
  }
  return { moduleCourses, resourceCourses };
}

const noteColumns = {
  content: { title: 'text?', handler: 'text?', parent_id: 'text?' },
  announcements: { title: 'text?', created_at: 'text?', json: 'text' },
  grades: { title: 'text?', score: 'number?', status: 'text?', due_at: 'text?', json: 'text' },
  schedules: { title: 'text?', start_at: 'text?', end_at: 'text?' },
  conversations: { id: 'text' },
  messages: { posted_at: 'text?', id: 'text', sender_id: 'text?', json: 'text' },
  discussion_posts: { subject: 'text?', posted_at: 'text?', id: 'text', json: 'text' },
  files: { title: 'text?', local_path: 'text?', source_url: 'text', byte_size: 'number?' }
} as const;

function noteRows<T extends keyof typeof noteColumns>(database: ArchiveDatabase, courseId: string, table: T) {
  return database.db.prepare(`SELECT * FROM ${table} WHERE course_id=? ORDER BY rowid`).all(courseId).map(row => {
    const fields = checkedRow(row, noteColumns[table]);
    const state = table === 'files'
      ? database.fileState(courseId, checkedRow(row, { content_id: 'text' }).content_id)
      : database.provenance(table, row);
    return { ...fields, _archive: state };
  });
}

type NoteRows<T extends keyof typeof noteColumns> = ReturnType<typeof noteRows<T>>;

function writeCourseIntegration(database: ArchiveDatabase, config: MergeConfig, course: MergeCourse, directory: string) {
  const target = path.join(directory, 'MyAberdeen');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const content = noteRows(database, course.id, 'content');
  const announcements = noteRows(database, course.id, 'announcements');
  const grades = noteRows(database, course.id, 'grades');
  const schedules = noteRows(database, course.id, 'schedules');
  const conversations = noteRows(database, course.id, 'conversations');
  const messages = noteRows(database, course.id, 'messages');
  const discussions = noteRows(database, course.id, 'discussion_posts');
  const files = noteRows(database, course.id, 'files');
  const recordings = getRecordings(database, [course.id]);
  const rosters = readRosters(database, [course]);
  const reviews = getAssessmentReviews(database, [course.id]);
  const rawDirectory = path.join(config.downloadDir, safeFilename(course.term_name || 'No term'), safeFilename(course.course_code));
  writeMarkdown(path.join(target, 'Index.md'), [
    frontmatter('uni', course.course_code),
    `# ${escapeMarkdown(course.name)} — MyAberdeen archive`, '',
    `- Blackboard course ID: \`${course.id}\``,
    `- Term: ${escapeMarkdown(course.term_name || 'No term')}`,
    `- Raw archive: [Open folder](${fileLink(rawDirectory)})`,
    `- SQLite: \`${config.databasePath}\``, '',
    '## Offline sections', '',
    `- [Content](Content.md) — ${pluralise(content.length, 'record')}`,
    `- [Files](Files.md) — ${pluralise(files.length, 'record')}`,
    `- [Recordings](Recordings.md) — ${pluralise(recordings.length, 'Panopto recording')}`,
    `- [Announcements](Announcements.md) — ${pluralise(announcements.length, 'announcement')}`,
    `- [Class Register](Roster.md) — ${pluralise(rosters[0].members.length, 'archived member')}`,
    `- [Gradebook](Gradebook.md) — ${pluralise(grades.length, 'grade')}`,
    `- [Test reviews](Assessment-reviews.md) — ${pluralise(reviews.length, 'completed attempt')}`,
    `- [Messages](Messages.md) — ${pluralise(messages.length, 'message')} in ${pluralise(conversations.length, 'conversation')}`,
    `- [Discussions](Discussions.md) — ${pluralise(discussions.length, 'post')}`,
    `- [Schedule](Schedule.md) — ${pluralise(schedules.length, 'entry')}`, ''
  ]);
  writeMarkdown(path.join(target, 'Content.md'), renderContent(course, content));
  writeMarkdown(path.join(target, 'Files.md'), renderFiles(course, files));
  writeMarkdown(path.join(target, 'Recordings.md'), [frontmatter('uni', course.course_code), `# ${course.course_code} recordings`, '',
    'Automatic captions and AI summaries may contain errors. Linked recordings do not establish a complete folder inventory.', '',
    ...recordings.flatMap(record => [`## ${escapeMarkdown(record.title)}`, '',
      `[Watch](${record.url}) · [Offline transcript](${fileLink(path.join(rawDirectory, 'recordings', record.id, 'README.md'))})`, '',
      `Duration: ${formatDuration(record.duration)}. Caption languages: ${Object.keys(record.transcripts || {}).join(', ') || 'none'}. Visibility: ${record.presence}.`, '',
      record.aiSummary ? `AI-generated summary: ${escapeMarkdown(record.aiSummary)}` : '', ''])]);
  writeMarkdown(path.join(target, 'Announcements.md'), renderAnnouncements(course, announcements));
  writeMarkdown(path.join(target, 'Gradebook.md'), renderGrades(course, grades));
  writeMarkdown(path.join(target, 'Roster.md'), renderRosters(rosters));
  writeMarkdown(path.join(target, 'Assessment-reviews.md'), renderAssessmentReviews(reviews));
  writeMarkdown(path.join(target, 'Messages.md'), renderMessages(course, messages));
  writeMarkdown(path.join(target, 'Discussions.md'), renderDiscussions(course, discussions));
  writeMarkdown(path.join(target, 'Schedule.md'), renderSchedule(course, schedules));
}

function renderContent(course: MergeCourse, rows: NoteRows<'content'>) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} content`, '',
    '| Title | Type | Parent | Visibility |', '|---|---|---|---|',
    ...rows.map(row => `| ${cell(row.title)} | ${cell(row.handler)} | ${cell(row.parent_id)} | ${cell(row._archive?.presence)} |`), ''];
}

function renderFiles(course: MergeCourse, rows: NoteRows<'files'>) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} files`, '',
    ...rows.map(row => `- [${escapeMarkdown(row.title || path.basename(row.local_path || 'file'))}](${row.local_path ? fileLink(row.local_path) : row.source_url}) — ${formatBytes(row.byte_size)} (${row._archive?.presence || 'unknown'})`), ''];
}

function renderAnnouncements(course: MergeCourse, rows: NoteRows<'announcements'>) {
  const lines = [frontmatter('uni', course.course_code), `# ${course.course_code} announcements`, ''];
  for (const row of rows) {
    const data = parseJson(row.json);
    lines.push(`## ${escapeMarkdown(row.title || 'Untitled announcement')}`, '', row.created_at ? `Posted: ${row.created_at}` : '', '', bodyText(data), '');
  }
  return lines;
}

function renderGrades(course: MergeCourse, rows: NoteRows<'grades'>) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} gradebook`, '',
    '| Item | Score | Possible | Status | Due |', '|---|---:|---:|---|---|',
    ...rows.map(row => {
      const data = parseJson(row.json);
      const column = isRecord(data.gradebookColumn) ? data.gradebookColumn : {};
      return `| ${cell(row.title || column.name || column.title || data.columnId)} | ${cell(row.score)} | ${cell(data.pointsPossible)} | ${cell(row.status)} | ${cell(row.due_at || column.dueDate)} |`;
    }), ''];
}

function renderMessages(course: MergeCourse, rows: NoteRows<'messages'>) {
  const lines = [frontmatter('uni', course.course_code), `# ${course.course_code} messages`, ''];
  for (const row of rows) {
    const data = parseJson(row.json);
    lines.push(`## ${row.posted_at || row.id}`, '', `Sender: ${escapeMarkdown((isRecord(data.sender) && data.sender.displayName) || row.sender_id || 'Unknown')}`, '', bodyText(data), '');
  }
  return lines;
}

function renderDiscussions(course: MergeCourse, rows: NoteRows<'discussion_posts'>) {
  const lines = [frontmatter('uni', course.course_code), `# ${course.course_code} discussions`, ''];
  for (const row of rows) {
    const data = parseJson(row.json);
    lines.push(`## ${escapeMarkdown(row.subject || row.posted_at || row.id)}`, '', row.posted_at ? `Posted: ${row.posted_at}` : '', '', bodyText(data), '');
  }
  return lines;
}

function renderSchedule(course: MergeCourse, rows: NoteRows<'schedules'>) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} schedule`, '',
    '| Item | Start | End |', '|---|---|---|', ...rows.map(row => `| ${cell(row.title)} | ${cell(row.start_at)} | ${cell(row.end_at)} |`), ''];
}

function connectMainNote(directory: string, code: string, name: string | null) {
  const candidates = fs.readdirSync(directory).filter(file => file.endsWith('.md') && file !== 'MyAberdeen Archive.md');
  const exact = `${path.basename(directory)}.md`;
  let main = candidates.includes(exact) ? exact : candidates.filter(file => file.startsWith(code)).sort((a,b) => a.length - b.length)[0];
  if (!main) {
    main = `${safeFilename(code)} - ${safeFilename(cleanCourseName(name, code))}.md`;
    writeMarkdown(path.join(directory, main), [`# ${escapeMarkdown(name)}`, '']);
  }
  const generatedBlock = '\n## MyAberdeen archive\n\n- [Offline course archive](MyAberdeen/Index.md)\n';
  for (const candidate of candidates) {
    if (candidate === main) continue;
    const candidatePath = path.join(directory, candidate);
    const candidateText = fs.readFileSync(candidatePath, 'utf8');
    if (candidateText.includes(generatedBlock)) atomicWrite(candidatePath, candidateText.replaceAll(generatedBlock, ''));
  }
  const target = path.join(directory, main);
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes('MyAberdeen/Index.md')) {
    atomicWrite(target, text + generatedBlock);
  }
}

function frontmatter(type: string, courseCode: string | null) {
  return `---\ntype: ${type}\nscope: module\ncourse: ${courseCode}\ntags:\n  - myaberdeen\n  - offline-archive\n---`;
}

function bodyText(data: Record<string, unknown>) {
  const body = isRecord(data.body) ? data.body : {};
  const value = body.rawText || body.displayText || data.message || data.description || '';
  return escapeMarkdown(stripHtml(String(value))) || '_No text body._';
}

function stripHtml(value: string) {
  const parts: string[] = [];
  const block = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'pre']);
  const walk = (node: DefaultTreeAdapterTypes.Node) => {
    const tag = 'tagName' in node ? node.tagName : '';
    if (['script', 'style'].includes(tag)) return;
    if ('value' in node && node.nodeName === '#text') parts.push(node.value);
    if (tag === 'br' || block.has(tag)) parts.push('\n');
    if ('childNodes' in node) for (const child of node.childNodes) walk(child);
    if (block.has(tag)) parts.push('\n');
  };
  walk(parseFragment(value));
  return parts.join('').replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function cleanCourseName(name: string | null, code: string) {
  return String(name || code).replace(new RegExp(`^${code}[^:]*:\\s*`), '').replace(/^\S+\s*\(\d{4}-\d{2}\):\s*/, '').trim() || code;
}

function walkFiles(root: string, out: string[] = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(target, out);
    else if (entry.isFile()) out.push(target);
  }
  return out;
}

function isWithin(target: string, root: string) {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function parseJson(value: string): Record<string, unknown> {
  try { return parseObject(value); } catch { return {}; }
}
function writeMarkdown(target: string, lines: string[] | string){atomicWrite(target,Array.isArray(lines)?`${lines.join('\n')}\n`:lines);}
function cell(value: unknown){return escapeMarkdown(value).replace(/\s+/g,' ').trim();}
function escapeMarkdown(value: unknown){return String(value??'').replace(/&/g,'&amp;').replace(/[\\`*_{}[\]()#!|]/g,'\\$&').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function fileLink(value: string){return pathToFileURL(value).href.replace(/\(/g,'%28').replace(/\)/g,'%29');}
function formatBytes(value: number | null){if(value==null)return 'unknown size';if(value<1024)return `${value} B`;if(value<1048576)return `${(value/1024).toFixed(1)} KiB`;return `${(value/1048576).toFixed(1)} MiB`;}

function previewMerge(database: ArchiveDatabase, config: MergeConfig, uniRoot: string, directories: CourseDirectories, courseIds: readonly string[] | undefined, deduplicate: boolean) {
  const courses = selectedCourses(database, courseIds, 'code');
  const hashes = new Set<string>();
  for (const file of walkFiles(uniRoot)) if (!file.endsWith('.md')) hashes.add(hash(fs.readFileSync(file)));
  const removals = new Set<string>();
  for (const course of courses) for (const row of database.db.prepare('SELECT local_path,sha256 FROM files WHERE course_id=?').all(course.id)) {
    const { local_path, sha256 } = checkedRow(row, { local_path: 'text?', sha256: 'text?' });
    if (!deduplicate || !local_path || !isWithin(local_path, config.downloadDir) || !sha256 || !hashes.has(sha256)) continue;
    if (!fs.existsSync(local_path) || hash(fs.readFileSync(local_path)) !== sha256) continue;
    const shared = database.db.prepare('SELECT course_id FROM files WHERE local_path=? UNION ALL SELECT course_id FROM file_versions WHERE local_path=?')
      .all(local_path, local_path).some(r => courseIds && !courseIds.includes(checkedRow(r, { course_id: 'text' }).course_id));
    if (!shared) removals.add(local_path);
  }
  return {
    dryRun: true as const,
    courses: courses.map(course => ({
      id: course.id,
      directory: resolveCourseDirectory(course, config, directories),
      notes: ['Index', 'Content', 'Files', 'Recordings', 'Announcements', 'Gradebook', 'Roster',
        'Assessment-reviews', 'Messages', 'Discussions', 'Schedule'].map(n => n + '.md')
    })),
    duplicateRemovals: [...removals]
  };
}
export function repairLocalIndex(database: Pick<ArchiveDatabase, 'upsertLocalFile'> | null, config: Pick<Config, 'vaultRoot'>) {
  if (!config.vaultRoot) return 0;
  const root = requireVault(config);
  if (!database) throw new Error('An archive is required to repair the local index.');
  return indexVaultFiles(database, root, findCourseDirectories(root));
}

function validateDestinations(database: ArchiveDatabase, config: MergeConfig, directories: CourseDirectories, courseIds?: readonly string[]) {
  const planned = new Map<string, string>();
  for (const course of selectedCourses(database, courseIds)) {
    const target = resolveCourseDirectory(course, config, directories);
    if (planned.has(target) && planned.get(target) !== course.id) throw new Error('Selected courses map to the same directory; configure distinct courseDirectories before merging.');
    planned.set(target, course.id);
    const index = path.join(target, 'MyAberdeen', 'Index.md');
    if (fs.existsSync(index)) {
      const owner = /Blackboard course ID: `([^`]+)`/.exec(fs.readFileSync(index, 'utf8'))?.[1];
      if (owner && owner !== course.id) throw new Error(`Course directory belongs to ${owner}; configure a separate path for ${course.id}.`);
    }
  }
}

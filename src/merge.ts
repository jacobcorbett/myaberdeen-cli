import { checkVaultPath, pathKey, protectedPaths, requireBinding, requireOwner, resolvedKey } from './ownership.ts';
import { exportArchive, planExport } from './export.ts';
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
import { randomUUID } from 'node:crypto';
import { errorCode, hash, isRecord } from './io.ts';
import { formatDuration, getRecordings } from './panopto-data.ts';
import { readRosters, renderRosters } from './roster.ts';
import { getAssessmentReviews, renderAssessmentReviews } from './assessment-reviews.ts';
import { baseCourseCode, courseDirectories as findCourseDirectories, isWithin, noteNames, rawCourseDirectory, resolveCourseDirectory, vaultPaths } from './course-paths.ts';

type MergeConfig = Pick<Config, 'vaultRoot' | 'databasePath' | 'downloadDir' | 'academicStartYear' | 'courseDirectories' | 'courseAliases'>;
type MergeCourse = Pick<CourseRow, 'id' | 'course_code' | 'name' | 'term_name'>;

interface MergeOptions {
  deduplicate?: boolean;
  refreshExports?: boolean;
  courseIds?: readonly string[];
  dryRun?: boolean;
}

function archiveCourses(database: ArchiveDatabase) {
  return database.db.prepare('SELECT id, course_code, name, term_name FROM courses ORDER BY term_name,course_code').all()
    .map(row => checkedRow(row, { id: 'text', course_code: 'text?', name: 'text?', term_name: 'text?' }));
}

export function pluralise(n: number, noun: string, plural?: string) {
  return `${n} ${n === 1 ? noun : plural || noun.replace(/(?<![aeiou])y$/, 'ie') + 's'}`;
}

type MergePreview = { dryRun: true; courses: { id: string; directory: string; notes: string[] }[]; duplicateRemovals: string[] };
type MergeResult = { indexedFiles: number; linkedRecords: number; removedFiles: number; removedBytes: number; moduleCourses: number; resourceCourses: number };
type VaultIndex = { root: string; byHash: Map<string, { path: string; courseCode: string | null }[]>; warned?: boolean };

function optionalRead<T>(vault: VaultIndex | undefined, read: () => T) {
  try { return read(); }
  catch (error) {
    if (!vault || !['EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ESTALE',
      'ENODEV', 'ENXIO', 'ENOTCONN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(errorCode(error))) throw error;
    if (!vault.warned) console.warn('Warning: Some files were unavailable. Vault copy links may be incomplete.');
    vault.warned = true;
  }
}

export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options: MergeOptions & { dryRun: true }): MergePreview;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options?: MergeOptions & { dryRun?: false }): MergeResult;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, options: MergeOptions): MergePreview | MergeResult;
export function mergeVault(database: ArchiveDatabase | null, config: MergeConfig, { courseIds, dryRun = false, refreshExports = false }: MergeOptions = {}): MergePreview | MergeResult {
  const uniRoot = requireVault(config);
  if (!database) throw new Error('An archive is required for vault integration.');
  checkVaultPath(uniRoot, config.downloadDir);
  const courseDirectories = findCourseDirectories(uniRoot);
  const plan = planMerge(database, config, uniRoot, courseDirectories, courseIds);
  if (refreshExports && dryRun) planExport(database, config, courseIds);
  if (dryRun) return {
    dryRun: true,
    courses: plan.map(({ course, directory }) => ({ id: course.id, directory, notes: [...noteNames] })),
    duplicateRemovals: []
  };
  if (refreshExports) exportArchive(database, config, { courseIds });
  const vault: VaultIndex = { root: fs.realpathSync.native(uniRoot), byHash: new Map() };
  const indexedFiles = indexVaultFiles(undefined, uniRoot, courseDirectories, vault);
  let moduleCourses = 0;
  let linkedRecords = 0;
  for (const { course, notes, owner } of plan) {
    const code = baseCourseCode(course.course_code, config);
    if (/^[A-Z]{2}(?:\d{4}|\d{3}[A-Z])$/.test(code)) moduleCourses++;
    const rendered = renderCourse(database, config, course, vault);
    linkedRecords += rendered.linkedRecords;
    for (const note of notes) {
      const lines = rendered.notes[note.name];
      const body = Array.isArray(lines) ? lines.join('\n') + '\n' : lines;
      publishNote(uniRoot, note, generatedNote(note.key, body), () => {
        if (requireBinding(database.db) !== owner) throw new Error('Archive owner changed. Preview again.');
      });
    }
  }
  return { indexedFiles, linkedRecords, removedFiles: 0, removedBytes: 0, moduleCourses, resourceCourses: plan.length - moduleCourses };
}

export function indexVaultFiles(database: Pick<ArchiveDatabase, 'upsertLocalFile'> | undefined, uniRoot: string, courseDirectories: CourseDirectories, vault?: VaultIndex) {
  const codeByDirectory = [...courseDirectories.entries()].map(([code, directory]) => [directory, code.split(':').at(-1)]);
  let count = 0;
  for (const target of walkFiles(uniRoot, vault).sort()) {
    const lower = target.toLowerCase();
    if (lower.endsWith('.md') || lower.includes(`${path.sep}.obsidian${path.sep}`)) continue;
    const body = optionalRead(vault, () => fs.readFileSync(target));
    if (!body) continue;
    const courseCode = codeByDirectory.find(([directory]) => target.startsWith(`${directory}${path.sep}`))?.[1] || null;
    const sha256 = hash(body);
    database?.upsertLocalFile({ path: target, courseCode, sha256, byteSize: body.length, source: 'obsidian-vault' });
    if (vault) {
      const matches = vault.byHash.get(sha256) ?? [];
      matches.push({ path: target, courseCode });
      vault.byHash.set(sha256, matches);
    }
    count += 1;
  }
  return count;
}

function unchanged(before: fs.BigIntStats, after: fs.BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function verifiedFile(vault: VaultIndex, target: string, sha256: string, candidate = false) {
  return optionalRead(vault, () => {
    const stat = candidate ? fs.lstatSync : fs.statSync;
    const before = stat(target, { bigint: true });
    if (!before.isFile() || !before.ino) return;
    if (candidate && !isWithin(fs.realpathSync.native(target), vault.root)) return;
    if (hash(fs.readFileSync(target)) !== sha256) return;
    const after = stat(target, { bigint: true });
    if (!unchanged(before, after)) return;
    if (candidate && !isWithin(fs.realpathSync.native(target), vault.root)) return;
    return after;
  });
}

function vaultCopy(vault: VaultIndex, code: string, row: NoteRows<'files'>[number]) {
  if (!row.local_path || !row.sha256) return;
  const matches = vault.byHash.get(row.sha256);
  if (!matches) return;
  const original = row.local_path;
  const source = verifiedFile(vault, original, row.sha256);
  if (!source) return;
  for (const sameCourse of [true, false]) {
    for (const { path: target, courseCode } of matches) {
      if ((courseCode === code) !== sameCourse) continue;
      const copy = verifiedFile(vault, target, row.sha256, true);
      if (!copy || (copy.dev === source.dev && copy.ino === source.ino)) continue;
      if (optionalRead(vault, () => unchanged(source, fs.statSync(original, { bigint: true })))) return target;
      return;
    }
  }
}

const noteColumns = {
  content: { title: 'text?', handler: 'text?', parent_id: 'text?' },
  announcements: { title: 'text?', created_at: 'text?', json: 'text' },
  grades: { title: 'text?', score: 'number?', status: 'text?', due_at: 'text?', json: 'text' },
  schedules: { title: 'text?', start_at: 'text?', end_at: 'text?' },
  conversations: { id: 'text' },
  messages: { posted_at: 'text?', id: 'text', sender_id: 'text?', json: 'text' },
  discussion_posts: { subject: 'text?', posted_at: 'text?', id: 'text', json: 'text' },
  files: { sha256: 'text?', title: 'text?', local_path: 'text?', source_url: 'text', byte_size: 'number?' }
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

function renderCourse(database: ArchiveDatabase, config: MergeConfig, course: MergeCourse, vault: VaultIndex) {
  const content = noteRows(database, course.id, 'content');
  const announcements = noteRows(database, course.id, 'announcements');
  const grades = noteRows(database, course.id, 'grades');
  const schedules = noteRows(database, course.id, 'schedules');
  const conversations = noteRows(database, course.id, 'conversations');
  const messages = noteRows(database, course.id, 'messages');
  const discussions = noteRows(database, course.id, 'discussion_posts');
  const code = baseCourseCode(course.course_code, config);
  const files = noteRows(database, course.id, 'files').map(row => ({ ...row, vaultPath: vaultCopy(vault, code, row) }));
  const recordings = getRecordings(database, [course.id]);
  const rosters = readRosters(database, [course]);
  const reviews = getAssessmentReviews(database, [course.id]);
  const rawDirectory = rawCourseDirectory(config, course);
  const hasFolder = fs.statSync(rawDirectory, { throwIfNoEntry: false })?.isDirectory();
  const exportHint = 'Run `myab export` for this course to generate offline exports.';
  const recordingLinks = (record: typeof recordings[number]) => {
    const transcript = path.join(rawDirectory, 'recordings', record.id, 'README.md');
    const offline = hasFolder && fs.statSync(transcript, { throwIfNoEntry: false })?.isFile()
      ? `[Offline transcript](${fileLink(transcript)})` : exportHint;
    return record.url ? `[Watch](${record.url}) · ${offline}` : offline;
  };
  const notes = {
    'Index.md': [
      frontmatter('uni', course.course_code),
      `# ${escapeMarkdown(course.name)} — MyAberdeen archive`, '',
      `- Blackboard course ID: \`${course.id}\``,
      `- Term: ${escapeMarkdown(course.term_name || 'No term')}`,
      hasFolder ? `- Raw archive: [Open folder](${fileLink(rawDirectory)})` : '- ' + exportHint,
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
    ],
    'Content.md': renderContent(course, content),
    'Files.md': renderFiles(course, files),
    'Recordings.md': [frontmatter('uni', course.course_code), `# ${course.course_code} recordings`, '',
      'Automatic captions and AI summaries may contain errors. Linked recordings do not establish a complete folder inventory.', '',
      ...recordings.flatMap(record => [`## ${escapeMarkdown(record.title)}`, '',
        recordingLinks(record), '',
        `Duration: ${formatDuration(record.duration)}. Caption languages: ${Object.keys(record.transcripts || {}).join(', ') || 'none'}. Visibility: ${record.presence}.`, '',
        record.aiSummary ? `AI-generated summary: ${escapeMarkdown(record.aiSummary)}` : '', ''])],
    'Announcements.md': renderAnnouncements(course, announcements),
    'Gradebook.md': renderGrades(course, grades),
    'Roster.md': renderRosters(rosters),
    'Assessment-reviews.md': renderAssessmentReviews(reviews),
    'Messages.md': renderMessages(course, messages),
    'Discussions.md': renderDiscussions(course, discussions),
    'Schedule.md': renderSchedule(course, schedules)
  };
  return { notes, linkedRecords: files.filter(row => row.vaultPath).length };
}

function renderContent(course: MergeCourse, rows: NoteRows<'content'>) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} content`, '',
    '| Title | Type | Parent | Visibility |', '|---|---|---|---|',
    ...rows.map(row => `| ${cell(row.title)} | ${cell(row.handler)} | ${cell(row.parent_id)} | ${cell(row._archive?.presence)} |`), ''];
}

function renderFiles(course: MergeCourse, rows: (NoteRows<'files'>[number] & { vaultPath?: string })[]) {
  return [frontmatter('uni', course.course_code), `# ${course.course_code} files`, '',
    ...rows.map(row => {
      const title = escapeMarkdown(row.title || path.basename(row.local_path || 'file'));
      const original = row.local_path ? fileLink(row.local_path) : row.source_url;
      const copy = row.vaultPath ? ` · [Vault copy](${fileLink(row.vaultPath)})` : '';
      return `- [${title}](${original})${copy} — ${formatBytes(row.byte_size)} (${row._archive?.presence || 'unknown'})`;
    }), ''];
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

function walkFiles(root: string, vault?: VaultIndex, out: string[] = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.name.toLowerCase() === '.obsidian') continue;
    if (entry.isDirectory()) optionalRead(vault, () => walkFiles(target, vault, out));
    else if (entry.isFile()) out.push(target);
  }
  return out;
}

function parseJson(value: string): Record<string, unknown> {
  try { return parseObject(value); } catch { return {}; }
}
function cell(value: unknown){return escapeMarkdown(value).replace(/\s+/g,' ').trim();}
function escapeMarkdown(value: unknown){return String(value??'').replace(/&/g,'&amp;').replace(/[\\`*_{}[\]()#!|]/g,'\\$&').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function fileLink(value: string){return pathToFileURL(value).href.replace(/\(/g,'%28').replace(/\)/g,'%29');}
function formatBytes(value: number | null){if(value==null)return 'unknown size';if(value<1024)return `${value} B`;if(value<1048576)return `${(value/1024).toFixed(1)} KiB`;return `${(value/1048576).toFixed(1)} MiB`;}

export function repairLocalIndex(database: Pick<ArchiveDatabase, 'upsertLocalFile'> | null, config: Pick<Config, 'vaultRoot'>) {
  if (!config.vaultRoot) return 0;
  const root = requireVault(config);
  if (!database) throw new Error('An archive is required to repair the local index.');
  return indexVaultFiles(database, root, findCourseDirectories(root));
}

interface PlannedNote {
  target: string;
  name: typeof noteNames[number];
  key: string;
  previous?: string;
}

function checkDirectories(root: string, directory: string, create = false) {
  if (!isWithin(directory, root) || !fs.lstatSync(root).isDirectory()) throw new Error('Invalid vault directory or link.');
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep)) {
    if (/[. ]$|:/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
      throw new Error('Unsafe vault directory name.');
    }
    const parent = current;
    current = path.join(current, part);
    let state = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!state && create) {
      fs.mkdirSync(current, { mode: 0o700 });
      state = fs.lstatSync(current);
    }
    if (state && (!state.isDirectory() || !fs.readdirSync(parent).includes(part))) {
      throw new Error('Refusing a linked, aliased or invalid vault directory.');
    }
  }
}

function generatedNote(key: string, body: string) {
  const marker = '<!-- myaberdeen-v1 ' + hash(key + body) + ' -->\n';
  return body.replace(/^# /m, marker + '# ');
}

function previousNote(target: string, key: string) {
  const state = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!state) return;
  if (!state.isFile() || state.nlink !== 1 || !fs.readdirSync(path.dirname(target)).includes(path.basename(target))) {
    throw new Error('Refusing a linked, aliased or invalid vault note: ' + target);
  }
  const bytes = fs.readFileSync(target);
  const body = bytes.toString('utf8').replace(/^<!-- myaberdeen-v1 [a-f0-9]{64} -->\n/m, '');
  if (!/^# /m.test(body) || !bytes.equals(Buffer.from(generatedNote(key, body)))) {
    throw new Error('Refusing an unverified or edited vault note. Choose a separate courseDirectories path: ' + target);
  }
  return hash(bytes);
}

function planMerge(database: ArchiveDatabase, config: MergeConfig, root: string, directories: CourseDirectories, courseIds?: readonly string[]) {
  const owner = requireOwner(database.db);
  const courses = archiveCourses(database);
  const selected = courses.filter(course => !courseIds || courseIds.includes(course.id));
  const protectedFiles = protectedPaths(database.db, config.databasePath);
  const checkPath = (target: string) => {
    if (protectedFiles.has(pathKey(target)) || protectedFiles.has(resolvedKey(target))) {
      throw new Error('Merge output conflicts with an archived file or database. Choose a separate destination.');
    }
  };
  const reserved = new Map<string, string | null>();
  const reserve = (target: string, id: string | null = null) => {
    for (const key of [pathKey(target), resolvedKey(target)]) {
      const prior = reserved.get(key);
      reserved.set(key, prior === undefined || prior === id ? id : null);
    }
  };
  for (const [id, paths] of vaultPaths(config, courses, directories)) {
    for (const target of paths) reserve(target, id);
  }
  reserve(path.join(config.downloadDir, '_archive'));
  for (const course of courses) {
    const raw = rawCourseDirectory(config, course);
    reserve(raw);
    reserve(path.join(raw, '_course-data'));
    reserve(path.join(raw, 'recordings'));
  }
  return selected.map(course => {
    const directory = resolveCourseDirectory(course, config, directories);
    const destination = path.join(directory, 'MyAberdeen');
    const relative = path.relative(root, directory).split(path.sep);
    if (relative.some(part => part.toLowerCase() === 'myaberdeen')) throw new Error('Cannot nest courses in a generated directory.');
    checkDirectories(root, destination);
    checkVaultPath(destination, config.downloadDir);
    for (let parent = destination; isWithin(parent, root); parent = path.dirname(parent)) checkPath(parent);
    for (const location of new Set([pathKey(directory), resolvedKey(directory)])) {
      for (const [other, id] of reserved) {
        if (id === course.id) continue;
        if (other === location || isWithin(location, other) || isWithin(other, location)) {
          throw new Error('Conflicting course or export directories. Configure distinct courseDirectories before merging.');
        }
      }
    }
    reserve(directory, course.id);
    const notes = noteNames.map(name => {
      const target = path.join(destination, name);
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink()) throw new Error('Refusing a linked vault note: ' + target);
      checkPath(target);
      const key = JSON.stringify([owner, course.id, ...relative, name]);
      return { target, name, key, previous: previousNote(target, key) };
    });
    return { course, directory, notes, owner };
  });
}

function publishNote(root: string, note: PlannedNote, body: string, verify: () => void) {
  const { target, previous, key } = note;
  const directory = path.dirname(target);
  checkDirectories(root, directory, true);
  if (previousNote(target, key) !== previous) throw new Error('Vault destination changed. Preview again.');
  if (previous === hash(body)) return;
  const temporary = path.join(directory, '.' + randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  let staged: fs.BigIntStats | undefined;
  const stillOurs = () => {
    const current = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    return staged?.ino && current?.isFile() && current.dev === staged.dev && current.ino === staged.ino;
  };
  let cleanupError: unknown;
  try {
    try {
      staged = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    checkDirectories(root, directory);
    if (!stillOurs() || !fs.readFileSync(temporary).equals(Buffer.from(body))) throw new Error('Cannot verify staged vault note.');
    if (previousNote(target, key) !== previous) throw new Error('Vault destination changed. Preview again.');
    verify();
    if (previous) fs.renameSync(temporary, target);
    else fs.linkSync(temporary, target);
  } finally {
    try { if (stillOurs()) fs.unlinkSync(temporary); } catch (error) { cleanupError = error; }
  }
  if (cleanupError) throw cleanupError;
}

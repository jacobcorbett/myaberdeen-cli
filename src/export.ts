import { checkCourseOutput, checkDestination, checkOutput, exportWriter, ownDestination, pathKey, requireOwner, resolvedKey } from './ownership.ts';
import path from 'node:path';
import fs from 'node:fs';
import { type DirectoryCourse, type PathConfig, isWithin, rawCourseDirectory, vaultPaths } from './course-paths.ts';
import { isRecord } from './io.ts';
import { checkedRow, parseObject } from './archive-state.ts';
import type { ArchiveDatabase } from './database.ts';
import type { Config } from './types.ts';
import { getAssessmentReviews, renderAssessmentReviews } from './assessment-reviews.ts';
import { readRosters, renderRosters } from './roster.ts';
import { exportRecordings } from './panopto-data.ts';

const DATASETS = [
  ['content', 'content.json'],
  ['announcements', 'announcements.json'],
  ['grades', 'grades.json'],
  ['schedules', 'schedule.json'],
  ['conversations', 'conversations.json'],
  ['messages', 'messages.json'],
  ['discussion_posts', 'discussion-posts.json']
] as const;

interface IndexEntry {
  id: string;
  courseCode: string | null;
  name: string | null;
  term: string | null;
  directory: string;
  counts: Record<string, number>;
}

function isIndexEntry(value: unknown): value is IndexEntry {
  return isRecord(value) && typeof value.id === 'string' && typeof value.directory === 'string'
    && [value.courseCode, value.name, value.term].every(field => field === null || typeof field === 'string')
    && isRecord(value.counts) && Object.values(value.counts).every(count => typeof count === 'number');
}

function previousCourses(indexPath: string): IndexEntry[] {
  const { courses = [] } = parseObject(fs.readFileSync(indexPath, 'utf8'));
  if (!Array.isArray(courses) || !courses.every(isIndexEntry)) throw new Error('Invalid course archive index.');
  return courses;
}

type ExportConfig = PathConfig & Pick<Config, 'downloadDir' | 'databasePath'>;

function checkGenerated(directory: string) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error('Unsafe generated directory in downloadDir. Use a new private folder.');
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) checkGenerated(file);
    else if (!entry.isFile() || fs.lstatSync(file).nlink !== 1) {
      throw new Error('Linked or unsafe generated output in downloadDir. Use a new private folder.');
    }
  }
}

export function planExport(database: ArchiveDatabase | null, config: PathConfig & Pick<Config, 'downloadDir'>,
  courseIds?: readonly string[], incoming?: readonly DirectoryCourse[]) {
  const root = config.downloadDir;
  const archiveDirectory = checkOutput(root, path.join(root, '_archive'));
  checkGenerated(archiveDirectory);
  const indexPath = path.join(archiveDirectory, 'index.json');
  const previous = fs.existsSync(indexPath) ? previousCourses(indexPath) : [];
  const courses = database?.db.prepare('SELECT * FROM courses ORDER BY term_name DESC, course_code').all()
    .map(row => checkedRow(row, { id: 'text', course_code: 'text?', name: 'text?', term_name: 'text?', json: 'text' }))
    .map(course => ({ course, courseDirectory: rawCourseDirectory(config, course) })) ?? [];
  const vault = vaultPaths(config, [...courses.map(entry => entry.course), ...(incoming ?? [])]);
  const reservations = new Set<string>();
  for (const paths of vault.values()) for (const target of paths) reservations.add(resolvedKey(target));
  const checkVault = (directory: string) => {
    if (!reservations.size) return;
    const key = resolvedKey(directory);
    for (const target of reservations) {
      if (target === key || isWithin(key, target) || isWithin(target, key)) {
        throw new Error('Conflicting vault and raw export paths. Preserve both folders and separate linked destinations.');
      }
    }
  };
  checkVault(archiveDirectory);
  const destinations = new Map<string, Set<string>>();
  const checked = new Set<string>();
  const reserve = (id: string, directory: string) => {
    const parts = path.relative(root, directory).split(path.sep);
    if (parts.length !== 2 || ['_ARCHIVE', '_PANOPTO-MEDIA', '.MYAB-EXPORTS'].includes(parts[0].toUpperCase())) throw new Error('Invalid course archive directory.');
    checkOutput(root, directory);
    for (const key of [pathKey(directory), resolvedKey(directory)]) {
      const owners = destinations.get(key) ?? new Set<string>();
      owners.add(id);
      destinations.set(key, owners);
    }
    if (!checked.has(directory)) {
      checkGenerated(path.join(directory, '_course-data'));
      checkGenerated(path.join(directory, 'recordings'));
      checked.add(directory);
    }
  };
  for (const item of previous) reserve(item.id, path.resolve(root, item.directory));
  for (const { course, courseDirectory } of courses) reserve(course.id, courseDirectory);
  const planned = courses.filter(({ course }) => !courseIds || courseIds.includes(course.id));
  const checkCourse = (course: DirectoryCourse) => {
    const directory = rawCourseDirectory(config, course);
    reserve(course.id, directory);
    checkVault(directory);
    if ([pathKey(directory), resolvedKey(directory)].some(key => destinations.get(key)?.size !== 1)) {
      throw new Error('Conflicting course export directories. Preserve the archive. Check the live course codes and terms, then retry the corrected course separately. Use a separate archive if the conflict persists.');
    }
    checkCourseOutput(database?.db, root, directory, course.id);
  };
  for (const course of incoming ?? planned.map(entry => entry.course)) checkCourse(course);
  return { archiveDirectory, indexPath, planned, previous, checkCourse };
}

export function exportArchive(database: ArchiveDatabase, config: ExportConfig, { courseIds }: { courseIds?: readonly string[] } = {}) {
  checkDestination(config.downloadDir, requireOwner(database.db));
  const { archiveDirectory, indexPath, planned, previous } = planExport(database, config, courseIds);
  ownDestination(database.db, config.downloadDir);
  const write = exportWriter(database.db, config.downloadDir, config.databasePath);
  const writeJson = (target: string, value: unknown, id: string | null) => write(target, JSON.stringify(value, null, 2) + '\n', id);
  const index: IndexEntry[] = [];
  for (const { course, courseDirectory } of planned) {
    checkCourseOutput(database.db, config.downloadDir, courseDirectory, course.id, true);
    const writeData = (target: string, value: unknown) => writeJson(target, value, course.id);
    const writeText = (target: string, value: string) => write(target, value, course.id);
    const dataDirectory = checkOutput(config.downloadDir, path.join(courseDirectory, '_course-data'));
    fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    const counts: Record<string, number> = {};
    writeData(path.join(dataDirectory, 'course.json'), parseObject(course.json));
    for (const [table, filename] of DATASETS) {
      const rows = database.db.prepare(`SELECT * FROM ${table} WHERE course_id=? ORDER BY rowid`).all(course.id)
        .map(row => {
          const { json } = checkedRow(row, { json: 'text' });
          const { last_seen_at, last_seen_run, detail_checked_at, ...provenance } = database.provenance(table, row);
          return { ...parseObject(json), _archive: provenance };
        });
      counts[table] = rows.length;
      writeData(path.join(dataDirectory, filename), rows);
    }
    writeData(path.join(dataDirectory, 'freshness.json'), { sections: database.sections(course.id), records: database.db.prepare('SELECT dataset,record_id,presence,last_seen_at,last_changed_at FROM record_state WHERE course_id=? ORDER BY dataset,record_id').all(course.id) });
    const rosters = readRosters(database, [course]);
    counts.roster_members = rosters[0].members.length;
    writeData(path.join(dataDirectory, 'roster.json'), rosters[0]);
    writeText(path.join(dataDirectory, 'roster.md'), renderRosters(rosters));
    const reviews = getAssessmentReviews(database, [course.id]);
    counts.assessment_reviews = reviews.length;
    writeData(path.join(dataDirectory, 'assessment-reviews.json'), reviews);
    writeText(path.join(dataDirectory, 'assessment-reviews.md'), renderAssessmentReviews(reviews));
    const files = database.db.prepare(`SELECT content_id,title,source_url,local_path,sha256,byte_size,synced_at
      FROM files WHERE course_id=? ORDER BY title`).all(course.id).map(row => {
        const { content_id } = checkedRow(row, { content_id: 'text' });
        return { ...row, _archive: database.fileState(course.id, content_id) };
      });
    counts.files = files.length;
    writeData(path.join(dataDirectory, 'files.json'), files);
    const recordings = exportRecordings(database, course.id, courseDirectory, config.downloadDir, write);
    counts.recordings = recordings.length;
    writeData(path.join(dataDirectory, 'recordings.json'), recordings);
    const relativeDirectory = path.relative(config.downloadDir, courseDirectory);
    index.push({
      id: course.id,
      courseCode: course.course_code,
      name: course.name,
      term: course.term_name,
      directory: relativeDirectory,
      counts
    });
  }
  fs.mkdirSync(archiveDirectory, { recursive: true, mode: 0o700 });
  if (courseIds && previous.length) {
    index.push(...previous.filter(c => !courseIds.includes(c.id)));
    index.sort((a, b) => a.id.localeCompare(b.id));
  }
  writeJson(indexPath, {
    exportedAt: new Date().toISOString(),
    database: config.databasePath,
    courses: index
  }, null);
  const totals = index.reduce<Record<string, number>>((sum, course) => {
    for (const [key, value] of Object.entries(course.counts)) sum[key] = (sum[key] || 0) + value;
    return sum;
  }, {});
  const lines = [
    '# MyAberdeen offline archive',
    '',
    `Exported: ${new Date().toISOString()}`,
    '',
    `Courses: ${index.length}  `,
    `Content records: ${totals.content || 0}  `,
    `Announcements: ${totals.announcements || 0}  `,
    `Grade records: ${totals.grades || 0}  `,
    `Messages: ${totals.messages || 0}  `,
    `Discussion posts: ${totals.discussion_posts || 0}  `,
    `File records: ${totals.files || 0}`,
    '',
    'Each course directory contains its downloaded files and a private `_course-data` directory with offline JSON.',
    '',
    '## Courses',
    '',
    ...index.map(course => `- ${course.courseCode} — ${course.name} (${course.term || 'No term'})`),
    ''
  ];
  write(path.join(archiveDirectory, 'README.md'), `${lines.join('\n')}\n`, null);
  return { courses: planned.length, directory: archiveDirectory };
}

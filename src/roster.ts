import { checkBlackboardResponse, getAllPages, hasId } from './api.ts';
import { checkedRow, parseObject, schemaVersion } from './archive-state.ts';
import type { ArchiveState, Provenance } from './archive-state.ts';
import { isRecord, throwIfAborted } from './io.ts';
import type { Course, CourseRow, JsonReader, SectionStatus } from './types.ts';

type RosterCourse = Pick<Course, 'id' | 'courseId'> & Partial<Pick<CourseRow, 'course_code'>>;
interface RosterSync {
  session: JsonReader;
  database: Pick<ArchiveState, 'db' | 'observe'>;
  course: Pick<Course, 'id'>;
  signal?: AbortSignal;
}

export function migrateRoster(archive: Pick<ArchiveState, 'db'>) {
  if (schemaVersion(archive.db) >= 5) return;
  archive.db.exec('BEGIN IMMEDIATE');
  try {
    archive.db.exec(`CREATE TABLE IF NOT EXISTS roster_members (
      course_id TEXT NOT NULL, id TEXT NOT NULL, synced_at TEXT NOT NULL,
      json TEXT NOT NULL, PRIMARY KEY(course_id,id));
    PRAGMA user_version=5; COMMIT;`);
  } catch (error) { archive.db.exec('ROLLBACK'); throw error; }
}

// Keep only register identity/display fields, never the expanded account profile,
// contact details, accommodations, avatars or permission payloads.
function roleLabel(role: string, name: unknown) {
  if (typeof name === 'string' && name) return name;
  if (isRecord(name) && typeof name.name === 'string' && name.name) return name.name;
  const key = isRecord(name) && name.languageKey;
  if (typeof key === 'string' && key && !/^[\w.-]+\.name$/.test(key)) return key;
  // Standard Blackboard roles; custom/localised keys otherwise remain identifiers.
  const standard = new Map([['S', 'Student'], ['P', 'Instructor'], ['T', 'Teaching assistant'], ['B', 'Course builder'], ['G', 'Grader'], ['U', 'Guest']]);
  return standard.get(role) || role;
}

export function normaliseRoster(items: readonly unknown[], courseId: string) {
  const ids = new Set<string>(), users = new Set<string>();
  const string = (value: unknown) => typeof value === 'string' ? value : '';
  return items.map(item => {
    if (!hasId(item) || item.courseId !== courseId ||
        typeof item.userId !== 'string' || !item.userId || !hasId(item.user) || item.user.id !== item.userId ||
        ids.has(item.id) || users.has(item.userId) || typeof item.role !== 'string' || !item.role) {
      throw new Error('Incomplete or inconsistent Class Register; previous snapshot retained.');
    }
    checkBlackboardResponse(item.user, item.courseRole);
    const givenName = string(item.user.givenName), familyName = string(item.user.familyName);
    // preferredDisplayName is an enum (for example GIVEN_NAME), not a name.
    const displayName = [givenName, familyName].filter(Boolean).join(' ');
    if (!displayName) throw new Error('Class Register member has no display name; previous snapshot retained.');
    ids.add(item.id); users.add(item.userId);
    const courseRole = isRecord(item.courseRole) ? item.courseRole : undefined;
    return { id: item.id, courseId, userId: item.userId, givenName, familyName, displayName,
      pronouns: string(item.user.pronouns), role: item.role,
      roleId: string(courseRole?.identifier),
      roleName: roleLabel(item.role, courseRole?.courseName) };
  });
}

export async function syncRoster({ session, database, course, signal }: RosterSync) {
  const route = `/learn/api/v1/courses/${encodeURIComponent(course.id)}/memberships?expand=user,courseRole&includeCount=true`;
  const members = normaliseRoster(await getAllPages(session, route, { signal }), course.id);
  throwIfAborted(signal);
  // Validate the entire paginated collection before replacing any member data.
  database.db.exec('BEGIN IMMEDIATE');
  try {
    const insert = database.db.prepare(`INSERT INTO roster_members VALUES(?,?,?,?)
      ON CONFLICT(course_id,id) DO UPDATE SET synced_at=excluded.synced_at,json=excluded.json`);
    const now = new Date().toISOString();
    for (const member of members) {
      insert.run(course.id, member.id, now, JSON.stringify(member));
      database.observe('roster_members', course.id, member.id, member);
    }
    database.db.exec('COMMIT');
  } catch (error) { database.db.exec('ROLLBACK'); throw error; }
}

export type RosterMember = ReturnType<typeof normaliseRoster>[number];
interface RosterDisplay {
  courseCode: string;
  section: { status: SectionStatus | 'never-checked'; checked_at?: string | null };
  members: (Pick<RosterMember, 'displayName' | 'pronouns' | 'roleName'> & { _archive: Provenance })[];
}

export function readRosters(database: Pick<ArchiveState, 'db' | 'sections' | 'provenance'>, courses: readonly RosterCourse[]) {
  const exists = database.db.prepare("SELECT 1 FROM sqlite_master WHERE name='roster_members'").get();
  return courses.map(course => {
    const section = database.sections(course.id).find(s => s.section === 'roster');
    const members = exists ? database.db.prepare('SELECT * FROM roster_members WHERE course_id=?').all(course.id)
      .map(row => {
        const { json, synced_at } = checkedRow(row, { json: 'text', synced_at: 'text' });
        const member: RosterMember = checkedRow(parseObject(json), {
          id: 'text', courseId: 'text', userId: 'text', givenName: 'text', familyName: 'text',
          displayName: 'text', pronouns: 'text', role: 'text', roleId: 'text', roleName: 'text'
        });
        return { ...member, archivedAt: synced_at, _archive: database.provenance('roster_members', row) };
      })
      .sort((a, b) => a.familyName.localeCompare(b.familyName) || a.givenName.localeCompare(b.givenName) || a.id.localeCompare(b.id)) : [];
    return { courseId: course.id, courseCode: course.course_code || course.courseId || course.id,
      section: section || { status: 'never-checked' as const, checked_at: null }, members };
  });
}

function text(value: string) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/[\\`*_{}[\]()#!|<>]/g, '\\$&');
}
export function renderRosters(rosters: readonly RosterDisplay[]) {
  return ['# Class Register', '',
    'Private cached membership data visible to your account. A complete API traversal covers only the members Blackboard exposes. Historical members are retained and labelled; failed refreshes preserve the previous snapshot.', '',
    ...rosters.flatMap(roster => [`## ${text(roster.courseCode)}`, '',
      `Section: ${text(roster.section.status)}. Checked: ${text(roster.section.checked_at || 'never')}.`, '',
      ...(roster.members.length ? roster.members.map(member =>
        `- ${text(member.displayName)}${member.pronouns ? ` (${text(member.pronouns)})` : ''} — ${text(member.roleName)} [${text(member._archive.presence)}]`) :
        [roster.section.status === 'completed' ? 'No members were returned by Blackboard.' : 'No cached members. Refresh this course with --roster; check section status before treating this as an empty register.']), '']), ''].join('\n');
}

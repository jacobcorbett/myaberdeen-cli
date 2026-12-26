import type { Course, JsonReader } from './types.ts';
import { fingerprint, hash, isRecord, throwIfAborted } from './io.ts';

interface PageOptions {
  limit?: number;
  maxItems?: number;
  signal?: AbortSignal;
  distinctIds?: boolean;
}

export function reportedFailure(record: unknown) {
  return isRecord(record) && (record.error != null || record.success === false ||
    (record.errors != null && (!Array.isArray(record.errors) || record.errors.length > 0)));
}

export function checkBlackboardResponse(...records: unknown[]) {
  if (records.some(reportedFailure)) {
    throw new Error('Blackboard reported an error. Retry the affected section.');
  }
}

export function pageMetadata(payload: unknown, offset: number) {
  const envelope = isRecord(payload) ? payload : undefined;
  checkBlackboardResponse(envelope, envelope?.paging);
  const paging = envelope?.paging;
  if (paging != null && !isRecord(paging)) throw new Error('Unexpected pagination metadata.');
  if (paging?.offset != null && paging.offset !== offset) throw new Error('Unexpected pagination offset.');
  let minimum = 0;
  for (const count of [paging?.count, envelope?.totalCount]) {
    if (count == null) continue;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new Error('Invalid pagination count.');
    minimum = Math.max(minimum, count);
  }
  return { minimum, next: paging?.nextPage };
}

function hasNextPage(next: unknown, expectedOffset: number) {
  if (next == null || next === false || next === '') return false;
  if (next === true) return true;
  if (typeof next !== 'string') throw new Error('Invalid pagination continuation.');
  let url: URL;
  try { url = new URL(next, 'https://placeholder.invalid'); }
  catch { throw new Error('Invalid pagination continuation.'); }
  const offsets = url.searchParams.getAll('offset');
  if (offsets.length && (offsets.length !== 1 || !/^\d+$/.test(offsets[0]) || Number(offsets[0]) !== expectedOffset)) {
    throw new Error('Unexpected pagination continuation offset.');
  }
  return true;
}

export async function getAllPages(session: JsonReader, route: string, { limit = 100, maxItems = 20_000, signal, distinctIds = false }: PageOptions = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxItems) || maxItems < 1) throw new Error('Invalid pagination limits.');
  const output: Record<string, unknown>[] = [], pages = new Set<string>();
  const ids = new Set<string>();
  let offset = 0, minimum = 0, promised = false;
  while (true) {
    throwIfAborted(signal);
    const url = new URL(route, 'https://placeholder.invalid');
    url.searchParams.set('limit', String(limit)); url.searchParams.set('offset', String(offset));
    const payload = await session.getJson(`${url.pathname}${url.search}`);
    const envelope = isRecord(payload) ? payload : undefined;
    const page: unknown = Array.isArray(payload) ? payload : envelope?.results;
    if (!Array.isArray(page) || !page.every(isRecord)) throw new Error(`Unexpected pagination response for ${url.pathname}; archive completeness is unknown.`);
    for (const item of page) checkBlackboardResponse(item);
    const signature = hash(JSON.stringify(page.map(item => item.id || [fingerprint(item)])));
    if (page.length && pages.has(signature)) throw new Error(`Pagination made no progress for ${url.pathname}.`);
    pages.add(signature);
    if (output.length + page.length > maxItems) throw new Error(`Pagination limit reached for ${url.pathname}; results are incomplete.`);
    output.push(...page);
    const metadata = pageMetadata(payload, offset);
    const next = hasNextPage(metadata.next, output.length);
    minimum = Math.max(minimum, metadata.minimum);
    if (distinctIds) {
      for (const item of page) {
        if (!hasId(item)) throw new Error('Missing or invalid pagination record ID.');
        ids.add(item.id);
      }
    }
    if (!page.length && (promised || next || output.length < minimum)) throw new Error('Pagination ended before the advertised results.');
    if (page.length < limit && output.length >= minimum && !next) {
      if (distinctIds && ids.size < minimum) throw new Error('Overlapping pages do not cover the advertised results.');
      return output;
    }
    promised = next;
    offset += page.length;
  }
}
export function hasId(value: unknown): value is Record<string, unknown> & { id: string } {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0 && value.id.isWellFormed();
}

export function isCourseId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && id !== '.' && id !== '..' && id.isWellFormed() && !id.includes('\0');
}

export function isCourse(value: unknown): value is Course {
  if (!hasId(value) || !isCourseId(value.id)) return false;
  return ['courseId', 'externalId'].every(key => value[key] === undefined || value[key] === '' || isCourseId(value[key]))
    && ['name', 'termId'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.isAvailable === undefined || typeof value.isAvailable === 'boolean')
    && [value.availability, value.effectiveAvailability].every(field => field === undefined || (isRecord(field)
      && (field.available === undefined || typeof field.available === 'string' || typeof field.available === 'boolean')));
}

export function normaliseCourse(value: unknown): Course | null {
  checkBlackboardResponse(value);
  if (isCourse(value)) return value;
  if (!hasId(value)) return null;
  const course = { ...value };
  for (const key of ['courseId', 'externalId', 'name', 'termId', 'isAvailable', 'availability', 'effectiveAvailability']) {
    if (course[key] === null) delete course[key];
  }
  for (const key of ['availability', 'effectiveAvailability']) {
    const field = course[key];
    if (isRecord(field) && field.available === null) {
      const { available, ...rest } = field;
      course[key] = rest;
    }
  }
  return isCourse(course) ? course : null;
}

export function accountId(value: unknown) {
  if (typeof value !== 'string' || !value || !value.isWellFormed() || /[\s\p{Cc}\p{Cf}]/u.test(value) || value === '.' || value === '..') {
    throw new Error('Invalid Blackboard account ID. Sign in again with myab login.');
  }
  return value;
}

export async function currentUser(session: JsonReader) {
  const user = await session.getJson('/learn/api/v1/users/me?expand=systemRoles,insRoles');
  checkBlackboardResponse(user);
  if (!hasId(user)) throw new Error('Blackboard returned no account ID.');
  accountId(user.id);
  return user;
}

export async function getAccountOverview(session: JsonReader) {
  const user = await currentUser(session);
  const memberships = await getAllPages(session, `/learn/api/v1/users/${encodeURIComponent(user.id)}/memberships?expand=course.effectiveAvailability,course.permissions,courseRole&includeCount=true`, { limit: 200 });
  const terms = (await getAllPages(session, '/learn/api/v1/terms', { limit: 200 })).map(term => {
    if (!hasId(term) || (term.name != null && typeof term.name !== 'string')) throw new Error('Unexpected Blackboard term.');
    return { ...term, id: term.id, name: term.name };
  });
  for (const membership of memberships) {
    for (const source of [membership, membership.courseMembership]) {
      if (isRecord(source) && 'userId' in source && source.userId !== user.id) throw new Error('Unexpected Blackboard membership account. Sign in again.');
    }
  }
  return { user, memberships, terms };
}
export function courseFromMembership(membership: unknown): Course | null {
  if (!isRecord(membership)) return null;
  const nested = membership.courseMembership;
  checkBlackboardResponse(membership, nested);
  const alternate = isRecord(nested) ? nested.course : undefined;
  const course = membership.course ?? alternate;
  if (course == null) return null;
  const normalised = normaliseCourse(course);
  if (!normalised || 'course' in normalised || 'courseMembership' in normalised
    || (membership.course != null && alternate != null && normaliseCourse(alternate)?.id !== normalised.id)) {
    throw new Error('Unexpected Blackboard course in membership.');
  }
  for (const source of [membership, nested]) {
    if (isRecord(source) && source.courseId != null && source.courseId !== normalised.id) {
      throw new Error('Unexpected Blackboard course in membership.');
    }
  }
  return normalised;
}

type CourseIdentity = Pick<Course, 'id' | 'courseId' | 'externalId'> & { course_code?: string | null; name?: string | null };
export type CourseQuery = string | readonly string[] | { profile: readonly string[]; codes?: readonly string[] } | null;

export function courseCode(course?: Partial<CourseIdentity> | null) { return course?.courseId || course?.externalId || course?.course_code || course?.id || 'unknown-course'; }

type Membership<T> = T | { course: T } | { courseMembership: { course: T } };

export function selectCourseIds<T extends CourseIdentity>(courses: readonly T[], ids: readonly string[], profile = false) {
  const requested = new Set(ids);
  const matches = courses.filter(course => requested.has(course.id));
  if (!requested.size || !ids.every(isCourseId) || matches.length !== requested.size
    || new Set(matches.map(course => course.id)).size !== requested.size) {
    const action = profile ? 'Run myab setup or declare confirmed manual codes in profileCodes.' : 'Repeat the original selection.';
    throw new Error(`The saved course selection needs a unique match for every exact ID. ${action}`);
  }
  return matches;
}

export function selectCourses<T extends CourseIdentity>(memberships: readonly Membership<T>[], query?: CourseQuery): T[] {
  const courses = memberships.map(m => 'course' in m ? m.course : 'courseMembership' in m ? m.courseMembership.course : m)
    .filter(c => c.id);
  if (courses.some(course => !isCourseId(course.id))) throw new Error('Invalid course ID in selection.');
  if (query && typeof query === 'object' && 'profile' in query) {
    const ids = query.profile.map(entry => {
      if (query.codes && !query.codes.includes(entry)) return entry;
      const code = entry.trim().toLowerCase();
      const matches = courses.filter(c => (c.courseId || c.externalId || c.course_code)?.toLowerCase() === code);
      if (!query.codes) {
        if (matches.some(c => c.id !== entry)) throw new Error('Confirm the saved course selection with myab setup or declare manual codes in profileCodes.');
        return entry;
      }
      if (!code || matches.length !== 1) {
        throw new Error('A saved course selection needs a unique full code. Check myab courses or repeat setup.');
      }
      return matches[0].id;
    });
    return selectCourseIds(courses, ids, true);
  }
  if (!query || !query.length) return courses;
  const selected = new Set<string>();
  const identifiers = (c: CourseIdentity) => [c.id, c.courseId, c.externalId, c.course_code].filter(Boolean).map(v => String(v).toLowerCase());
  for (const term of typeof query === 'string' ? [query] : query) {
    const needle = String(term).trim().toLowerCase();
    if (!needle) throw new Error('A course selector cannot be empty.');
    let matches = courses.filter(c => identifiers(c).includes(needle));
    if (!matches.length) matches = courses.filter(c => [...identifiers(c), String(c.name || '').toLowerCase()].some(v => v.includes(needle)));
    if (!matches.length) throw new Error(`No course matched “${term}”.`);
    for (const match of matches) selected.add(match.id);
  }
  return courses.filter(c => selected.has(c.id));
}
export function normaliseAvailability(course: Partial<Course>): 0 | 1 | null {
  const value = course.effectiveAvailability?.available ?? course.isAvailable ?? course.availability?.available;
  if (value === true || value === 'Yes') return 1;
  if (value === false || value === 'No' || value === 'Disabled') return 0;
  return null;
}

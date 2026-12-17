import type { Course, JsonReader } from './types.ts';
import { fingerprint, isRecord, throwIfAborted } from './io.ts';

interface PageOptions {
  limit?: number;
  maxItems?: number;
  signal?: AbortSignal;
}

export async function getAllPages(session: JsonReader, route: string, { limit = 100, maxItems = 20_000, signal }: PageOptions = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(maxItems) || maxItems < 1) throw new Error('Invalid pagination limits.');
  const output: Record<string, unknown>[] = [], pages = new Set<string>();
  let offset = 0;
  while (true) {
    throwIfAborted(signal);
    const url = new URL(route, 'https://placeholder.invalid');
    url.searchParams.set('limit', String(limit)); url.searchParams.set('offset', String(offset));
    const payload = await session.getJson(`${url.pathname}${url.search}`);
    const envelope = isRecord(payload) ? payload : undefined;
    const page: unknown = Array.isArray(payload) ? payload : envelope?.results;
    if (!Array.isArray(page) || !page.every(isRecord)) throw new Error(`Unexpected pagination response for ${url.pathname}; archive completeness is unknown.`);
    const signature = fingerprint(page.map(item => item.id ?? item));
    if (page.length && pages.has(signature)) throw new Error(`Pagination made no progress for ${url.pathname}.`);
    pages.add(signature);
    if (output.length + page.length > maxItems) throw new Error(`Pagination limit reached for ${url.pathname}; results are incomplete.`);
    output.push(...page);
    const paging = envelope?.paging;
    if (paging != null && !isRecord(paging)) throw new Error(`Unexpected pagination metadata for ${url.pathname}.`);
    const total = paging?.count ?? envelope?.totalCount;
    if (total != null && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)) {
      throw new Error(`Invalid pagination count for ${url.pathname}; archive completeness is unknown.`);
    }
    if (page.length < limit && !(typeof total === 'number' && total > output.length) && !paging?.nextPage) return output;
    if (!page.length) throw new Error(`Pagination ended before the advertised total for ${url.pathname}.`);
    offset += page.length;
  }
}
export function hasId(value: unknown): value is Record<string, unknown> & { id: string } {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0;
}

export function isCourse(value: unknown): value is Course {
  if (!hasId(value)) return false;
  return ['courseId', 'externalId', 'name', 'termId'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.isAvailable === undefined || typeof value.isAvailable === 'boolean')
    && [value.availability, value.effectiveAvailability].every(field => field === undefined || (isRecord(field)
      && (field.available === undefined || typeof field.available === 'string' || typeof field.available === 'boolean')));
}

export function normaliseCourse(value: unknown): Course | null {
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

export async function getAccountOverview(session: JsonReader) {
  const user = await session.getJson('/learn/api/v1/users/me?expand=systemRoles,insRoles');
  if (!hasId(user)) throw new Error('Blackboard returned no account ID.');
  const memberships = await getAllPages(session, `/learn/api/v1/users/${encodeURIComponent(user.id)}/memberships?expand=course.effectiveAvailability,course.permissions,courseRole&includeCount=true`, { limit: 200 });
  const terms = (await getAllPages(session, '/learn/api/v1/terms', { limit: 200 })).map(term => {
    if (!hasId(term) || (term.name != null && typeof term.name !== 'string')) throw new Error('Unexpected Blackboard term.');
    return { ...term, id: term.id, name: term.name };
  });
  return { user, memberships, terms };
}
export function courseFromMembership(membership: unknown): Course | null {
  if (!isRecord(membership)) return null;
  const nested = membership.courseMembership;
  const course = membership.course || (isRecord(nested) && nested.course);
  if (!course) return null;
  const normalised = normaliseCourse(course);
  if (!normalised) throw new Error('Unexpected Blackboard course in membership.');
  return normalised;
}

type CourseIdentity = Pick<Course, 'id' | 'courseId' | 'externalId'> & { course_code?: string | null; name?: string | null };
type CourseQuery = string | readonly string[] | null;

export function courseCode(course?: Partial<CourseIdentity> | null) { return course?.courseId || course?.externalId || course?.course_code || course?.id || 'unknown-course'; }

type Membership<T> = T | { course: T } | { courseMembership: { course: T } };

export function selectCourseIds<T extends CourseIdentity>(courses: readonly T[], ids: readonly string[]) {
  const requested = new Set(ids);
  const matches = courses.filter(course => requested.has(course.id));
  if (!requested.size || new Set(matches.map(course => course.id)).size !== requested.size) {
    throw new Error('The saved course selection is empty or no longer available. Repeat the original selection.');
  }
  return matches;
}

export function selectCourses<T extends CourseIdentity>(memberships: readonly Membership<T>[], query?: CourseQuery): T[] {
  const courses = memberships.map(m => 'course' in m ? m.course : 'courseMembership' in m ? m.courseMembership.course : m)
    .filter(c => c.id);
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

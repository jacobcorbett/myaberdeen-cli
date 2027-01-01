import fs from 'node:fs';
import path from 'node:path';
import type { Config, Course, CourseRow } from './types.ts';

export type PathConfig = Partial<Pick<Config, 'vaultRoot' | 'academicStartYear' | 'courseAliases' | 'courseDirectories'>>;
export type DirectoryCourse = Pick<CourseRow, 'id' | 'course_code' | 'name' | 'term_name'>;

export function safeFilename(value: string | null | undefined, fallback = 'untitled') {
  const cleaned = String(value || fallback)
    .normalize('NFKC')
    // Control characters are deliberately replaced in filenames.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[. -]+|[. ]+$/g, '')
    .slice(0, 180);
  let bounded = cleaned;
  while (Buffer.byteLength(bounded) > 180) bounded = bounded.slice(0, -1);
  return bounded || 'untitled';
}

export function baseCourseCode(value: string | null | undefined, config: Pick<Config, 'courseAliases'> = {}) {
  const text = String(value || '');
  const alias = config.courseAliases?.[text] || config.courseAliases?.[text.replace(/_\d{2}$/, '')];
  return alias || text.match(/^([A-Z]{2}(?:\d{4}|\d{3}[A-Z]))_\d{2}$/)?.[1] || text;
}
export function academicYear(termName: string | null | undefined, config: Pick<Config, 'academicStartYear'> = {}) {
  const term = String(termName).match(/(20\d{2})\s*[-/–]\s*(20\d{2}|\d{2})(?!\d)/);
  if (!term) return 'Unsorted';
  if (config.academicStartYear !== undefined && Number.isInteger(config.academicStartYear)) return `Year ${Number(term[1]) - config.academicStartYear + 1}`;
  return `${term[1]}-${term[2].slice(-2)}`;
}
export function courseDirectories(uniRoot: string) {
  if (!fs.lstatSync(uniRoot).isDirectory()) throw new Error('Uni must be a real directory, not a link.');
  const result = Object.assign(new Map<string, string>(), {
    owners: new Map<string, Set<string>>(),
    customOwners: new Map<string, string>()
  });
  const pending = [uniRoot];
  const visited = new Set<string>();
  const canonical = process.platform === 'win32' ? fs.realpathSync.native(uniRoot) : undefined;
  const checkDirectory = (directory: string) => {
    const state = fs.lstatSync(directory, { bigint: true });
    if (!state.isDirectory()) throw new Error('Unexpected directory link.');
    if (canonical && path.relative(canonical, fs.realpathSync.native(directory)) !== path.relative(uniRoot, directory)) {
      throw new Error('Unexpected vault alias.');
    }
    if (state.ino) {
      const key = state.dev + ':' + state.ino;
      if (visited.has(key)) throw new Error('Repeated vault directory.');
      visited.add(key);
    }
  };
  while (pending.length) {
    const directory = pending.pop()!;
    try {
      checkDirectory(directory);
      const parts = path.relative(uniRoot, directory).split(path.sep);
      const moduleFolder = parts.length === 3 && parts[1] === 'Courses' && parts[0] !== 'University Resources';
      if (moduleFolder) {
        const code = parts[2].match(/^([A-Z]{2}(?:\d{4}|\d{3}[A-Z]))\b/)?.[1];
        if (code) result.set(`${parts[0]}:${code}`, directory);
      }
      for (const entry of fs.readdirSync(directory, { withFileTypes: true }).reverse()) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const target = path.join(directory, entry.name);
        if (entry.name.toLowerCase() !== 'myaberdeen') {
          pending.push(target);
          continue;
        }
        if (directory === uniRoot) continue;
        checkDirectory(target);
        const index = path.join(target, 'Index.md');
        if (!fs.lstatSync(index, { throwIfNoEntry: false })?.isFile()) continue;
        const owner = fs.readFileSync(index, 'utf8').match(/^- Blackboard course ID: `([^`\r\n]+)`\r?$/m)?.[1];
        if (!owner) continue;
        if (moduleFolder || (parts.length === 2 && parts[0] === 'University Resources')) {
          const owned = result.owners.get(owner) ?? new Set<string>();
          owned.add(directory);
          result.owners.set(owner, owned);
        } else result.customOwners.set(directory, owner);
      }
    } catch (cause) {
      throw new Error('Cannot check vault directory ' + directory + '. Restore read access and check for directory links before retrying.', { cause });
    }
  }
  return result;
}
export type CourseDirectories = ReturnType<typeof courseDirectories>;

export function resolveCourseDirectory(course: DirectoryCourse, config: PathConfig, directories: CourseDirectories) {
  if (!config.vaultRoot) throw new Error('Configure a vault before resolving course directories.');
  const uniRoot = path.join(config.vaultRoot, 'Uni');
  const explicit = config.courseDirectories?.[course.id];
  if (explicit) {
    const target = path.resolve(uniRoot, explicit);
    const relative = path.relative(uniRoot, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Configured course directory must be inside the university vault.');
    return target;
  }
  const owned = directories.owners?.get(course.id);
  if (owned && owned.size > 1) throw new Error(`Multiple generated directories declare course ${course.id}. Pin its destination with courseDirectories in local configuration.`);
  if (owned?.size === 1) return [...owned][0];
  return defaultCourseDirectory(course, config, directories);
}

export function defaultCourseDirectory(course: DirectoryCourse, config: PathConfig, directories?: CourseDirectories) {
  if (!config.vaultRoot) throw new Error('Configure a vault before resolving course directories.');
  const uniRoot = path.join(config.vaultRoot, 'Uni');
  const code = baseCourseCode(course.course_code, config);
  const year = academicYear(course.term_name, config);
  const key = `${year}:${code}`;
  const existing = directories?.get(key);
  if (existing !== undefined) return existing;
  // Existing Year N folders can be matched when the configured academic-year map is known.
  const isModule = /^[A-Z]{2}(?:\d{4}|\d{3}[A-Z])$/.test(code);
  const name = String(course.name || code).replace(/^\S+\s*\(\d{4}-\d{2}\):\s*/, '').trim();
  return isModule ? path.join(uniRoot, year, 'Courses', `${code} - ${safeFilename(name)}`)
    : path.join(uniRoot, 'University Resources', `${safeFilename(course.course_code)} - ${safeFilename(course.name)}-${safeFilename(course.id)}`);
}

export function liveDestination(course: Course, termName?: string | null): DirectoryCourse {
  return { id: course.id, course_code: course.courseId || course.externalId || course.id, name: course.name ?? '', term_name: termName || null };
}

export function rawCourseDirectory(config: Pick<Config, 'downloadDir'>, course: DirectoryCourse) {
  return path.join(config.downloadDir, safeFilename(course.term_name || 'No term'), safeFilename(course.course_code || course.id));
}

export const noteNames = ['Index.md', 'Content.md', 'Files.md', 'Recordings.md', 'Announcements.md', 'Gradebook.md',
  'Roster.md', 'Assessment-reviews.md', 'Messages.md', 'Discussions.md', 'Schedule.md'] as const;

export function isWithin(target: string, root: string) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function vaultPaths(config: PathConfig, courses: readonly DirectoryCourse[], directories?: CourseDirectories) {
  const paths = new Map<string, Set<string>>();
  if (!config.vaultRoot) return paths;
  const root = path.join(config.vaultRoot, 'Uni');
  if (!directories && fs.lstatSync(root, { throwIfNoEntry: false })) directories = courseDirectories(root);
  const reserve = (id: string, directory: string) => {
    if (!isWithin(directory, root)) throw new Error('Configured course directory must be inside the university vault.');
    const owned = paths.get(id) ?? new Set<string>();
    if (owned.has(directory)) return;
    paths.set(id, owned);
    owned.add(directory);
    const generated = path.join(directory, 'MyAberdeen');
    owned.add(generated);
    for (const name of noteNames) {
      const target = path.join(generated, name);
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) owned.add(target);
    }
  };
  for (const [id, owned] of directories?.owners ?? []) {
    for (const directory of owned) reserve(id, directory);
  }
  for (const [directory, id] of directories?.customOwners ?? []) reserve(id, directory);
  for (const [id, relative] of Object.entries(config.courseDirectories ?? {})) {
    reserve(id, path.resolve(root, relative));
  }
  const assigned = new Set([...paths.values()].flatMap(owned => [...owned]));
  for (const course of courses) {
    reserve(course.id, defaultCourseDirectory(course, config));
    if (!directories) continue;
    const matched = defaultCourseDirectory(course, config, directories);
    if (!assigned.has(matched) || (!config.courseDirectories?.[course.id] && !directories.owners.has(course.id))) {
      reserve(course.id, matched);
    }
  }
  return paths;
}

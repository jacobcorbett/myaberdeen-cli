import fs from 'node:fs';
import path from 'node:path';
import type { Config, CourseRow } from './types.ts';

type PathConfig = Pick<Config, 'vaultRoot' | 'academicStartYear' | 'courseAliases' | 'courseDirectories'>;
type DirectoryCourse = Pick<CourseRow, 'id' | 'course_code' | 'name' | 'term_name'>;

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
  const result = Object.assign(new Map<string, string>(), { owners: new Map<string, Set<string>>() });
  const rememberOwner = (target: string) => {
    const index = path.join(target, 'MyAberdeen', 'Index.md');
    if (!fs.existsSync(index) || !fs.lstatSync(index).isFile()) return;
    const owner = fs.readFileSync(index, 'utf8').match(/^- Blackboard course ID: `([^`\r\n]+)`\r?$/m)?.[1];
    if (!owner) return;
    const owned = result.owners.get(owner);
    if (owned) owned.add(target);
    else result.owners.set(owner, new Set([target]));
  };
  for (const year of fs.readdirSync(uniRoot)) {
    const root = year === 'University Resources' ? path.join(uniRoot, year) : path.join(uniRoot, year, 'Courses');
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    for (const name of fs.readdirSync(root)) {
      const target = path.join(root, name);
      if (!fs.statSync(target).isDirectory()) continue;
      if (year !== 'University Resources') {
        const code = name.match(/^([A-Z]{2}(?:\d{4}|\d{3}[A-Z]))\b/)?.[1];
        if (code) result.set(`${year}:${code}`, target);
      }
      rememberOwner(target);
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
  const code = baseCourseCode(course.course_code, config);
  const year = academicYear(course.term_name, config);
  const key = `${year}:${code}`;
  const existing = directories.get(key);
  if (existing !== undefined) return existing;
  // Existing Year N folders can be matched when the configured academic-year map is known.
  const isModule = /^[A-Z]{2}(?:\d{4}|\d{3}[A-Z])$/.test(code);
  const name = String(course.name || code).replace(/^\S+\s*\(\d{4}-\d{2}\):\s*/, '').trim();
  return isModule ? path.join(uniRoot, year, 'Courses', `${code} - ${safeFilename(name)}`)
    : path.join(uniRoot, 'University Resources', `${safeFilename(course.course_code)} - ${safeFilename(course.name)}-${safeFilename(course.id)}`);
}

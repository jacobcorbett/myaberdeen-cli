import { stripVTControlCharacters } from 'node:util';
import { clock, formatDuration } from './panopto-data.ts';
import { safeMessage } from './io.ts';
import type { changeRow } from './archive-state.ts';
import type { Caption, Recording } from './panopto-data.ts';
import type { CourseRow, SectionStatus } from './types.ts';

interface TerminalOutput {
  isTTY?: boolean;
  write(message: string): void;
}

type CourseLabel = Pick<CourseRow, 'id' | 'course_code'>;
type Change = Pick<ReturnType<typeof changeRow>, 'id' | 'course_id' | 'dataset' | 'kind' | 'title' | 'occurred_at'> & {
  record_id?: string;
};
interface CourseSummary {
  id: string;
  code: string | null;
  name: string | null;
  available?: CourseRow['available'];
  staleSections: readonly string[];
  inaccessibleSections: readonly string[];
  sectionFreshness: Record<string, { stale: boolean; status: SectionStatus | 'never-checked' }>;
  files: readonly { exists: boolean; id?: string; title: string | null; path?: string | null; presence?: string }[];
  recordings: readonly Pick<Recording, 'id'>[];
  recentChanges: readonly Pick<Change, 'kind'>[];
}

type Brief = { courses: readonly CourseSummary[]; cursor: number } | { counts: { courses: number; files: number } };
type RecordingSummary = Pick<Recording, 'id' | 'title' | 'duration'> & {
  courseId: string;
  presence: string;
  languages: readonly string[];
  matches?: readonly (Pick<Caption, 'start' | 'text'> & { language: string })[];
};

export function palette(stream: Pick<TerminalOutput, 'isTTY'> = process.stdout, env: NodeJS.ProcessEnv = process.env) {
  const colour = stream.isTTY && !Object.hasOwn(env, 'NO_COLOR') && env.TERM !== 'dumb';
  const paint = (code: string | number) => (value: string) => colour ? `\x1b[${code}m${value}\x1b[0m` : String(value);
  return { heading: paint('1;36'), bold: paint(1), good: paint(32), warning: paint(33), accent: paint(36) };
}

export function clean(value: unknown) {
  return stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' ');
}
export function plainText(text: string) {
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n')
    .replace(/(?![\t\n])[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ' ');
}
export function styledText(text: string, style = palette()) {
  return plainText(text).replace(/^#{1,3} .+$/gm, style.heading).replace(/^\[\d+:\d\d:\d\d\.\d{3}\]/gm, style.accent);
}
export function diagnostic(message: unknown, stream: TerminalOutput = process.stderr) {
  stream.write(`Error: ${safeMessage(clean(message))}\n`);
}
export function progress(message: string, stream: TerminalOutput = process.stderr) {
  if (stream.isTTY) stream.write(`${palette(stream).accent('›')} ${safeMessage(clean(message))}\n`);
}
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
function when(iso: string) {
  return clean(iso).replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d):\d\d(?:\.\d+)?Z$/, '$1 $2 UTC');
}
export function renderBrief(result: Brief, style = palette()) {
  if ('counts' in result) return `Legacy archive · ${count(result.counts.courses, 'course')} · ${count(result.counts.files, 'attachment')}\nRun myab repair to enable section checks.`;
  const lines = [style.heading(`Local archive · ${count(result.courses.length, 'course')} · cursor ${result.cursor}`)];
  for (const c of result.courses) {
    const stale = c.staleSections.length ? style.warning(`Stale metadata · ${c.staleSections.join(', ')}`) : style.good('Metadata checked');
    lines.push('', style.bold(`${clean(c.code || c.id)}  ${clean(c.name)}`) + (c.available === 0 ? style.warning('  unavailable') : ''),
      `  ${stale}`);
    if (c.inaccessibleSections.length) lines.push(style.warning(`  Inaccessible · ${c.inaccessibleSections.map(clean).join(', ')}`));
    const optional = Object.entries(c.sectionFreshness).filter(([key, value]) => value.stale && !c.staleSections.includes(key));
    if (optional.length) lines.push(style.warning(`  Stale checks · ${optional.map(([key, v]) => `${clean(key)} (${clean(v.status)})`).join(', ')}`));
    const local = c.files.filter(f => f.exists);
    const paths = new Set(local.map(f => f.path ?? f.title));
    const shared = paths.size < local.length ? ` (${count(local.length, 'attachment')})` : '';
    lines.push(`  ${count(paths.size, 'local file')}${shared} · ${count(c.recordings.length, 'archived recording')}`);
    for (const file of local.slice(0, 3)) lines.push(`    ${clean(file.title || file.id)}${file.presence === 'historical' ? ' [historical]' : ''}`);
    if (local.length > 3) lines.push(`    + ${local.length - 3} more`);
    if (local.length < c.files.length) lines.push(style.warning(`  ${c.files.length - local.length} missing locally`));
    const totals = new Map<string, number>();
    for (const row of c.recentChanges) totals.set(row.kind, (totals.get(row.kind) || 0) + 1);
    const recent = [...totals].map(([kind, n]) => `${n} ${kind === 'added' ? 'new' : clean(kind)}`);
    lines.push(`  Recent (last ${c.recentChanges.length}) · ${recent.join(' · ') || 'no recorded changes'}`);
  }
  return lines.join('\n');
}

function courseLabel(courses: readonly CourseLabel[], id: string) {
  return clean(courses.find(c => c.id === id)?.course_code || id);
}
export function renderChanges({ changes, nextCursor }: { changes: readonly Change[]; nextCursor: number | string },
  courses: readonly CourseLabel[], style = palette()) {
  const lines = [style.heading(`Local archive · ${count(changes.length, 'change')}`)];
  for (const row of changes) {
    const label = row.kind === 'added' ? style.good('new') : style.warning(clean(row.kind));
    lines.push(`#${row.id}  ${when(row.occurred_at)}  ${courseLabel(courses, row.course_id)}`,
      `  ${label} · ${clean(row.dataset).replaceAll('_', ' ')} · ${clean(row.title || row.record_id)}`);
  }
  lines.push(style.accent(`Next cursor · ${clean(nextCursor)}`));
  return lines.join('\n');
}

function languageLabel(language: string) {
  return /^\d+$/.test(language) ? `Language ID ${language}` : clean(language);
}
export function renderRecordings(records: readonly RecordingSummary[], courses: readonly CourseLabel[], search?: string, style = palette()) {
  if (!records.length) return search ? 'No matching archived recordings.' : 'No cached recordings. Check Panopto coverage with myab brief --json.';
  const lines = [style.heading(`${count(records.length, 'archived recording')}${search ? ` matching “${clean(search)}”` : ''}`)];
  for (const r of records) {
    lines.push('', style.bold(`${courseLabel(courses, r.courseId)}  ${clean(r.title)}`),
      `  ${formatDuration(r.duration)} · ${r.languages.map(languageLabel).join(', ') || 'no captions'} · ${clean(r.presence)}`,
      `  ID  ${clean(r.id)}`);
    if (r.matches?.length === 0) lines.push('  Metadata match only. No matching captions.');
    for (const m of r.matches || []) lines.push(`  ${style.accent(`[${clock(m.start)}]`)} ${languageLabel(m.language)}  ${clean(m.text)}`);
  }
  return lines.join('\n');
}

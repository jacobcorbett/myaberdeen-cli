import fs from 'node:fs';
import { createInterface, type Interface } from 'node:readline/promises';
import { atomicWrite, throwIfAborted } from './io.ts';
import { courseCode, isCourseId, normaliseAvailability } from './api.ts';
import { requireVault, expandHome, parseSettings } from './config.ts';
import { clean } from './terminal.ts';
import type { Config, Course } from './types.ts';
import type { CliOptions } from './cli-options.ts';

export type SetupCourse = Course & { term_name?: string | null };
interface SetupIO {
  owner?: string;
  ask?: (prompt: string) => Promise<string | undefined>;
  log?: (message: string) => void;
  signal?: AbortSignal;
}
export async function setup(config: Pick<Config, 'configPath'>, courses: SetupCourse[],
  options: Pick<CliOptions, 'course' | 'vault' | 'academicStartYear'> = {},
  { owner, ask, log = console.log, signal }: SetupIO = {}) {
  if (!courses.length) throw new Error('No course memberships were returned. No configuration was changed.');
  if (!options.course && !ask && !process.stdin.isTTY) throw new Error('Interactive setup needs a terminal. Run myab login, then myab setup; or use myab setup --course <exact-ID/code> (repeatable).');
  const before = fs.existsSync(config.configPath) ? fs.readFileSync(config.configPath, 'utf8') : null;
  const settings = parseSettings(before ?? '{}', config.configPath);
  let reader: Interface | undefined;
  try {
    let selected: SetupCourse[] | undefined;
    if (!options.course) {
      if (!ask) {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        reader = terminal;
        ask = prompt => terminal.question(prompt, { signal });
      }
      log('Choose the courses to include in --active. Memberships may include old courses; check the term.');
      courses.forEach((c, i) => log(clean(`${i + 1}. ${courseCode(c)} — ${c.name || ''} (${c.term_name || 'term unknown'})${normaliseAvailability(c) === 0 ? ' [unavailable]' : ''}`)));
      if (Array.isArray(settings.profiles?.current)) log(`Current selection: ${clean(settings.profiles.current.join(', '))}`);
      while (!selected) {
        const answer = await ask('Course numbers, separated by commas (blank cancels): ');
        if (typeof answer !== 'string') throw new Error('Setup input ended; configuration unchanged.');
        if (!answer.trim()) { log('Setup cancelled; configuration unchanged.'); return; }
        const entries = answer.trim().split(/[\s,]+/).filter(Boolean);
        if (!entries.length || entries.some(n => !/^\d+$/.test(n) || Number(n) < 1 || Number(n) > courses.length)) {
          log('Choose numbers from the course list, or leave blank to cancel.'); continue;
        }
        selected = entries.map(n => courses[Number(n) - 1]);
      }
    } else {
      selected = options.course.map(query => {
        if (!query.trim()) throw new Error('A course ID/code cannot be empty. No configuration was changed.');
        const matches = courses.filter(c => [c.id, c.courseId, c.externalId].some(v => String(v || '').toLowerCase() === query.trim().toLowerCase()));
        if (matches.length !== 1) throw new Error(`Course “${query}” must match exactly one ID/code from myab courses. No configuration was changed.`);
        return matches[0];
      });
    }
    if (options.vault !== undefined) {
      const expanded = normaliseInputPath(options.vault);
      requireVault({ vaultRoot: expanded });
      settings.vaultRoot = expanded;
    }
    if (options.academicStartYear !== undefined) settings.academicStartYear = options.academicStartYear;
    const courseIds = [...new Set(selected.map(c => c.id))];
    if (!courseIds.every(isCourseId)) throw new Error('Invalid course ID. No configuration was changed.');
    if (owner) settings.currentProfileOwner = owner;
    settings.profileCodes = { ...settings.profileCodes, current: [] };
    settings.profiles = { ...settings.profiles, current: courseIds };
    throwIfAborted(signal);
    const current = fs.existsSync(config.configPath) ? fs.readFileSync(config.configPath, 'utf8') : null;
    if (current !== before) throw new Error('Configuration changed during setup. Run setup again to preserve those changes.');
    atomicWrite(config.configPath, JSON.stringify(settings, null, 2) + '\n');
    log(`Saved ${courseIds.length} current courses to ${clean(config.configPath)}.`);
    log('Run myab paths and confirm downloadDir is private and unsynced. Even metadata checks export course records.');
    log('Next: myab check --active (metadata), then myab refresh --active (downloads too).');
  } finally { reader?.close(); }
}

export function normaliseInputPath(value: string, platform = process.platform) {
  let input = value.trim();
  if ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'"))) input = input.slice(1, -1);
  if (platform !== 'win32') input = input.replace(/\\([ ()&'"])/g, '$1');
  if (!input.trim()) throw new Error('Choose a nonempty path.');
  return expandHome(input);
}

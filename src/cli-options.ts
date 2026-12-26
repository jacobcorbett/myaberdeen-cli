import { OFFLINE_READ_COMMANDS } from './offline-reading.ts';
import type { Config } from './types.ts';
import { isRecord } from './io.ts';

const COMMON = ['course', 'term', 'profile', 'active', 'all', 'json'];
const READ = [...COMMON, 'format', 'id', 'search', 'limit'];
export const SHELLS = ['bash', 'zsh', 'fish', 'powershell'] as const;
export type Shell = typeof SHELLS[number];
export const ALLOWED = {
  announcements: READ, grades: READ, messages: READ, discussions: READ,
  'content-history': [...COMMON, 'enable', 'disable', 'id', 'version', 'keep', 'apply'],
  setup: ['course', 'vault', 'academic-start-year'],
  login: [], paths: [], help: [], version: [], demo: [], completion: [],
  'panopto-login': [],
  'panopto-sync': [...COMMON, 'headed', 'limit-recordings', 'folder', 'dry-run'],
  recordings: [...COMMON, 'search', 'format'],
  roster: [...COMMON, 'format'],
  'test-reviews': [...COMMON, 'id', 'format'],
  recording: [...COMMON, 'id'],
  transcript: [...COMMON, 'id', 'language', 'format'],
  'panopto-download': [...COMMON, 'id', 'headed', 'dry-run', 'max-bytes'],
  courses: [...COMMON, 'headed', 'limit-courses'],
  sync: [...COMMON, 'headed', 'limit-courses', 'limit-files', 'include-videos', 'download-files', 'dry-run', 'deep', 'roster', 'resume', 'extract', 'panopto', 'limit-recordings'],
  check: [...COMMON, 'confirm-archive-owner', 'headed', 'limit-courses', 'dry-run', 'deep', 'roster', 'resume', 'extract', 'panopto', 'limit-recordings'],
  download: [...COMMON, 'headed', 'limit-courses', 'limit-files', 'include-videos', 'dry-run', 'deep', 'roster', 'resume', 'extract', 'panopto', 'limit-recordings'],
  refresh: [...COMMON, 'headed', 'limit-courses', 'limit-files', 'include-videos', 'dry-run', 'deep', 'roster', 'resume', 'extract', 'panopto', 'limit-recordings'],
  export: [...COMMON, 'dry-run'], 'merge-vault': [...COMMON, 'dry-run', 'keep-duplicates'],
  extract: COMMON,
  status: [...COMMON, 'format'], brief: [...COMMON, 'format'], changes: [...COMMON, 'since', 'limit', 'format'], show: [...COMMON, 'id'],
  doctor: ['live', 'json', 'headed'], 'verify-files': COMMON,
  'relocate-files': [...COMMON, 'from', 'to', 'apply'], repair: ['json']
};
export type Command = keyof typeof ALLOWED;
const numbers = {
  'limit-courses': 'limitCourses', 'limit-files': 'limitFiles', limit: 'limit', resume: 'resume',
  'limit-recordings': 'limitRecordings', 'max-bytes': 'maxBytes', version: 'version', keep: 'keep',
  'academic-start-year': 'academicStartYear'
} as const;
const flags = {
  'confirm-archive-owner': 'confirmArchiveOwner', active: 'active', all: 'all', json: 'json', enable: 'enable', disable: 'disable', apply: 'apply',
  headed: 'headed', 'dry-run': 'dryRun', 'include-videos': 'includeVideos', 'download-files': 'downloadFiles',
  deep: 'deep', roster: 'roster', extract: 'extract', panopto: 'panopto', 'keep-duplicates': 'keepDuplicates', live: 'live'
} as const;
const strings = ['term', 'profile', 'since', 'id', 'from', 'to', 'folder', 'search', 'language', 'vault'] as const;
export const VALUES = new Set(['course', ...strings, 'format', ...Object.keys(numbers)]);
export type CliOptions = Partial<Record<typeof numbers[keyof typeof numbers], number>
  & Record<typeof flags[keyof typeof flags], boolean>
  & Record<typeof strings[number], string>> & {
    course?: string[];
    topic?: Command;
    shell?: Shell;
    format?: 'json' | 'text' | 'srt' | 'vtt';
  };

function knownKey<T extends object>(map: T, name: string): name is keyof T & string {
  return Object.hasOwn(map, name);
}

function parseOption(options: CliOptions, name: string, value: string | undefined, command: Command) {
  const duplicate = () => new Error(`--${name} was provided twice.`);
  if (knownKey(flags, name)) {
    const key = flags[name];
    if (options[key] !== undefined) throw duplicate();
    options[key] = true;
    return;
  }
  if (!value || value.startsWith('-')) throw new Error(`--${name} requires a value.`);
  if (name === 'course') {
    (options.course ??= []).push(value);
  } else if (knownKey(numbers, name)) {
    const key = numbers[name];
    if (options[key] !== undefined) throw duplicate();
    const n = Number(value);
    if (key === 'academicStartYear') {
      if (!Number.isInteger(n) || n < 1900 || n > 9999) throw new Error('--academic-start-year must be a four-digit year.');
    } else if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${key} must be a positive integer.`);
    options[key] = n;
  } else if (name === 'format') {
    if (options.format !== undefined) throw duplicate();
    if (command !== 'transcript' && value !== 'json' && value !== 'text') throw new Error(`${command} --format must be json or text.`);
    if (value !== 'json' && value !== 'text' && value !== 'srt' && value !== 'vtt') throw new Error('--format must be json, text, srt or vtt.');
    options.format = value;
  } else {
    const key = strings.find(key => key === name);
    if (!key) throw new Error(`Unsupported option for ${command}: --${name}`);
    if (options[key] !== undefined) throw duplicate();
    options[key] = value;
  }
}

export function parseArgs(args: string[]): { command: Command; options: CliOptions } {
  if (args.length === 1 && args[0] === '--version') return { command: 'version', options: {} };
  if (!args.length || ['-h', '--help'].includes(args[0])) return { command: 'help', options: {} };
  const command = args[0], options: CliOptions = {};
  if (!knownKey(ALLOWED, command)) throw new Error(`Unknown command: ${command}. Run: myab help`);
  if (args.includes('-h') || args.includes('--help')) return { command: 'help', options: { topic: command } };
  if (command === 'help' && args.length === 2 && knownKey(ALLOWED, args[1])) return { command, options: { topic: args[1] } };
  if (command === 'completion') {
    const shell = SHELLS.find(name => name === args[1]);
    if (args.length !== 2 || !shell) throw new Error(`Usage: myab completion <${SHELLS.join('|')}>`);
    return { command, options: { shell } };
  }
  for (let i = 1; i < args.length; i++) {
    const name = args[i].replace(/^--/, '');
    const allowed: readonly string[] = ALLOWED[command];
    if (!args[i].startsWith('--') || !allowed.includes(name)) throw new Error(`Unsupported option for ${command}: ${args[i]}`);
    parseOption(options, name, VALUES.has(name) ? args[++i] : undefined, command);
  }
  if (options.active) { if (options.profile) throw new Error('Choose --active or --profile.'); options.profile = 'current'; }
  if (options.all && (options.course || options.term || options.profile)) throw new Error('--all cannot be combined with a narrower selection.');
  if (command === 'sync' && options.includeVideos && !options.downloadFiles && !options.resume) throw new Error('--include-videos requires --download-files with sync.');
  if (options.confirmArchiveOwner && !options.course) throw new Error('--confirm-archive-owner requires an explicit --course.');
  if (options.resume && (options.course || options.term || options.profile || options.all)) throw new Error('--resume uses the original bounded selection.');
  if (['sync', 'check', 'download', 'refresh', 'export', 'merge-vault', 'relocate-files', 'extract', 'panopto-sync', 'panopto-download', 'recordings', 'recording', 'transcript', 'test-reviews', 'roster', 'content-history', ...OFFLINE_READ_COMMANDS].includes(command) && !options.all && !options.course && !options.term && !options.profile && !options.resume) throw new Error('Choose --course, --term, --profile, --active, or explicitly --all.');
  if (command === 'content-history') {
    if ([options.enable, options.disable, options.keep !== undefined, options.id !== undefined].filter(Boolean).length > 1) throw new Error('Choose one history action: --enable, --disable, --keep N or --id ID.');
    if (options.version && !options.id) throw new Error('--version requires --id.');
    if (options.apply && !options.keep) throw new Error('--apply requires --keep N.');
  }
  if (command === 'relocate-files' && (!options.from || !options.to)) throw new Error('relocate-files requires --from and --to.');
  if (['show', 'recording', 'transcript', 'panopto-download'].includes(command) && !options.id) throw new Error(`${command} requires --id and a course selection.`);
  if (['brief', 'status', 'changes', 'recordings'].includes(command) && options.json && options.format === 'text') throw new Error('Choose --json or --format text.');
  if (options.limitRecordings && ['sync', 'check', 'refresh', 'download'].includes(command) && !options.panopto) throw new Error('--limit-recordings requires --panopto.');
  if (options.since && !/^\d+$/.test(options.since) && !Number.isFinite(Date.parse(options.since))) throw new Error('--since must be a change cursor or ISO timestamp.');
  if (options.since && !/^\d+$/.test(options.since)) options.since = new Date(options.since).toISOString();
  return { command, options };
}
export function courseQueries(config: Pick<Config, 'profiles' | 'profileCodes' | 'configPath'>, options: CliOptions) {
  const profile = options.profile ? config.profiles?.[options.profile] : null;
  if (options.profile && (!Array.isArray(profile) || !profile.length || profile.some(x => typeof x !== 'string' || !x.trim()))) throw new Error(`Profile “${options.profile}” needs a nonempty course allowlist in ${config.configPath}. Run: myab setup`);
  if (profile && options.course) throw new Error('Choose a profile or individual courses.');
  if (profile && options.profile) {
    const codes = config.profileCodes && Object.hasOwn(config.profileCodes, options.profile) ? config.profileCodes[options.profile] : undefined;
    if (codes?.some(code => !profile.includes(code))) throw new Error('Check profileCodes against the saved course selection or repeat setup.');
    return { profile, codes };
  }
  return options.course || null;
}

export function resumedOptions(options: CliOptions, saved: unknown) {
  if (!isRecord(saved)) throw new Error('Invalid saved run options.');
  const readFlag = (key: string) => {
    const value = saved[key];
    if (value !== undefined && typeof value !== 'boolean') throw new Error(`Invalid saved run option: ${key}.`);
    return value ?? false;
  };
  const limit = saved.limitFiles;
  if (limit != null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid saved run option: limitFiles.');
  const downloadFiles = readFlag('downloadFiles');
  if (options.includeVideos && !downloadFiles) throw new Error('--include-videos requires a file download run.');
  return { ...options, downloadFiles, includeVideos: options.includeVideos ?? readFlag('includeVideos'),
    roster: options.roster ?? readFlag('roster'), deep: options.deep ?? readFlag('deep'), limitFiles: options.limitFiles ?? limit ?? undefined };
}

import { ALLOWED, SHELLS, type Command } from './cli-options.ts';
import { palette } from './terminal.ts';

const groups = {
  'Get started': {
    demo: 'Tour a synthetic archive offline',
    login: 'Sign in using the dedicated Chrome profile',
    setup: 'Choose current courses for --active',
    courses: 'List live course memberships'
  },
  'Refresh from Blackboard': {
    check: 'Update metadata without downloading files',
    refresh: 'Update metadata and check files for changes',
    sync: 'Update metadata, optionally including files',
    download: 'Update metadata and files (same as refresh)'
  },
  'Read offline': {
    brief: 'Summarise courses, files, freshness and recent changes',
    status: 'Show the local archive summary (same as brief)',
    changes: 'Read the change feed from a cursor or date',
    show: 'Read one content item with its archive details',
    announcements: 'Read cached announcements',
    grades: 'Read archived gradebook entries',
    messages: 'Read cached conversations',
    discussions: 'Read archived discussion posts',
    roster: 'Read the Class Register collected with --roster',
    'test-reviews': 'Review existing completed attempts'
  },
  'Panopto lectures': {
    'panopto-login': 'Sign in to Panopto in Chrome',
    'panopto-sync': 'Archive recording details and captions',
    recordings: 'List lectures or search archived captions and metadata',
    recording: 'Inspect one archived recording',
    transcript: 'Read a timestamped transcript offline',
    'panopto-download': 'Download one permitted recording'
  },
  'Manage the archive': {
    'content-history': 'Inspect, enable or prune local content history',
    extract: 'Cache searchable text from downloaded files',
    export: 'Regenerate local course exports',
    'verify-files': 'Check local files against archived hashes',
    'relocate-files': 'Preview path updates for files already copied',
    repair: 'Upgrade the archive and rebuild local indexes'
  },
  'Tools': {
    doctor: 'Check configuration, archive and optional tools',
    paths: 'Show local paths and settings',
    completion: 'Generate a Bash, Zsh, Fish or PowerShell script',
    version: 'Print the installed version',
    help: 'Show commands or help for one command'
  }
} satisfies Record<string, Partial<Record<Command, string>>>;
const descriptions = new Map(Object.values(groups).flatMap(commands => Object.entries<string>(commands)));
descriptions.set('merge-vault', 'Export to an explicitly configured Obsidian vault (legacy)');
const flags: Record<string, string> = {
  course: 'ID|CODE  Select a course (repeatable, fragments allowed)',
  term: 'NAME  Filter by term', profile: 'NAME  Use a named course list',
  active: '  Use current courses saved by setup', all: '  Select every course explicitly',
  json: '  Request JSON output', format: 'json|text  Choose output (default JSON)',
  headed: '  Show Chrome', live: '  Also verify authentication online',
  vault: 'PATH  Optional legacy vault containing Uni', 'academic-start-year': 'YYYY  Set the first year for vault folders',
  'limit-courses': 'N  Cap the number of courses', 'limit-files': 'N  Cap file attempts across courses',
  'download-files': '  Also check and download files', 'include-videos': '  Include Blackboard video attachments',
  'confirm-archive-owner': '  Bind a verified, backed-up legacy archive to this account',
  'dry-run': '  Preview without applying changes', deep: '  Recheck content details',
  roster: '  Collect visible Class Register members', resume: 'RUN_ID  Resume the original selection',
  extract: '  Extract text after the refresh', panopto: '  Also refresh Panopto metadata and captions',
  'limit-recordings': 'N  Cap Panopto recording attempts', folder: 'UUID  Scan this folder for one course',
  id: 'ID  Filter by exact ID', language: 'ID  Choose a caption track',
  'max-bytes': 'N  Limit the download size (default 2 GiB)',
  search: 'TEXT  Match readable text and context', limit: 'N  Limit results per course',
  since: 'CURSOR|ISO  Read changes after this cursor or date',
  'keep-duplicates': '  Accepted for compatibility. Merge always keeps source files and archive paths.',
  from: 'PATH  Original root (required)', to: 'PATH  New root (required)',
  apply: '  Apply the previewed operation', enable: '  Start retaining versions',
  disable: '  Stop collecting and keep existing versions', version: 'N  Read this version of --id',
  keep: 'N  Preview keeping the newest N versions per item'
};
const specific: Partial<Record<Command, Record<string, string>>> = {
  'merge-vault': { 'dry-run': '  Preview directories and note names. Apply checks vault links and refreshes raw exports.' },
  setup: { course: 'ID|CODE  Exact membership (repeat for each course)' },
  recordings: { search: 'TEXT  Find captions with timestamps or match metadata' },
  changes: { limit: 'N  Limit total changes (default 100)' },
  transcript: { format: 'text|json|srt|vtt  Choose output (default text)' },
  sync: { 'include-videos': '  Include Blackboard videos with --download-files' },
  'content-history': { id: 'ID  List versions of one content item' }
};
const examples: Partial<Record<Command, string>> = {
  help: 'recordings', completion: 'bash', recordings: '--course CS1000_27 --search byte --format text',
  changes: '--active --since 0 --format text', show: '--course CODE --id CONTENT_ID',
  'relocate-files': '--active --from OLD --to NEW', 'merge-vault': '--active --dry-run',
  sync: '--active --download-files --limit-files 5', 'panopto-download': '--course CODE --id UUID --dry-run',
  recording: '--course CODE --id UUID', transcript: '--course CODE --id UUID --format text'
};

export function help(topic?: Command, style = palette()) {
  if (!topic) {
    const lines = [style.heading('Usage: myab <command> [options]'),
      'Try myab demo offline. For your own courses, run myab login and myab setup.',
      'Before myab check --active, use myab paths to confirm downloadDir is private and unsynced.'];
    for (const [group, commands] of Object.entries(groups)) {
      lines.push('', style.bold(group));
      for (const [name, summary] of Object.entries(commands)) lines.push(`  ${style.accent(name.padEnd(18))} ${summary}`);
    }
    lines.push('', 'Run myab <command> --help for options and examples.',
      'Try myab brief --active --format text for a readable archive summary.',
      'Exit codes  0 success · 1 error · 2 login required · 3 partial/limited · 130/143 cancelled');
    return lines.join('\n');
  }
  const allowed: readonly string[] = ALLOWED[topic];
  const summary = descriptions.get(topic);
  if (!summary) throw new Error(`Unknown command: ${topic}. Run: myab help`);
  const requiredId = ['recording', 'transcript', 'panopto-download', 'show'].includes(topic);
  const suffix = topic === 'completion' ? ` <${SHELLS.join('|')}>` : topic === 'help' ? ' [command]' : allowed.length ? ' [options]' : '';
  const lines = [style.heading(`Usage: myab ${topic}${suffix}`), summary];
  if (allowed.includes('active')) {
    const optional = ['brief', 'status', 'changes', 'courses', 'verify-files'].includes(topic);
    lines.push('', optional ? 'Scope is optional.' : allowed.includes('resume') ? 'Choose a course scope or resume a run.' : 'Choose a course scope.');
  }
  if (allowed.length) lines.push('', style.bold('Options'));
  for (const name of allowed) {
    const hint = requiredId && name === 'id' ? 'ID  Required for one selected course' : specific[topic]?.[name] ?? flags[name];
    const [value, description] = hint.split('  ');
    const option = `--${name}${value ? ' ' + value : ''}`;
    lines.push(`  ${style.accent(option.padEnd(26))} ${description}`);
  }
  const example = examples[topic] ?? (allowed.includes('active') ? '--active' + (allowed.includes('format') ? ' --format text' : '') : '');
  lines.push('', style.bold('Example'), `  myab ${topic} ${example}`.trimEnd());
  return lines.join('\n');
}

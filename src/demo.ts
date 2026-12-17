import { createInterface } from 'node:readline';
import { searchRecordings } from './panopto-data.ts';
import { palette, renderBrief, renderChanges, renderRecordings } from './terminal.ts';

const id = '_demo_1', code = 'CS1000_27';
const courses = [{ id, course_code: code }];
const recordings = [{
  courseId: id, id: '11111111-1111-1111-1111-111111111111', title: 'How computers represent information',
  duration: 2700, presence: 'current', transcripts: { English: { captions: [
    { start: 5, duration: 7, text: 'A bit can hold one of two values: zero or one.' },
    { start: 12, duration: 8, text: 'Eight bits form a byte, giving 256 possible combinations.' }
  ] } }
}];
const changes = [
  { id: 5, course_id: id, dataset: 'announcements', kind: 'added', title: 'Week 1 materials', occurred_at: '2026-09-21T09:00:00Z' },
  { id: 6, course_id: id, dataset: 'files', kind: 'changed', title: 'Binary lab.md', occurred_at: '2026-09-21T09:05:00Z' }
];
const archive = { cursor: 6, courses: [{
  id, code, name: 'Example Computing', staleSections: [], inaccessibleSections: [], sectionFreshness: {},
  recordings, recentChanges: changes,
  files: ['Bit patterns.csv', 'Binary lab.md'].map(title => ({ title, exists: true }))
}] };

interface DemoOptions {
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  signal?: AbortSignal;
  onInterrupt?: () => void;
}

export async function demo({ input = process.stdin, output = process.stdout, signal, onInterrupt }: DemoOptions = {}) {
  const style = palette(output);
  const scenes = [
    ['Explore course files', 'brief --active --format text', renderBrief(archive, style)],
    ['Find a lecture moment', `recordings --course ${code} --search byte --format text`,
      renderRecordings(searchRecordings(recordings, 'byte'), courses, 'byte', style)],
    ['See what changed', 'changes --active --since 4 --format text', renderChanges({ changes, nextCursor: archive.cursor }, courses, style)]
  ];
  output.write(style.heading('MyAberdeen · offline demo') + '\nSynthetic data only. No login or archive required.\n');
  const reader = input.isTTY && output.isTTY ? createInterface({ input, output, signal }) : null;
  reader?.once('SIGINT', () => { onInterrupt?.(); reader.close(); });
  const answers = reader?.[Symbol.asyncIterator]();
  try {
    for (const [i, [title, command, result]] of scenes.entries()) {
      if (i && answers) {
        output.write(`\nEnter for “${title}” or q to quit › `);
        const answer = await answers.next();
        if (answer.done || answer.value.trim().toLowerCase() === 'q') return;
      }
      output.write(`\n${style.bold(`${i + 1}/${scenes.length}  ${title}`)}\n${style.accent(`$ myab ${command}`)}\n${result}\n`);
    }
    output.write('\nFor your own courses, run myab login and myab setup.\n' +
      'Before myab check --active, use myab paths to confirm downloadDir is private and unsynced.\n');
  } finally { reader?.close(); }
}

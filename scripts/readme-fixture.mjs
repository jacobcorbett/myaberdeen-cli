import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlackboardSession } from '../src/browser.js';
import { ArchiveDatabase } from '../src/database.js';
import { storeRecording } from '../src/panopto-data.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const course = { id: '_demo_1', courseId: 'CS1000_27', name: 'Example Computing', termId: 'term', isAvailable: true };
const term = { id: course.termId, name: '2026-27' };
const recording = '11111111-1111-1111-1111-111111111111';
const files = [
  { id: 'lab', title: 'Binary lab.md', body: '# Binary lab\n\nWrite 42 as an eight-bit number.\n' },
  { id: 'data', title: 'Bit patterns.csv', body: 'decimal,binary\n0,00000000\n1,00000001\n255,11111111\n' }
];

function installFixture() {
  const items = files.map(({ id, title }) => ({ id, title, contentHandler: { id: 'resource/x-bb-file' } }));
  Object.assign(BlackboardSession.prototype, {
    async open() {},
    async close() {},
    async getJson(route) {
      const { pathname } = new URL(route, 'https://example.invalid');
      if (pathname.endsWith('/users/me')) return { id: 'student' };
      if (pathname.endsWith('/memberships')) return { results: [{ course }] };
      if (pathname.endsWith('/terms')) return { results: [term] };
      if (pathname.endsWith(`/courses/${course.id}`)) return course;
      if (pathname.endsWith('/contents/ROOT/children')) return { results: items };
      return items.find(item => pathname.endsWith(`/contents/${item.id}`)) || { results: [] };
    },
    async getBinary(route) {
      const { pathname } = new URL(route, 'https://example.invalid');
      const file = files.find(item => pathname.endsWith(`/file/${item.id}`));
      assert.ok(file);
      return { body: Buffer.from(file.body), contentType: 'text/plain' };
    }
  });
}

function seed(databasePath) {
  const db = new ArchiveDatabase(databasePath);
  try {
    db.upsertCourse(course, term.name);
    const run = db.startRun();
    storeRecording(db, course.id, {
      id: recording, title: 'How computers represent information', url: 'https://example.invalid/lecture', duration: 2700,
      transcripts: { English: { automatic: true, captions: [
        { start: 5, duration: 7, text: 'A bit can hold one of two values: zero or one.' },
        { start: 12, duration: 8, text: 'Eight bits form a byte, giving 256 possible combinations.' }
      ] } }
    });
    db.finishSection(run, course.id, 'panopto', 'completed');
    db.finishRun(run, 'completed', 1);
  } finally { db.close(); }
}

function capture(root) {
  const state = path.join(root, 'state');
  const downloads = path.join(root, 'downloads');
  const vault = path.join(root, 'vault');
  fs.mkdirSync(state);
  const env = {
    SystemRoot: process.env.SystemRoot, MYAB_STATE_DIR: state, MYAB_CONFIG: path.join(state, 'config.json'),
    MYAB_DATABASE: path.join(state, 'fixture.sqlite'), MYAB_DOWNLOAD_DIR: downloads,
    MYAB_CHROME: path.join(root, 'no-browser'), MYAB_PROFILE_DIR: path.join(state, 'unused')
  };
  seed(env.MYAB_DATABASE);

  function cli(command, ...flags) {
    const args = command === 'demo' ? [command] : [command, '--course', course.courseId, ...flags];
    const preload = command === 'refresh' ? ['--import', import.meta.url] : [];
    const result = spawnSync(process.execPath, [...preload, cliPath, ...args], { env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr || `CLI exited ${result.status}`);
    return { command: `myab ${args.join(' ')}`, output: result.stdout.replaceAll('\r\n', '\n') };
  }

  const search = cli('recordings', '--search', 'byte', '--format', 'text');
  assert.match(search.output, /\[00:00:12\.000\].*Eight bits form a byte/);
  const demo = cli('demo').output;
  assert.ok(demo.includes(search.command) && demo.includes(search.output.trim()));
  for (const file of files) assert.ok(demo.includes(file.title));
  const refresh = cli('refresh');
  const summary = JSON.parse(refresh.output);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.network.requests, 0);
  assert.equal(summary.downloaded, files.length);
  const verified = JSON.parse(cli('verify-files').output);
  assert.equal(verified.verified, files.length);

  const directory = path.join(downloads, term.name, course.courseId);
  for (const file of files) assert.equal(fs.readFileSync(path.join(directory, file.title), 'utf8'), file.body);
  const paths = fs.readdirSync(directory, { recursive: true }).map(name => name.split(path.sep).join('/')).sort();
  const transcript = fs.readFileSync(path.join(directory, 'recordings', recording, 'README.md'), 'utf8');
  const caption = transcript.split('\n').find(line => line.includes('Eight bits'));
  assert.ok(caption);

  fs.mkdirSync(path.join(vault, 'Uni'), { recursive: true });
  env.MYAB_VAULT = vault;
  cli('merge-vault', '--dry-run', '--keep-duplicates');
  cli('merge-vault', '--keep-duplicates');
  const index = fs.readdirSync(vault, { recursive: true }).find(name => path.basename(name) === 'Index.md');
  const markdown = fs.readFileSync(path.join(vault, index), 'utf8').split('## Offline sections\n');
  assert.equal(markdown.length, 2);
  const data = {
    synthetic: true, course: course.name, search, refresh,
    archive: { directory: `${term.name}/${course.courseId}/`, paths, caption },
    optionalIndex: '## Offline sections\n' + markdown[1]
  };
  const json = JSON.stringify(data, null, 2) + '\n';
  assert.ok(!json.includes('myab-readme-'));
  fs.writeFileSync(new URL('../docs/media/demo.json', import.meta.url), json);
  console.log('Captured offline search, stubbed refresh, verified files and generated Markdown.');
}

if (import.meta.main) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-readme-'));
  try { capture(root); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
} else if (process.argv[1] === cliPath && process.argv[2] === 'refresh') {
  installFixture();
}

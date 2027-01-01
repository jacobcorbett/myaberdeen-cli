import { bindArchive } from '../src/ownership.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { ALLOWED, SHELLS, parseArgs } from '../src/cli-options.ts';
import { help } from '../src/help.ts';
import { completion } from '../src/completion.ts';
import { demo } from '../src/demo.ts';
import { palette, progress, styledText, renderBrief, renderChanges } from '../src/terminal.ts';
import { ArchiveDatabase } from '../src/database.ts';
import { storeRecording } from '../src/panopto-data.ts';
import { setup } from '../src/setup.ts';
import { hash, isRecord } from '../src/io.ts';

function jsonObject(text: string) {
  const value: unknown = JSON.parse(text);
  assert.ok(isRecord(value));
  return value;
}

function firstRow(value: unknown) {
  assert.ok(Array.isArray(value));
  const row: unknown = value[0];
  assert.ok(isRecord(row));
  return row;
}

function terminalStream() {
  return Object.assign(new PassThrough(), { isTTY: true });
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = path.join(root, 'archive.sqlite'), config = path.join(root, 'config.json');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MYAB_CONFIG: config,
    MYAB_DATABASE: database, MYAB_STATE_DIR: root, MYAB_CHROME: path.join(root, 'no-browser'),
    MYAB_DOWNLOAD_DIR: path.join(root, 'files'), MYAB_PROFILE_DIR: path.join(root, 'profile') };
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, ['src/cli.ts', ...args], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes('\x1b'));
    return result.stdout;
  }
  return { database, config, root, run, env };
}

test('every command has discoverable, parseable examples and command-specific options', () => {
  const plain = palette({});
  const general = help(undefined, plain);
  for (const [command, flags] of Object.entries(ALLOWED)) {
    if (command !== 'merge-vault') assert.ok(general.includes('  ' + command + ' '));
    const { topic } = parseArgs([command, '--help']).options;
    assert.equal(topic, command);
    const text = help(topic, plain);
    assert.ok(text.startsWith('Usage: myab ' + command));
    assert.doesNotMatch(text, /undefined/);
    for (const flag of flags) assert.ok(text.includes('--' + flag));
    assert.equal(parseArgs(['help', command]).options.topic, command);
    const example = text.split('\n').at(-1);
    assert.ok(example);
    assert.equal(parseArgs(example.trim().split(' ').slice(1)).command, command);
  }
  assert.doesNotMatch(general, /vault|obsidian/i);
  assert.match(general, /myab paths.*private and unsynced/);
  assert.match(help('merge-vault', plain), /Obsidian/);
  assert.throws(() => parseArgs(['constructor', '--help']), /Unknown command/);
  assert.throws(() => parseArgs(['help', 'unknown']));
  assert.throws(() => parseArgs(['completion', 'unknown']));
  assert.throws(() => parseArgs(['completion', 'bash', 'extra']));
  assert.throws(() => parseArgs(['demo', '--active']));
  for (const command of ['status', 'brief', 'changes', 'recordings']) {
    for (const format of ['vtt', 'srt', 'plain']) assert.throws(() => parseArgs([command, '--active', '--format', format]), /json or text/);
    assert.throws(() => parseArgs([command, '--active', '--format', 'text', '--json']), /Choose/);
  }
});

test('offline entry points bypass broken config and produce clean, non-interactive output', t => {
  const { root, config, run } = fixture(t);
  fs.writeFileSync(config, '{bad');
  const output = run('demo');
  assert.match(output, /CS1000_27.*Example Computing/);
  assert.match(output, /Binary lab\.md[\s\S]*\[00:00:12\.000\].*Eight bits form a byte[\s\S]+Next cursor/);
  assert.doesNotMatch(output, /Enter for/);
  assert.match(output, /myab paths.*private and unsynced/);
  assert.equal(run('help', 'recordings'), run('recordings', '-h'));
  assert.doesNotMatch(run('recordings', '--help'), /--vault|--live/);
  const syntax = { bash: 'complete -F', zsh: 'compdef', fish: 'complete -c', powershell: 'Register-ArgumentCompleter' };
  for (const shell of SHELLS) {
    const script = run('completion', shell);
    assert.equal(script.trim(), completion(shell));
    assert.ok(script.includes(syntax[shell]));
    for (const command of Object.keys(ALLOWED)) assert.ok(script.includes(command));
    assert.match(script, /search/);
    assert.match(script, /format/);
  }
  assert.deepEqual(fs.readdirSync(root), ['config.json']);
  assert.equal(fs.readFileSync(config, 'utf8'), '{bad');
});

test('offline commands work without loading Playwright', t => {
  const { root, env } = fixture(t);
  const preload = path.join(root, 'offline.mjs');
  fs.writeFileSync(preload, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      if (name === 'playwright-core') throw new Error('Unexpected Playwright import');
      return next(name, context);
    } });
  `);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'src/cli.ts', 'demo'],
    { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Example Computing/);
});

test('interactive tour advances on Enter, quits early on q and terminates at EOF', async () => {
  for (const inputText of ['\nq\n', '\n\n', '']) {
    const input = terminalStream(), output = terminalStream();
    let text = '';
    output.on('data', (data: Buffer) => { text += data.toString(); });
    const done = demo({ input, output });
    assert.match(text, /Enter for/);
    assert.doesNotMatch(text, /Eight bits/);
    input.end(inputText);
    await done;
    assert.equal(text.includes('Eight bits'), !!inputText);
    assert.equal(text.includes('Next cursor'), inputText === '\n\n');
  }
});

test('readline Ctrl+C invokes the cancellation path without advancing the tour', async () => {
  const input = terminalStream(), output = terminalStream();
  const controller = new AbortController();
  const done = demo({ input, output, signal: controller.signal, onInterrupt: () => controller.abort() });
  input.write('\x03');
  await done;
  assert.ok(controller.signal.aborted);
  const transcript: unknown = output.read();
  assert.ok(Buffer.isBuffer(transcript));
  assert.doesNotMatch(transcript.toString(), /Eight bits/);
});

test('terminal styling respects NO_COLOR, dumb terminals, pipes and untrusted control sequences', () => {
  const tty = { isTTY: true };
  const colour = palette(tty, {});
  assert.ok(colour.heading('Heading').includes('\x1b['));
  for (const plain of [palette({}, { FORCE_COLOR: '1' }), palette(tty, { NO_COLOR: '' }), palette(tty, { TERM: 'dumb' })]) {
    assert.equal(plain.heading('Heading'), 'Heading');
    assert.equal(styledText('## Course\n\x1b[31mContent\x1b[0m\n', plain), '## Course\nContent\n');
  }
  assert.ok(styledText('## Course\n[01:00:01.200] Hi\n', colour).includes('\x1b['));
  let text = '';
  const stream = { write: (msg: string) => { text += msg; } };
  progress('No pipe progress', stream);
  assert.equal(text, '');
  progress('File 1\n\x1b[31mTest', { ...stream, isTTY: true });
  assert.match(text, /File 1 Test\n$/);
  assert.ok(!text.includes('\x1b[31m'));
  progress('File 2 · https://example.invalid/private', { ...stream, isTTY: true });
  assert.match(text, /File 2 · \[URL redacted\]\n$/);
  assert.match(renderBrief({ counts: { courses: 1, files: 0 } }), /myab repair/);
});

test('change output falls back to identifiers for missing labels and preserves an ISO cursor', () => {
  const nextCursor = '2026-09-21T09:00:00.000Z';
  const changes = [{ id: 7, course_id: 'one', dataset: 'content', kind: 'no-longer-visible',
    title: null, record_id: 'page-1', occurred_at: nextCursor }];
  const courses = [{ id: 'one', course_code: null }];
  const text = renderChanges({ changes, nextCursor: 7 }, courses, palette({}));
  assert.equal(text, [
    'Local archive · 1 change',
    '#7  2026-09-21 09:00 UTC  one',
    '  no-longer-visible · content · page-1',
    'Next cursor · 7'
  ].join('\n'));
  assert.equal(renderChanges({ changes: [], nextCursor }, courses, palette({})),
    `Local archive · 0 changes\nNext cursor · ${nextCursor}`);
});

test('setup and usage errors cannot inject terminal controls or extra lines', async t => {
  const { config, env } = fixture(t);
  const value = 'Example\x1b[31m\n2. Fake\r\t\u202e';
  fs.writeFileSync(config, JSON.stringify({ profiles: { current: [value] } }));
  const lines: string[] = [];
  await setup({ configPath: config }, [{ id: 'one', name: value, courseId: value, term_name: value }], {},
    { ask: async () => '', log: line => lines.push(line) });
  assert.ok(lines.some(line => line.includes('Example')));
  for (const line of lines) assert.doesNotMatch(line, /[\p{Cc}\p{Bidi_Control}]/u);
  const result = spawnSync(process.execPath, ['src/cli.ts', value], { env: { ...env, NO_COLOR: '1' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: Unknown command/);
  assert.doesNotMatch(result.stderr.trim(), /[\p{Cc}\p{Bidi_Control}]/u);
});

test('legacy status scopes text to selected attachments without changing legacy JSON', t => {
  const { database, run } = fixture(t);
  const db = new ArchiveDatabase(database);
  try {
    for (const id of ['one', 'two']) {
      db.upsertCourse({ id, courseId: id, name: id });
      db.upsertFile({ courseId: id, contentId: 'page', title: 'Notes', sourceUrl: '/notes' });
    }
    db.db.exec('PRAGMA user_version=1');
  } finally { db.close(); }
  assert.match(run('status', '--course', 'one', '--format', 'text'), /1 course · 1 attachment/);
  assert.match(run('status', '--format', 'text'), /2 courses · 2 attachments/);
  assert.partialDeepStrictEqual(jsonObject(run('status', '--course', 'one')), { counts: { files: 2 } });
});

test('transcript text preserves tabs and joining characters and numeric track IDs are labelled', t => {
  const { database, run, env } = fixture(t);
  const db = new ArchiveDatabase(database);
  const id = '11111111-1111-1111-1111-111111111111';
  const text = 'byte\t👩‍💻 می‌روم';
  try {
    bindArchive(db.db, 'student', path.join(path.dirname(database), 'files'));
    db.upsertCourse({ id: 'one', courseId: 'one', name: 'Example' });
    db.startRun();
    storeRecording(db, 'one', { id, title: 'Binary', transcripts: {
      1: { captions: [{ start: 12, duration: 2, text: `\x1b[33m${text}\x1b[0m` }] }
    } }, 'student');
  } finally { db.close(); }
  assert.equal(run('transcript', '--course', 'one', '--id', id), `[00:00:12.000] ${text}\n`);
  function runSubtitle(args: string[]) {
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const preload = path.join(path.dirname(database), 'tty.mts');
  fs.writeFileSync(preload, "Object.defineProperty(process.stdout, 'isTTY', { value: true });");
  for (const format of ['srt', 'vtt']) {
    const args = ['transcript', '--course', 'one', '--id', id, '--format', format];
    const original = runSubtitle(['src/cli.ts', ...args]);
    const terminal = runSubtitle(['--import', pathToFileURL(preload).href, 'src/cli.ts', ...args]);
    assert.ok(original.includes('\x1b[33m'));
    assert.equal(terminal, original.replace('\x1b[33m', '').replace('\x1b[0m', ''));
  }
  const result = run('recordings', '--course', 'one', '--search', 'byte', '--format', 'text');
  assert.match(result, /Language ID 1 · current/);
  assert.match(result, /\[00:00:12\.000\] Language ID 1/);
  assert.deepEqual(firstRow(JSON.parse(run('recordings', '--course', 'one'))).languages, ['1']);
});

test('redirected sync reports sanitised diagnostics, counts shared attachments and keeps script output stable', t => {
  const { root, database, env, run } = fixture(t);
  const canonical = path.join(root, 'shared.txt');
  fs.writeFileSync(canonical, 'same');
  const db = new ArchiveDatabase(database);
  try {
    bindArchive(db.db, 'student', env.MYAB_DOWNLOAD_DIR);
    db.upsertLocalFile({ path: canonical, courseCode: 'CS1000', sha256: hash('same'), byteSize: 4, source: 'test' });
  } finally { db.close(); }
  const preload = path.join(root, 'mock.mts');
  fs.writeFileSync(preload, `
    import { BlackboardSession } from ${JSON.stringify(new URL('../src/browser.ts', import.meta.url).href)};
    const course = { id: 'one', courseId: 'CS1000_27', name: 'Example\\nFake\\t\\x1b[31m', isAvailable: true };
    const items = ['a', 'b', 'bad'].map(id => ({ id, title: id, contentHandler: { id: 'resource/x-bb-file' } }));
    if (process.env.TEST_TTY) Object.defineProperty(process.stderr, 'isTTY', { value: true });
    Object.assign(BlackboardSession.prototype, {
      async open() {}, async close() {},
      async getJson(route: string) {
        const path = route.split('?')[0];
        if (path.endsWith('/users/me')) return { id: 'student' };
        if (path.endsWith('/memberships')) return { results: [{ course }] };
        if (path.endsWith('/courses/one')) return course;
        if (path.endsWith('/contents/ROOT/children')) return { results: items };
        return items.find(item => path.endsWith('/contents/' + item.id)) || { results: [] };
      },
      async getBinary(route: string) {
        if (route.includes('/file/bad')) throw new Error('Denied\\x1b[31m\\nhttps://example.invalid/private');
        return { body: Buffer.from('same'), contentType: 'text/plain' };
      }
    });
  `);
  const cli = (args: string[], tty = '') => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'src/cli.ts', ...args],
    { env: { ...env, NO_COLOR: '1', TEST_TTY: tty }, encoding: 'utf8', timeout: 15000 });
  const listing = cli(['courses']);
  assert.equal(listing.status, 0, listing.stderr);
  assert.deepEqual(listing.stdout.trim().split('\t'), ['CS1000_27', 'Example Fake ', 'one']);
  const args = ['refresh', '--course', 'one'];
  const first = cli(args, '1');
  assert.equal(first.status, 3, first.stderr);
  assert.match(first.stderr, /2 reused · 0 unchanged/);
  assert.match(run('brief', '--course', 'one', '--format', 'text'), /1 local file \(2 attachments\)/);
  const repeated = cli(args, '1');
  assert.match(repeated.stderr, /0 reused · 2 unchanged/);
  const piped = cli(args);
  assert.equal(piped.status, 3, piped.stderr);
  assert.match(piped.stderr, /^Error: one · file-download · bad: Denied \[URL redacted\]\n$/);
  const result = jsonObject(piped.stdout);
  assert.equal(result.errors, 1);
  assert.equal(result.unchanged, 2);
  assert.ok(!Object.hasOwn(result, 'reused'));
});

test('active and named profiles keep IDs exact across setup, preview, sync and local export', async t => {
  const { database, config, env } = fixture(t);
  const courses = [{ id: '_12_10', courseId: 'CS1000_27' }, { id: 'other', externalId: 'LEGACY-ID' }];
  const db = new ArchiveDatabase(database);
  bindArchive(db.db, 'synthetic', env.MYAB_DOWNLOAD_DIR);
  const pending = db.startRun();
  db.setScope(pending, [courses[0], { id: 'done' }]);
  db.courseResult(pending, 'done', 'completed');
  const unrelated = db.startRun();
  try { for (const course of courses) db.upsertCourse(course); } finally { db.close(); }
  fs.writeFileSync(config, JSON.stringify({
    profiles: { old: ['legacy-id'], partial: ['_12_10', '_12_1'], manual: ['cs1000_27'], fragment: ['CS1000'] },
    profileCodes: { current: ['legacy-id'], manual: ['cs1000_27'], fragment: ['CS1000'] }
  }));
  await setup({ configPath: config }, [{ id: 'legacy-id' }, courses[0]], {}, { ask: async () => '1,2', log() {} });
  const mock = `
    import { BlackboardSession } from './src/browser.ts';
    BlackboardSession.prototype.open = async () => {};
    BlackboardSession.prototype.getJson = async route => {
      if (route.includes('/users/me?')) return { id: 'synthetic' };
      if (route.includes('/memberships?')) return { results: ${JSON.stringify(courses)}.map(course => ({ course })) };
      if (route.endsWith('/courses/_12_10')) return ${JSON.stringify(courses[0])};
      return { results: [] };
    };
    await import('./src/cli.ts');`;
  for (const command of ['check', 'export']) {
    const invoke = (...args: string[]) => spawnSync(process.execPath, ['--input-type=module', '-e', mock, 'cli', command, ...args],
      { env, encoding: 'utf8', timeout: 15000 });
    for (const args of [['--active'], ['--active', '--dry-run'], ['--profile', 'old'], ['--profile', 'partial'], ['--profile', 'fragment']]) {
      const result = invoke(...args);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /saved course selection/i);
    }
    const preview = (...args: string[]) => {
      const result = invoke(...args, '--dry-run');
      assert.equal(result.status, 0, result.stderr);
      const rows = jsonObject(result.stdout).courses;
      assert.ok(Array.isArray(rows));
      return rows.map((row: unknown) => isRecord(row) && row.id);
    };
    assert.deepEqual(preview('--profile', 'manual'), ['_12_10']);
    assert.deepEqual(preview('--course', 'cs1000_27'), ['_12_10']);
    assert.deepEqual(preview('--course', '_12_1'), ['_12_10']);
    assert.deepEqual(preview('--all').sort(), ['_12_10', 'other']);
  }
  assert.equal(fs.existsSync(path.join(env.MYAB_DOWNLOAD_DIR, '_archive')), false);
  const resumed = spawnSync(process.execPath, ['--input-type=module', '-e', mock, 'cli', 'check', '--resume', String(pending)],
    { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(jsonObject(resumed.stdout).courseIds, ['_12_10']);
  const after = new ArchiveDatabase(database, { readOnly: true });
  try {
    const status = after.db.prepare('SELECT status FROM sync_runs WHERE id=?');
    assert.equal(status.get(pending)?.status, 'interrupted');
    assert.equal(status.get(unrelated)?.status, 'running');
  } finally { after.close(); }
});

test('preview and apply reject bare memberships and malformed expanded IDs before course requests or exports', t => {
  const { database, config, env, root } = fixture(t);
  const detail = path.join(root, 'unexpected-request');
  const db = new ArchiveDatabase(database);
  bindArchive(db.db, 'synthetic', env.MYAB_DOWNLOAD_DIR);
  const run = db.startRun();
  try {
    db.upsertCourse({ id: 'missing', courseId: 'ORIGINAL' });
    db.setScope(run, [{ id: 'missing' }]);
    db.finishRun(run, 'partial', 0);
  } finally { db.close(); }
  fs.writeFileSync(config, JSON.stringify({ profiles: { current: ['missing'] }, profileCodes: { current: [] } }));
  const mock = `
    import fs from 'node:fs';
    import { BlackboardSession } from './src/browser.ts';
    BlackboardSession.prototype.open = async () => {};
    BlackboardSession.prototype.getJson = async route => {
      if (route.includes('/users/me?')) return { id: 'synthetic' };
      if (route.includes('/memberships?')) return { results: [JSON.parse(process.env.MEMBER)] };
      if (route.includes('/courses/')) {
        fs.writeFileSync(${JSON.stringify(detail)}, 'unexpected');
        throw Object.assign(new Error('denied'), { status: 403 });
      }
      return { results: [] };
    };
    await import('./src/cli.ts');`;
  const bare = { id: 'missing', courseId: 'elsewhere', userId: 'synthetic' };
  const conflict = { courseId: 'elsewhere', course: { id: 'missing', courseId: 'ORIGINAL' } };
  for (const [args, member] of [
    [['--active'], bare], [['--resume', String(run)], bare], [['--all'], { course: { id: '\ud800' } }],
    [['--active'], conflict], [['--resume', String(run)], { courseMembership: conflict }]
  ] as const) {
    for (const flags of [['--dry-run'], []]) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', mock, 'cli', 'check', ...args, ...flags],
        { env: { ...env, MEMBER: JSON.stringify(member) }, encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /saved course selection|Unexpected Blackboard course/);
    }
  }
  assert.equal(fs.existsSync(detail), false);
  assert.equal(fs.existsSync(path.join(env.MYAB_DOWNLOAD_DIR, '_archive')), false);
  const after = new ArchiveDatabase(database, { readOnly: true });
  try { assert.equal(after.db.prepare('SELECT course_code FROM courses WHERE id=?').get('missing')?.course_code, 'ORIGINAL'); }
  finally { after.close(); }
});

test('archive text is scoped, preserves JSON defaults, reports stale or unavailable checks and paginates changes', t => {
  const { database, config, run } = fixture(t);
  fs.writeFileSync(config, JSON.stringify({ profiles: { current: ['one'] } }));
  const db = new ArchiveDatabase(database);
  try {
    bindArchive(db.db, 'student', path.join(path.dirname(database), 'files'));
    db.upsertCourse({ id: 'one', courseId: 'CS1000_27', name: 'Example Computing', isAvailable: true });
    db.upsertCourse({ id: 'two', courseId: 'OTHER', name: 'Outside scope' });
    const id = db.startRun();
    db.upsertAnnouncement('one', { id: 'a', title: 'Welcome' });
    db.upsertAnnouncement('one', { id: 'a', title: 'Updated' });
    db.upsertAnnouncement('two', { id: 'b', title: 'Outside scope' });
    db.finishSection(id, 'one', 'grades', 'unavailable');
    db.finishSection(id, 'one', 'files', 'limited');
    storeRecording(db, 'one', { id: '11111111-1111-1111-1111-111111111111', title: 'Binary lecture',
      transcripts: { English: { captions: [{ start: 3601.125, duration: 4, text: 'One \x1b[31mbyte\x1b[0m' }] } } }, 'student');
    db.finishRun(id, 'completed', 1);
  } finally { db.close(); }
  for (const command of ['brief', 'status']) {
    const plain = run(command, '--active', '--format', 'text');
    assert.match(plain, /Stale metadata.*content/);
    assert.match(plain, /Inaccessible.*grades/);
    assert.match(plain, /Stale checks.*files \(limited\)/);
    assert.match(plain, /2 new.*1 changed/);
    assert.doesNotMatch(plain, /Outside scope/);
    const { courses } = jsonObject(run(command, '--active'));
    assert.ok(Array.isArray(courses));
    assert.equal(courses.length, 1);
    assert.equal(firstRow(courses).code, 'CS1000_27');
  }
  const first = jsonObject(run('changes', '--active', '--limit', '1'));
  assert.ok(Array.isArray(first.changes));
  assert.equal(first.changes.length, 1);
  assert.ok(Number.isSafeInteger(first.nextCursor));
  const remaining = run('changes', '--active', '--since', String(first.nextCursor), '--format', 'text');
  assert.match(remaining, /changed.*Updated/);
  assert.doesNotMatch(remaining, /Outside scope|Welcome/);
  assert.match(run('changes', '--active', '--since', '99', '--format', 'text'), /0 changes[\s\S]*Next cursor · 99/);
  const search = ['recordings', '--active', '--search', 'BYTE'];
  const recording = firstRow(JSON.parse(run(...search)));
  assert.equal(firstRow(recording.matches).start, 3601.125);
  assert.equal(run(...search, '--json'), run(...search, '--format', 'json'));
  assert.match(run(...search, '--format', 'text'), /\[01:00:01\.125\] English\s+One byte/);
  assert.match(run('recordings', '--active', '--format', 'text', '--search', 'lecture'), /Metadata match only/);
  assert.match(run('recordings', '--active', '--format', 'text', '--search', 'absent'), /No matching/);
});

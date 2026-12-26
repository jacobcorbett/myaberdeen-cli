import { storeRecording } from '../src/panopto-data.ts';
import { bindArchive } from '../src/ownership.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { hash } from '../src/io.ts';
import { parseObject } from '../src/archive-state.ts';
import { ArchiveDatabase } from '../src/database.ts';
import { mergeVault, repairLocalIndex } from '../src/merge.ts';
import { exportArchive, planExport } from '../src/export.ts';

function duplicateFixture(t: TestContext, source = 'slides.pdf') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-duplicate-'));
  const config = { vaultRoot: path.join(root, 'vault'), downloadDir: path.join(root, 'raw'), databasePath: path.join(root, 'archive.sqlite') };
  const database = new ArchiveDatabase(config.databasePath);
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  bindArchive(database.db, 'synthetic-owner', config.downloadDir);
  const uni = path.join(config.vaultRoot, 'Uni');
  fs.mkdirSync(uni, { recursive: true });
  const raw = path.join(config.downloadDir, source);
  fs.mkdirSync(path.dirname(raw), { recursive: true });
  const body = Buffer.from('only original');
  fs.writeFileSync(raw, body);
  database.upsertCourse({ id: 'course', courseId: 'CS1000_27', name: 'Course' }, '2026-27');
  database.upsertFile({ courseId: 'course', contentId: 'file', title: 'Slides', sourceUrl: '/file',
    localPath: raw, sha256: hash(body), byteSize: body.length });
  database.setFileValidators('course', 'file');
  const courseDir = (code = 'CS1000') => path.join(uni, '2026-27', 'Courses', code + ' - Course');
  const note = (code?: string) => fs.readFileSync(path.join(courseDir(code), 'MyAberdeen', 'Files.md'), 'utf8');
  const intact = (expected = body) => {
    assert.deepEqual(fs.readFileSync(raw), expected);
    for (const table of ['files', 'file_versions']) {
      const paths = database.db.prepare('SELECT local_path FROM ' + table).all();
      assert.ok(paths.length);
      for (const row of paths) assert.equal(row.local_path, raw);
    }
  };
  return { root, config, database, uni, raw, body, courseDir, note, intact };
}

test('mergeVault links a verified vault copy without moving archive references', t => {
  const { config, database, raw, body, courseDir, note, intact } = duplicateFixture(t);
  fs.mkdirSync(courseDir(), { recursive: true });
  const copy = path.join(courseDir(), 'slides.pdf');
  fs.writeFileSync(copy, body);
  assert.deepEqual(mergeVault(database, config, { dryRun: true }).duplicateRemovals, []);
  assert.equal(fs.existsSync(path.join(courseDir(), 'MyAberdeen')), false);
  assert.equal(database.db.prepare('SELECT count(*) n FROM local_files').get()?.n, 0);
  intact();
  for (const options of [{}, { deduplicate: false }, { deduplicate: true }]) {
    const result = mergeVault(database, config, options);
    assert.equal(result.linkedRecords, 1);
    assert.equal(result.removedFiles, 0);
    assert.equal(result.removedBytes, 0);
    assert.deepEqual(fs.readFileSync(copy), body);
    assert.ok(note().includes(pathToFileURL(raw).href));
    assert.ok(note().includes('[Vault copy](' + pathToFileURL(copy).href + ')'));
    assert.ok(fs.existsSync(path.join(courseDir(), 'MyAberdeen', 'Index.md')));
    intact();
  }
});

test('mergeVault preserves a previous curated file under downloads when a match appears after preview', t => {
  const { config, database, uni, raw, body, note, intact } = duplicateFixture(t, 'previous/Uni/curated.pdf');
  const previous = path.join(config.downloadDir, 'previous');
  repairLocalIndex(database, { vaultRoot: previous });
  assert.deepEqual(mergeVault(database, config, { dryRun: true }).duplicateRemovals, []);
  const copy = path.join(uni, 'new.pdf');
  fs.writeFileSync(copy, body);
  const result = mergeVault(database, config);
  assert.equal(result.removedFiles, 0);
  assert.ok(note().includes(pathToFileURL(copy).href));
  assert.ok(note().includes(pathToFileURL(raw).href));
  assert.deepEqual(fs.readFileSync(copy), body);
  intact();
});

test('mergeVault ignores stale index entries and aliases of the only physical copy', t => {
  const { root, config, database, uni, raw, body, note, intact } = duplicateFixture(t);
  const previous = path.join(root, 'previous');
  fs.mkdirSync(path.join(previous, 'Uni'), { recursive: true });
  fs.writeFileSync(path.join(previous, 'Uni', 'slides.pdf'), body);
  repairLocalIndex(database, { vaultRoot: previous });
  const alias = path.join(config.downloadDir, 'SLIDES.pdf');
  database.upsertLocalFile({ path: alias, courseCode: 'CS1000', sha256: hash(body), byteSize: body.length, source: 'obsidian-vault' });
  assert.deepEqual(mergeVault(database, config, { dryRun: true }).duplicateRemovals, []);
  const result = mergeVault(database, config);
  intact();
  assert.equal(result.linkedRecords, 0);
  fs.linkSync(raw, path.join(uni, 'slides.pdf'));
  fs.mkdirSync(path.join(uni, '.obsidian'));
  fs.writeFileSync(path.join(uni, '.obsidian', 'settings.json'), body);
  fs.writeFileSync(path.join(uni, 'note.MD'), body);
  assert.equal(mergeVault(database, config).linkedRecords, 0);
  assert.doesNotMatch(note(), /Vault copy/);
  intact();
});

test('mergeVault links each course independently when both share one raw file', t => {
  const { config, database, raw, body, courseDir, note, intact } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  database.upsertFile({ courseId: 'other', contentId: 'file', title: 'Slides', sourceUrl: '/other',
    localPath: raw, sha256: hash(body), byteSize: body.length });
  database.setFileValidators('other', 'file');
  const codes = ['CS1000', 'CS2000'];
  for (const code of codes) {
    fs.mkdirSync(courseDir(code), { recursive: true });
    fs.writeFileSync(path.join(courseDir(code), 'copy.pdf'), body);
  }
  assert.equal(mergeVault(database, config).linkedRecords, 2);
  for (const code of codes) {
    assert.ok(note(code).includes(pathToFileURL(path.join(courseDir(code), 'copy.pdf')).href));
    assert.ok(note(code).includes(pathToFileURL(raw).href));
  }
  assert.equal(database.db.prepare('SELECT count(*) n FROM file_versions').get()?.n, 2);
  intact();
});

test('mergeVault keeps personal edits and does not claim a byte match', t => {
  const { config, database, uni, raw, body, note, intact } = duplicateFixture(t);
  fs.writeFileSync(path.join(uni, 'slides.pdf'), body);
  fs.writeFileSync(raw, 'personal edits');
  assert.equal(mergeVault(database, config).linkedRecords, 0);
  assert.doesNotMatch(note(), /Vault copy/);
  intact(Buffer.from('personal edits'));
});

function offlineCli({ root, config }: ReturnType<typeof duplicateFixture>) {
  const env = {
    SystemRoot: process.env.SystemRoot, MYAB_CONFIG: path.join(root, 'config.json'), MYAB_STATE_DIR: path.join(root, 'state'),
    MYAB_DATABASE: config.databasePath, MYAB_DOWNLOAD_DIR: config.downloadDir, MYAB_VAULT: config.vaultRoot,
    MYAB_PROFILE_DIR: path.join(root, 'profile'), MYAB_CHROME: process.execPath
  };
  return (...args: string[]) => spawnSync(process.execPath, ['src/cli.ts', ...args], { env, encoding: 'utf8', timeout: 15000 });
}

for (const table of ['files', 'file_versions', 'recording_assets']) {
  test('merge-vault protects a missing path through a directory alias in ' + table, t => {
    const fixture = duplicateFixture(t);
    const { root, config, database, courseDir, body } = fixture;
    fs.mkdirSync(courseDir(), { recursive: true });
    const alias = path.join(root, 'alias');
    fs.symlinkSync(courseDir(), alias, 'junction');
    const missing = path.join(alias, 'MyAberdeen', 'Schedule.md');
    if (table === 'recording_assets') {
      database.db.prepare('INSERT INTO recording_assets VALUES(?,?,?,?,?,?,?)').run('other', 'old', 'video', hash(body), missing, body.length, '2026-01-01');
    } else database.db.prepare('UPDATE ' + table + ' SET local_path=?').run(missing);
    for (const dryRun of [true, false]) {
      if (table === 'files') {
        const result = offlineCli(fixture)('merge-vault', '--course', 'CS1000_27', ...(dryRun ? ['--dry-run'] : []));
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /archived file/i);
      } else assert.throws(() => mergeVault(database, config, { courseIds: ['course'], dryRun }), /archived file/i);
      assert.equal(fs.existsSync(missing), false);
      assert.deepEqual(fs.readdirSync(courseDir()), []);
      assert.equal(fs.existsSync(path.join(config.downloadDir, '_archive')), false);
    }
  });
}

test('merge-vault CLI previews and preserves originals with and without --keep-duplicates', t => {
  const fixture = duplicateFixture(t);
  const { config, uni, raw, body, note, intact } = fixture;
  const run = offlineCli(fixture);
  const copy = path.join(uni, 'slides.pdf');
  fs.writeFileSync(copy, body);
  const cli = (...args: string[]) => {
    const result = run('merge-vault', ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(cli('--help'), /directories and note names.*links/i);
  for (const flags of [[], ['--keep-duplicates']]) {
    const args = ['--course', 'CS1000_27', ...flags];
    const preview = parseObject(cli(...args, '--dry-run'));
    assert.deepEqual(preview.duplicateRemovals, []);
    assert.equal(preview.dryRun, true);
    const result = parseObject(cli(...args));
    assert.equal(result.removedFiles, 0);
    assert.equal(result.removedBytes, 0);
    assert.equal(result.linkedRecords, 1);
    assert.ok(note().includes(pathToFileURL(raw).href));
    assert.ok(note().includes(pathToFileURL(copy).href));
    assert.deepEqual(fs.readFileSync(copy), body);
    intact();
  }
  assert.ok(fs.existsSync(path.join(config.downloadDir, '_archive', 'index.json')));
});

test('mergeVault preserves personal Markdown in a previous resource directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-preserve-'));
  const vaultRoot = path.join(root, 'vault');
  const downloadDir = path.join(root, 'downloads');
  const old = path.join(vaultRoot, 'Uni', 'University Resources', 'CS1000_27 - Course');
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(downloadDir);
  const note = path.join(old, 'personal.md');
  fs.writeFileSync(note, 'My own notes');
  const databasePath = path.join(root, 'archive.sqlite');
  const db = new ArchiveDatabase(databasePath);
  try {
    bindArchive(db.db, 'user', downloadDir);
    db.upsertCourse({ id: 'course', courseId: 'CS1000_27', name: 'Course' }, 'Term 1, 2026-27');
    mergeVault(db, { vaultRoot, downloadDir, databasePath, academicStartYear: 2023 });
    assert.equal(fs.readFileSync(note, 'utf8'), 'My own notes');
    assert.equal(fs.existsSync(path.join(vaultRoot, 'Uni', 'Year 4', 'Courses', 'CS1000 - Course', 'MyAberdeen', 'Index.md')), true);
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('case-only stale index alias never removes the only copy missed by preview', t => {
  const { config, database, raw, body, intact } = duplicateFixture(t);
  const alias = path.join(config.downloadDir, 'SLIDES.PDF');
  if (process.platform === 'win32') assert.equal(fs.statSync(alias).ino, fs.statSync(raw).ino);
  database.upsertLocalFile({ path: alias, courseCode: 'CS1000', sha256: hash(body), byteSize: body.length, source: 'obsidian-vault' });
  assert.deepEqual(mergeVault(database, config, { dryRun: true }).duplicateRemovals, []);
  const result = mergeVault(database, config);
  intact();
  assert.equal(result.removedFiles, 0);
  assert.equal(result.linkedRecords, 0);
});

test('personal notes including old archive links remain byte-for-byte unchanged', t => {
  const { config, database, courseDir } = duplicateFixture(t);
  fs.mkdirSync(courseDir(), { recursive: true });
  const main = path.join(courseDir(), 'CS1000 - Course.md');
  const other = path.join(courseDir(), 'Earlier.md');
  const link = '\n## MyAberdeen archive\n\n- [Offline course archive](MyAberdeen/Index.md)\n';
  fs.writeFileSync(main, 'Personal\r\n');
  fs.writeFileSync(other, link);
  mergeVault(database, config);
  assert.equal(fs.readFileSync(main, 'utf8'), 'Personal\r\n');
  assert.equal(fs.readFileSync(other, 'utf8'), link);
});

test('preflight rejects unowned notes across the whole selection before any write', t => {
  const { config, database, courseDir, intact } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  const directory = path.join(courseDir('CS2000'), 'MyAberdeen');
  fs.mkdirSync(directory, { recursive: true });
  const target = path.join(directory, 'Schedule.md');
  fs.writeFileSync(target, 'My timetable');
  for (const dryRun of [true, false]) {
    assert.throws(() => mergeVault(database, config, { dryRun }), /unverified|edited/i);
    assert.equal(fs.readFileSync(target, 'utf8'), 'My timetable');
    assert.equal(fs.existsSync(courseDir()), false);
    intact();
  }
  mergeVault(database, config, { courseIds: ['course'] });
  assert.deepEqual(fs.readdirSync(directory), ['Schedule.md']);
});

test('only intact generated notes for this course and path can be refreshed', t => {
  const { config, database, courseDir } = duplicateFixture(t);
  mergeVault(database, config);
  const directory = path.join(courseDir(), 'MyAberdeen');
  const index = path.join(directory, 'Index.md');
  const files = path.join(directory, 'Files.md');
  const original = fs.readFileSync(files);
  database.db.prepare('UPDATE courses SET name=?').run('New name');
  mergeVault(database, config);
  assert.match(fs.readFileSync(index, 'utf8'), /New name/);
  for (const replacement of [Buffer.concat([original, Buffer.from('edited')]), fs.readFileSync(index)]) {
    fs.writeFileSync(files, replacement);
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /unverified|edited/i);
    assert.deepEqual(fs.readFileSync(files), replacement);
  }
});

for (const kind of ['course', 'MyAberdeen', 'year', 'Uni']) {
  test('refuses a junction redirecting ' + kind + ' to another course', t => {
    const { config, database, courseDir, uni, root, intact } = duplicateFixture(t);
    const other = path.join(root, 'other');
    const alias = kind === 'Uni' ? uni : kind === 'year' ? path.join(uni, '2026-27') :
      kind === 'course' ? courseDir() : path.join(courseDir(), 'MyAberdeen');
    if (kind === 'Uni') fs.renameSync(uni, other);
    else fs.mkdirSync(other);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(other, alias, 'junction');
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /link|directory/i);
    assert.deepEqual(fs.readdirSync(other), []);
    intact();
  });
}

for (const name of ['Index.md', 'Files.md']) {
  test('refuses file symlinks at ' + name + ' even when targeting an owned note', t => {
    const { config, database, courseDir, root, intact } = duplicateFixture(t);
    mergeVault(database, config);
    const target = path.join(courseDir(), 'MyAberdeen', name);
    const outside = path.join(root, 'outside.md');
    fs.renameSync(target, outside);
    const bytes = fs.readFileSync(outside);
    try { fs.symlinkSync(outside, target, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
      t.skip('File symlinks require Windows developer mode or symlink privileges');
      return;
    }
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /link/i);
    assert.ok(fs.lstatSync(target).isSymbolicLink());
    assert.deepEqual(fs.readFileSync(outside), bytes);
    intact();
  });
}

test('same destination under case aliases cannot be shared by selected courses', t => {
  const { config, database, uni } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  const settings = { ...config, courseDirectories: { course: 'Shared', other: 'shared' } };
  for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, settings, { dryRun }), /conflict/i);
  assert.deepEqual(fs.readdirSync(uni), []);
});

test('scoped merge cannot take over another course even if Index.md has gone missing', t => {
  const { config, database, courseDir, note } = duplicateFixture(t);
  mergeVault(database, config);
  const original = note();
  const index = path.join(courseDir(), 'MyAberdeen', 'Index.md');
  fs.renameSync(index, path.join(courseDir(), 'Saved.md'));
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  const settings = { ...config, courseDirectories: { other: '2026-27/Courses/CS1000 - Course' } };
  for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, settings, { dryRun, courseIds: ['other'] }));
  assert.equal(fs.existsSync(index), false);
  assert.equal(note(), original);
});

test('file-link metadata blocks reads of both the ownership index and section notes', t => {
  const { config, database, courseDir, root } = duplicateFixture(t);
  mergeVault(database, config);
  const junction = path.join(root, 'link');
  fs.symlinkSync(courseDir(), junction, 'junction');
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  const link = lstat(junction);
  for (const name of ['Index.md', 'Files.md']) {
    const target = path.join(courseDir(), 'MyAberdeen', name);
    const statMock = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof lstat>) => args[0] === target ? link : lstat(...args));
    const readMock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      assert.notEqual(args[0], target);
      return read(...args);
    });
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /linked vault note/);
    statMock.mock.restore();
    readMock.mock.restore();
  }
});

test('existing generated notes cannot replace another archived path or hard link', t => {
  const { config, database, courseDir, root, body, intact } = duplicateFixture(t);
  mergeVault(database, config);
  const target = path.join(courseDir(), 'MyAberdeen', 'Files.md');
  const bytes = fs.readFileSync(target);
  const copy = path.join(courseDir(), 'copy.pdf');
  fs.writeFileSync(copy, body);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(courseDir(), alias, 'junction');
  const stored = path.join(alias, 'MyAberdeen', 'FILES.md');
  database.db.prepare('INSERT INTO file_versions VALUES(?,?,?,?,?,?)').run('other', 'old', hash(bytes), stored, bytes.length, '2026-01-01');
  for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /archived file/);
  database.db.prepare('DELETE FROM file_versions WHERE course_id=?').run('other');
  fs.linkSync(target, path.join(root, 'another.md'));
  for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /linked/);
  assert.deepEqual(fs.readFileSync(target), bytes);
  intact();
});

test('interrupted creation and refresh can be retried without redirecting paths or losing edits', t => {
  const { config, database, uni, courseDir, body, intact, note } = duplicateFixture(t);
  const copy = path.join(uni, 'copy.pdf');
  fs.writeFileSync(copy, body);
  const link = fs.linkSync;
  const failure = t.mock.method(fs, 'linkSync', (...args: Parameters<typeof link>) => {
    if (args[1] === path.join(courseDir(), 'MyAberdeen', 'Schedule.md')) throw new Error('Interrupted');
    link(...args);
  });
  assert.throws(() => mergeVault(database, config), /Interrupted/);
  failure.mock.restore();
  intact();
  assert.match(note(), /Vault copy/);
  fs.renameSync(copy, path.join(config.downloadDir, 'moved.pdf'));
  const interrupted = t.mock.method(fs, 'renameSync', () => { throw new Error('Refresh interrupted'); });
  assert.throws(() => mergeVault(database, config), /Refresh interrupted/);
  interrupted.mock.restore();
  intact();
  assert.match(note(), /Vault copy/);
  assert.equal(mergeVault(database, config).linkedRecords, 0);
  assert.doesNotMatch(note(), /Vault copy/);
  assert.equal(fs.readdirSync(path.join(courseDir(), 'MyAberdeen')).length, 11);
  intact();
});

test('a competing file at first publication is preserved on failure and retry', t => {
  const { config, database, courseDir, intact } = duplicateFixture(t);
  const target = path.join(courseDir(), 'MyAberdeen', 'Files.md');
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (...args: Parameters<typeof link>) => {
    if (args[1] === target) fs.writeFileSync(target, 'Personal file', { flag: 'wx' });
    link(...args);
  });
  assert.throws(() => mergeVault(database, config), /EEXIST/);
  assert.throws(() => mergeVault(database, config), /unverified/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'Personal file');
  intact();
});

test('a late edit to a generated note blocks its replacement', t => {
  const { config, database, courseDir, body, intact, note } = duplicateFixture(t);
  mergeVault(database, config);
  fs.writeFileSync(path.join(courseDir(), 'copy.pdf'), body);
  const target = path.join(courseDir(), 'MyAberdeen', 'Files.md');
  const sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    sync(fd);
    fs.writeFileSync(target, 'Personal edit');
  });
  assert.throws(() => mergeVault(database, config), /edited/);
  assert.equal(note(), 'Personal edit');
  intact();
});

test('a replaced staging file is neither published nor removed', t => {
  const { config, database, courseDir, root, intact } = duplicateFixture(t);
  const directory = path.join(courseDir(), 'MyAberdeen');
  const sync = fs.fsyncSync;
  const close = fs.closeSync;
  let pending: number | undefined;
  let replaced = '';
  t.mock.method(fs, 'fsyncSync', (fd: number) => { sync(fd); pending = fd; });
  const mock = t.mock.method(fs, 'closeSync', (fd: number) => {
    close(fd);
    if (fd !== pending) return;
    pending = undefined;
    replaced = path.join(directory, fs.readdirSync(directory)[0]);
    fs.renameSync(replaced, path.join(root, 'saved.tmp'));
    fs.writeFileSync(replaced, 'Unrelated file');
  });
  assert.throws(() => mergeVault(database, config), /verify staged/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(replaced, 'utf8'), 'Unrelated file');
  assert.equal(fs.existsSync(path.join(directory, 'Index.md')), false);
  intact();
});

test('a changed vault copy cannot earn a link from an earlier hash', t => {
  const { config, database, uni, body, note, intact } = duplicateFixture(t);
  const copy = path.join(uni, 'copy.pdf');
  fs.writeFileSync(copy, body);
  const read = fs.readFileSync;
  let moved = false;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (args[0] === copy && !moved) {
      moved = true;
      fs.writeFileSync(copy, 'Revised');
    }
    return bytes;
  });
  assert.equal(mergeVault(database, config).linkedRecords, 0);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'Revised');
  assert.doesNotMatch(note(), /Vault copy/);
  intact();
});

test('CLI does not touch unselected raw exports even through shared directory junctions', t => {
  const fixture = duplicateFixture(t);
  const { database, config, intact } = fixture;
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  const term = path.join(config.downloadDir, '2026-27');
  const other = path.join(term, 'CS2000_27');
  const target = path.join(other, '_course-data', 'course.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'Other course');
  fs.symlinkSync(other, path.join(term, 'CS1000_27'), 'junction');
  fs.symlinkSync(other, path.join(config.downloadDir, '_archive'), 'junction');
  const run = offlineCli(fixture);
  for (const flags of [['--dry-run'], []]) {
    const result = run('merge-vault', '--course', 'CS1000_27', ...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /downloadDir/);
    assert.equal(fs.existsSync(path.join(fixture.courseDir(), 'MyAberdeen')), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'Other course');
    assert.equal(fs.existsSync(path.join(other, 'index.json')), false);
    intact();
  }
});

for (const suffix of [[], ['_course-data'], ['_course-data', 'grades.json'], ['recordings', 'id', 'captions.txt']]) {
  test('scoped raw exports reject incoming links at ' + (suffix.join('/') || 'course root'), t => {
    const fixture = duplicateFixture(t);
    const { database, config, intact } = fixture;
    database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
    database.upsertGrade('course', { id: 'grade', score: 19 });
    const term = path.join(config.downloadDir, '2026-27');
    const selected = path.join(term, 'CS1000_27');
    const link = path.join(term, 'CS2000_27', ...suffix);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try { fs.symlinkSync(path.join(selected, ...suffix), link, suffix.length > 1 ? 'file' : 'junction'); }
    catch (error) {
      if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
      return t.skip('Native file symlink unavailable');
    }
    for (const dryRun of [true, false]) {
      assert.throws(() => mergeVault(database, config, { courseIds: ['course'], dryRun, refreshExports: true }), /downloadDir/);
    }
    assert.equal(fs.existsSync(selected), false);
    assert.equal(fs.existsSync(path.join(fixture.courseDir(), 'MyAberdeen')), false);
    intact();
  });
}

test('vault destinations cannot sit inside another archive or contain the raw output tree', t => {
  const { database, config, root, uni } = duplicateFixture(t);
  const other = new ArchiveDatabase(path.join(root, 'second.sqlite'));
  const vaultRoot = path.join(root, 'second-downloads', 'vault');
  try {
    bindArchive(other.db, 'other', path.dirname(vaultRoot));
    fs.mkdirSync(path.join(vaultRoot, 'Uni'), { recursive: true });
    for (const dryRun of [true, false]) {
      assert.throws(() => mergeVault(database, { ...config, vaultRoot }, { dryRun }), /downloadDir/);
      assert.throws(() => mergeVault(database, { ...config, downloadDir: path.join(uni, 'raw') }, { dryRun }), /downloadDir/);
    }
    assert.deepEqual(fs.readdirSync(path.join(vaultRoot, 'Uni')), []);
    assert.deepEqual(fs.readdirSync(uni), []);
  } finally { other.close(); }
});

test('vault refresh checks the archive owner even for the same course and unchanged notes', t => {
  const { root, database, config, courseDir } = duplicateFixture(t);
  const directory = path.join(courseDir(), 'MyAberdeen');
  const grade = path.join(directory, 'Gradebook.md');
  database.upsertGrade('course', { id: 'quiz', score: 19 });
  mergeVault(database, config);
  const before = fs.readFileSync(grade, 'utf8');
  assert.match(before, /\| 19 \|/);
  for (const file of fs.readdirSync(directory)) assert.doesNotMatch(fs.readFileSync(path.join(directory, file), 'utf8'), /synthetic-owner/);
  const second = new ArchiveDatabase(path.join(root, 'other.sqlite'));
  try {
    bindArchive(second.db, 'different-owner', path.join(root, 'other-downloads'));
    second.upsertCourse({ id: 'course', courseId: 'CS1000_27', name: 'Course' }, '2026-27');
    second.upsertGrade('course', { id: 'quiz', score: 2 });
    for (const dryRun of [true, false]) {
      assert.throws(() => mergeVault(second, { ...config, databasePath: second.path }, { dryRun }), /unverified|owner/i);
      assert.equal(fs.readFileSync(grade, 'utf8'), before);
    }
  } finally { second.close(); }
  database.upsertGrade('course', { id: 'quiz', score: 17 });
  mergeVault(database, config);
  assert.match(fs.readFileSync(grade, 'utf8'), /\| 17 \|/);
});

test('unclaimed archives and malformed owners cannot create or refresh notes', t => {
  const { database, config, note } = duplicateFixture(t);
  mergeVault(database, config);
  const before = note();
  database.db.prepare("DELETE FROM meta WHERE key='user_id'").run();
  for (const owner of [null, 'different-owner', '', ' ', 'synthetic-owner\0other', 'invalid\uFFFD']) {
    if (owner !== null) database.db.prepare("INSERT OR REPLACE INTO meta VALUES('user_id',?)").run(owner);
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { dryRun }), /owner|unverified|account ID/i);
    assert.equal(note(), before);
  }
});

for (const alias of ['course', 'generated folder', 'Gradebook.md', 'default', 'configured only']) {
  test('unselected ' + alias + ' cannot expose a future selected output', t => {
    const { database, config, courseDir, uni } = duplicateFixture(t);
    const a = courseDir();
    const b = courseDir('CS2000');
    if (alias !== 'configured only') database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
    const settings = { ...config, courseDirectories: {} as Record<string, string> };
    if (alias === 'default') settings.courseDirectories.course = path.relative(uni, b);
    else {
      const suffix = alias === 'generated folder' ? ['MyAberdeen'] : alias === 'Gradebook.md' ? ['MyAberdeen', alias] : [];
      if (alias === 'configured only' || alias === 'course') settings.courseDirectories.other = path.relative(uni, b);
      const link = path.join(b, ...suffix);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      try { fs.symlinkSync(path.join(a, ...suffix), link, alias === 'Gradebook.md' ? 'file' : 'junction'); }
      catch (error) {
        if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
        return t.skip('Native file symlink unavailable');
      }
    }
    for (const dryRun of [true, false]) {
      assert.throws(() => mergeVault(database, settings, { courseIds: ['course'], dryRun }), /conflict/i);
      assert.equal(fs.existsSync(a), false);
      assert.equal(fs.existsSync(path.join(b, 'MyAberdeen', 'Index.md')), false);
    }
  });
}

test('an incoming link to an existing generated note blocks a scoped refresh', { skip: process.platform === 'win32' }, t => {
  const { database, config, courseDir } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  mergeVault(database, config, { courseIds: ['course'] });
  const target = path.join(courseDir(), 'MyAberdeen', 'Gradebook.md');
  const other = path.join(courseDir('CS2000'), 'MyAberdeen');
  fs.mkdirSync(other, { recursive: true });
  fs.symlinkSync(path.relative(other, target), path.join(other, 'Gradebook.md'));
  const before = fs.readFileSync(target);
  database.upsertGrade('course', { id: 'quiz', score: 9 });
  for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, config, { courseIds: ['course'], dryRun }), /conflict/i);
  assert.deepEqual(fs.readFileSync(target), before);
});

test('raw export trees of other courses and the archive index are reserved', t => {
  const { database, config, uni } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
  for (const relative of ['2026-27/CS2000_27/notes', '_archive/course']) {
    const settings = { ...config, downloadDir: uni, courseDirectories: { course: relative } };
    for (const dryRun of [true, false]) assert.throws(() => mergeVault(database, settings, { courseIds: ['course'], dryRun }), /conflict/i);
    assert.deepEqual(fs.readdirSync(uni), []);
  }
});

test('missing raw exports and transcripts are not presented as links', t => {
  const { database, config, courseDir } = duplicateFixture(t);
  const id = '11111111-1111-1111-1111-111111111111';
  storeRecording(database, 'course', { id, title: 'Recording', transcripts: {} }, 'synthetic-owner');
  const read = (name: string) => fs.readFileSync(path.join(courseDir(), 'MyAberdeen', name), 'utf8');
  mergeVault(database, config);
  assert.doesNotMatch(read('Index.md'), /\[Open folder\]/);
  assert.doesNotMatch(read('Recordings.md'), /\[Offline transcript\]|\(undefined\)/);
  const folder = path.join(config.downloadDir, '2026-27', 'CS1000_27', 'recordings', id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'README.md'), 'Transcript');
  mergeVault(database, config);
  assert.match(read('Index.md'), /\[Open folder\]/);
  assert.match(read('Recordings.md'), /\[Offline transcript\]/);
});

for (const variant of ['configured', 'previous owner', 'nested link']) {
  test('ordinary vault default remains reserved with ' + variant, { skip: process.platform === 'win32' }, t => {
    const { database, config, root, courseDir, uni } = duplicateFixture(t);
    database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
    const target = path.join(courseDir(), 'MyAberdeen', 'Gradebook.md');
    const other = path.join(courseDir('CS2000'), 'MyAberdeen');
    fs.mkdirSync(other, { recursive: true });
    let link = path.relative(other, target);
    const settings = { ...config, courseDirectories: {} as Record<string, string> };
    if (variant === 'configured') settings.courseDirectories.other = 'Previous';
    if (variant === 'previous owner') {
      const prior = path.join(uni, '2025-26', 'Courses', 'CS2000 - Prior', 'MyAberdeen');
      fs.mkdirSync(prior, { recursive: true });
      fs.writeFileSync(path.join(prior, 'Index.md'), '- Blackboard course ID: `other`\n');
    }
    if (variant === 'nested link') {
      fs.mkdirSync(path.join(root, 'links'));
      const alias = path.join(root, 'links', 'parent');
      fs.symlinkSync(config.vaultRoot, alias);
      link = path.relative(other, alias) + '/../' + path.relative(root, target);
    }
    fs.symlinkSync(link, path.join(other, 'Gradebook.md'));
    for (const dryRun of [true, false]) {
      assert.throws(() => mergeVault(database, settings, { courseIds: ['course'], dryRun }), /conflict/i);
      assert.equal(fs.existsSync(target), false);
    }
  });
}

for (const variant of ['directory', 'note', 'existing']) {
  test('unselected vault link to raw ' + variant + ' stops preview, merge and standalone export', t => {
    const f = duplicateFixture(t);
    const { database, courseDir, config } = f;
    database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
    database.upsertGrade('course', { id: 'grade', score: 19 });
    const run = offlineCli(f);
    const target = path.join(config.downloadDir, '2026-27', 'CS1000_27', '_course-data', 'grades.json');
    if (variant === 'existing') assert.equal(run('export', '--course', 'course').status, 0);
    const original = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    const other = path.join(courseDir('CS2000'), 'MyAberdeen');
    const link = variant === 'directory' ? other : path.join(other, 'Gradebook.md');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try { fs.symlinkSync(variant === 'directory' ? path.dirname(target) : target, link, variant === 'directory' ? 'junction' : 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
      return t.skip('Native file symlink unavailable');
    }
    database.upsertGrade('course', { id: 'grade', score: 13 });
    const settings = { ...config, courseDirectories: { other: 'Moved' } };
    for (const courseIds of [['course', 'other'], ['other', 'course'], undefined]) {
      assert.throws(() => planExport(database, settings, courseIds), /conflict/i);
      assert.throws(() => exportArchive(database, settings, { courseIds }), /conflict/i);
      assert.deepEqual(fs.existsSync(target) ? fs.readFileSync(target) : undefined, original);
    }
    for (const cmd of ['merge-vault', 'export']) for (const flags of [['--dry-run'], []]) {
      const result = run(cmd, '--course', 'course', ...flags);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /conflict/i);
      assert.deepEqual(fs.existsSync(target) ? fs.readFileSync(target) : undefined, original);
      assert.equal(fs.existsSync(path.join(courseDir(), 'MyAberdeen')), false);
    }
  });
}

for (const location of ['default', 'previous']) {
  for (const existing of [false, true]) {
    test('moving both courses preserves ' + location + ' vault reservations with ' + (existing ? 'existing' : 'future') + ' notes', t => {
      const { database, config, uni, courseDir } = duplicateFixture(t);
      database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Course' }, '2026-27');
      const mark = (score: number) => database.upsertGrade('course', { id: 'quiz', title: 'Private mark', score });
      mark(19);
      const target = path.join(courseDir(), 'MyAberdeen', 'Gradebook.md');
      if (existing) mergeVault(database, config, { courseIds: ['course'] });
      const before = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
      const old = location === 'previous' ? path.join(uni, '2025-26', 'Courses', 'CS2000 - Earlier') : courseDir('CS2000');
      const link = path.join(old, 'MyAberdeen', 'Gradebook.md');
      if (location === 'previous') {
        mergeVault(database, { ...config, courseDirectories: { other: path.relative(uni, old) } }, { courseIds: ['other'] });
        fs.renameSync(link, link + '.saved');
      }
      fs.mkdirSync(path.dirname(link), { recursive: true });
      try { fs.symlinkSync(target, link, 'file'); }
      catch (error) {
        if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
        return t.skip('Native file symlink unavailable');
      }
      mark(12);
      const settings = { ...config, courseDirectories: { other: 'Moved' } };
      for (const courseIds of [['course'], ['course', 'other'], ['other', 'course'], undefined]) {
        for (const dryRun of [true, false]) {
          assert.throws(() => mergeVault(database, settings, { courseIds, dryRun, refreshExports: true }), /conflict/i);
          assert.deepEqual(fs.existsSync(target) ? fs.readFileSync(target) : undefined, before);
          assert.equal(fs.existsSync(path.join(config.downloadDir, '_archive')), false);
          assert.equal(fs.existsSync(path.join(uni, 'Moved')), false);
        }
      }
      fs.unlinkSync(link);
      for (const dryRun of [true, false, false]) mergeVault(database, settings, { dryRun, refreshExports: true });
      assert.match(fs.readFileSync(target, 'utf8'), /Private mark.*12/);
      assert.ok(fs.existsSync(path.join(uni, 'Moved', 'MyAberdeen', 'Index.md')));
    });
  }
}

test('distinct pinned vault folders with a shared module prefix remain reusable', t => {
  const { database, config, uni } = duplicateFixture(t);
  database.upsertCourse({ id: 'other', courseId: 'CS1000_28', name: 'Second' }, '2026-27');
  const courseDirectories = { course: '2026-27/Courses/CS1000 - First pinned', other: '2026-27/Courses/CS1000 - Second pinned' };
  for (const dryRun of [true, false, true, false]) mergeVault(database, { ...config, courseDirectories }, { dryRun });
  for (const [id, directory] of Object.entries(courseDirectories)) {
    const index = fs.readFileSync(path.join(uni, directory, 'MyAberdeen', 'Index.md'), 'utf8');
    assert.ok(index.includes('Blackboard course ID: `' + id + '`'));
  }
});

for (const previous of ['Earlier', 'Faculty/Autumn/Earlier']) {
  for (const raw of [false, true]) for (const junction of [false, true]) {
    test(`prior custom ${previous} protects ${raw ? 'raw' : 'note'} ${junction ? 'directory' : 'file'} links`, t => {
      const { database, config, uni, courseDir } = duplicateFixture(t);
      database.upsertCourse({ id: 'other', courseId: 'CS2000_27', name: 'Other' }, '2026-27');
      database.upsertGrade('other', { id: 'g', title: 'Other mark', score: 11 });
      database.upsertGrade('course', { id: 'g', title: 'Private mark', score: 19 });
      mergeVault(database, { ...config, courseDirectories: { other: previous } }, { courseIds: ['other'] });
      const old = path.join(uni, previous, 'MyAberdeen');
      const index = path.join(old, 'Index.md');
      const original = fs.readFileSync(index);
      const link = path.join(old, 'Gradebook.md');
      const saved = link + '.saved';
      fs.renameSync(link, saved);
      const note = path.join(courseDir(), 'MyAberdeen', 'Gradebook.md');
      const grades = path.join(config.downloadDir, '2026-27', 'CS1000_27', '_course-data', 'grades.json');
      const target = raw ? grades : note;
      try { fs.symlinkSync(junction ? path.dirname(target) : target, link, junction ? 'junction' : 'file'); }
      catch (error) {
        if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error;
        return t.skip('Native file symlink unavailable');
      }
      const settings = { ...config, courseDirectories: { other: 'Moved' } };
      for (const courseIds of [['course'], ['course', 'other'], ['other', 'course'], undefined]) {
        for (const dryRun of [true, false]) {
          assert.throws(() => mergeVault(database, settings, { courseIds, dryRun, refreshExports: true }), /conflict/i);
        }
        if (raw) {
          assert.throws(() => planExport(database, settings, courseIds), /conflict/i);
          assert.throws(() => exportArchive(database, settings, { courseIds }), /conflict/i);
        }
        for (const file of [courseDir(), path.join(uni, 'Moved'), path.join(config.downloadDir, '_archive'), grades]) {
          assert.equal(fs.existsSync(file), false);
        }
      }
      fs.unlinkSync(link);
      for (const dryRun of [true, false, false]) mergeVault(database, settings, { dryRun, refreshExports: true });
      assert.match(fs.readFileSync(note, 'utf8'), /Private mark.*19/);
      assert.match(fs.readFileSync(path.join(uni, 'Moved', 'MyAberdeen', 'Gradebook.md'), 'utf8'), /Other mark.*11/);
      assert.deepEqual(fs.readFileSync(index), original);
      assert.match(fs.readFileSync(saved, 'utf8'), /Other mark.*11/);
    });
  }
}

test('vault discovery skips directory links and keeps custom indexes out of automatic module selection', t => {
  const { database, config, uni, courseDir, root } = duplicateFixture(t);
  const custom = 'Faculty/CS1000 - Custom';
  mergeVault(database, { ...config, courseDirectories: { course: custom } });
  const external = path.join(root, 'external');
  fs.mkdirSync(path.join(external, 'MyAberdeen'), { recursive: true });
  fs.writeFileSync(path.join(external, 'MyAberdeen', 'Index.md'), '- Blackboard course ID: `other`');
  fs.symlinkSync(uni, path.join(uni, 'Faculty', 'cycle'), 'junction');
  fs.symlinkSync(external, path.join(uni, 'Faculty', 'outside'), 'junction');
  const personal = path.join(uni, 'Faculty', 'Index.md');
  fs.writeFileSync(personal, 'Personal');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
    assert.doesNotMatch(String(args[0]), /[/\\](?:outside|cycle|external)[/\\]/);
    assert.notEqual(args[0], personal);
    return read(...args);
  });
  assert.equal(mergeVault(database, config, { dryRun: true }).courses[0].directory, courseDir());
  mergeVault(database, config, { refreshExports: true });
  assert.ok(fs.existsSync(path.join(courseDir(), 'MyAberdeen', 'Gradebook.md')));
  assert.equal(read(personal, 'utf8'), 'Personal');
});

test('unreadable custom subtrees stop vault and raw publication before writing', t => {
  const { database, config, uni } = duplicateFixture(t);
  const blocked = path.join(uni, 'Faculty', 'Earlier');
  fs.mkdirSync(blocked, { recursive: true });
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof list>) => {
    if (args[0] === blocked) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return list(...args);
  });
  for (const dryRun of [true, false]) {
    assert.throws(() => mergeVault(database, config, { dryRun, refreshExports: true }), /cannot check/i);
  }
  assert.throws(() => exportArchive(database, config), /cannot check/i);
  assert.deepEqual(fs.readdirSync(uni), ['Faculty']);
  assert.equal(fs.existsSync(path.join(config.downloadDir, '_archive')), false);
});

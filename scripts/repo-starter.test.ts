import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { violations } from './check-comments.ts';
import { comments } from './comment-check/comments.ts';
import { git } from './repo-starter.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'myab guard '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    const previous = process.env[key];
    if (previous !== undefined) t.after(() => { process.env[key] = previous; });
    delete process.env[key];
  }
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  function write(path: string, text = '') {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function snapshot() {
    git(root, 'add', '-f', '-A');
    return git(root, 'write-tree').toString().trim();
  }
  return { root, write, snapshot };
}

test('tracked paths, feature evidence, private data and conflict markers', t => {
  const { root, write, snapshot } = fixture(t);
  const check = () => spawnSync(process.execPath, [join(import.meta.dirname, 'repo-starter.ts'), 'check', '.'], {
    cwd: root, encoding: 'utf8'
  });
  for (const file of ['.gitignore', '.repo-starter.json']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(root, file));
  }
  const manifest = 'docs/feature-map.json';
  const feature = { id: 'login', code: ['app.ts'], tests: ['test.ts'], docs: ['guide.md'] };
  write(manifest, JSON.stringify([feature]));
  for (const name of ['app.ts', 'test.ts', 'guide.md', 'config.example.json', '.env.example']) write(name);
  write('binary', '\0<<<<<<< example');
  snapshot();
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  const hash = git(root, 'rev-parse', ':app.ts').toString().trim();
  const conflict = spawnSync('git', ['update-index', '--index-info'], {
    cwd: root, input: `0 ${hash}\tapp.ts\n100644 ${hash} 2\tapp.ts\n`, encoding: 'utf8'
  });
  assert.equal(conflict.status, 0, conflict.stderr);
  const unresolved = check();
  assert.equal(unresolved.status, 1, unresolved.stderr);
  assert.match(unresolved.stderr, /Git index has unresolved merges/);

  const sensitive = ['config.json', 'chrome-profile/Cookies', 'downloads/file.pdf', '.env.local',
    'playwright/.auth/state.json', 'archive.sqlite3-wal', 'text-cache/body.txt', 'data/file.DB.wal',
    'nested/exports/data', '.data/value', 'lecture.srt', 'test.VTT', 'metadata.info.json', 'text.zst'];
  for (const name of sensitive) write(name);
  snapshot();
  write('local.ts');
  write('app.ts', '<<<<<<< branch\n');
  write(manifest, JSON.stringify([feature, { ...feature, tests: ['guide.md', 'local.ts'] }, { id: 'empty' }]));
  const result = check();
  assert.equal(result.status, 1, result.stderr);
  for (const name of sensitive) assert.ok(result.stderr.includes(`${name}: tracked runtime`), result.stderr);
  for (const reason of ['duplicate feature id', 'documentation belongs in docs', 'invalid tests path: local.ts',
    'unresolved conflict marker', 'invalid code references', 'invalid tests references']) {
    assert.ok(result.stderr.includes(reason), result.stderr);
  }
  write('.repo-starter.json', '{"runtime_data":false}');
  const disabled = check();
  assert.equal(disabled.status, 2, disabled.stderr);
  assert.match(disabled.stderr, /runtime_data must be enabled/);
});

test('renames retain only exact old comments, including heavily edited JavaScript conversions', t => {
  const { root, write, snapshot } = fixture(t);
  const source = '#!/usr/bin/env node\n// existing\nexport const label = "original example of a renamed file";\n';
  write('old name.js', source);
  write('converted.mjs', '// retained\nexport const old = 1;\n');
  write('edited.ts', 'const n: number = 1; // original\n');
  const base = snapshot();
  rmSync(join(root, 'old name.js'));
  rmSync(join(root, 'converted.mjs'));
  write('new name.ts', source + '// existing\n');
  write('converted.ts', 'type Item = { value: string };\n// retained\n/* new */\n');
  write('added.cts', 'const text = "// existing"; // new\n');
  write('edited.ts', 'const n: number = 2; // modified\n');
  snapshot();
  assert.deepEqual(violations(root, base).sort(), [
    'added.cts:1: new source comment: // new',
    'converted.ts:3: new source comment: /* new */',
    'edited.ts:1: new source comment: // modified',
    'new name.ts:4: new source comment: // existing'
  ]);
  write('.comment-exceptions.json', JSON.stringify({
    'new name.ts': ['// existing'], 'added.cts': ['// new'], 'converted.ts': ['/* new */'], 'edited.ts': ['// modified']
  }));
  assert.deepEqual(violations(root, base), ['new name.ts:4: new source comment: // existing']);
  write('.comment-exceptions.json', '{"added.cts":[0]}');
  assert.throws(() => violations(root, base), /exact comment strings/);
});

test('parsers distinguish comments from strings, regexes, template text, JSX and shebangs', () => {
  const sample = [
    '#!/usr/bin/env node',
    'const url = "https://example.test/path/*data*/";',
    'const pattern = /[//]/;',
    'const text = `// template ${/* embedded */ url} /* template */`;',
    '/* block', 'second line */ // trailing'
  ].join('\r\n');
  for (const extension of ['ts', 'cts', 'mts', 'tsx', 'js', 'cjs', 'mjs']) {
    assert.deepEqual(comments('app.' + extension, Buffer.from(sample)), [
      { line: 4, text: '/* embedded */' },
      { line: 5, text: '/* block\nsecond line */' },
      { line: 6, text: '// trailing' }
    ]);
  }
  assert.deepEqual(comments('app.tsx', Buffer.from('const view = <div>// text{/* real */}</div>')), [
    { line: 1, text: '/* real */' }
  ]);
  assert.throws(() => comments('app.ts', Buffer.from('const value: = ;')));
  assert.throws(() => comments('app.mjs', Buffer.from('return 1;')));
  assert.deepEqual(comments('app.cjs', Buffer.from('return 1;')), []);
});

test('Python tokenisation preserves shebangs and docstrings', t => {
  if (process.platform === 'win32' || (!process.env.CI && spawnSync('python3', ['--version']).status !== 0)) {
    return t.skip('Python guard runs in the Linux security job.');
  }
  const sample = '#!/usr/bin/env python3\n"""# docstring"""\nvalue = "# data"  # actual\n';
  assert.deepEqual(comments('app.py', Buffer.from(sample)), [{ line: 3, text: '# actual' }]);
});

import fs from 'node:fs/promises';
import { assertSupportedRuntime, RELEASE_NODE } from '../src/runtime-policy.js';
assertSupportedRuntime();
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const platformName = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const name = `myab-v${pkg.version}-${platformName}-${process.arch}`;
const archive = path.join(root, 'dist', `${name}.${process.platform === 'win32' ? 'zip' : 'tar.gz'}`);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'myab smoke '));
try {
  const digest = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  assert.equal((await fs.readFile(`${archive}.sha256`, 'utf8')).split(' ')[0], digest);
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:MYAB_PACKAGE_INPUT -DestinationPath $env:MYAB_PACKAGE_OUTPUT'], {
      env: { ...process.env, MYAB_PACKAGE_INPUT: archive, MYAB_PACKAGE_OUTPUT: temp }
    });
  } else execFileSync('tar', ['-xzf', archive, '-C', temp]);
  const bundle = path.join(temp, name);
  const app = path.join(bundle, 'lib', 'app');
  const runtime = path.join(bundle, 'lib', 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  assert.match(await fs.readFile(path.join(app, 'LICENSE'), 'utf8'), /MIT License[\s\S]*Jacob Corbett/);
  assert.equal(JSON.parse(await fs.readFile(path.join(app, 'package.json'), 'utf8')).license, 'MIT');
  await fs.access(path.join(app, 'SECURITY.md'));
  await fs.access(path.join(app, 'CONTRIBUTING.md'));
  const docs = (await fs.readdir(path.join(root, 'docs'))).filter(name => name.endsWith('.md'));
  const expectedMedia = new Set();
  const checkCopy = async item => {
    const source = await fs.readFile(path.join(root, item));
    assert.ok(source.length && source.equals(await fs.readFile(path.join(app, item))), `Stale or empty release file: ${item}`);
    return source;
  };
  await checkCopy('docs/feature-map.json');
  for (const item of ['README.md', ...docs.map(name => `docs/${name}`)]) {
    const guide = (await checkCopy(item)).toString();
    for (const match of guide.matchAll(/[("'](?:docs\/)?media\/([\w.-]+)/g)) expectedMedia.add(match[1]);
  }
  assert.ok(expectedMedia.has('terminal-mobile.svg'));
  assert.deepEqual((await fs.readdir(path.join(app, 'docs/media'))).sort(), [...expectedMedia].sort());
  for (const name of expectedMedia) await checkCopy(`docs/media/${name}`);
  const state = path.join(temp, 'private-state');
  const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', MYAB_CONFIG: path.join(state, 'config.json'), MYAB_STATE_DIR: state, MYAB_DATABASE: path.join(state, 'archive.sqlite'), MYAB_PROFILE_DIR: path.join(state, 'profile'), MYAB_DOWNLOAD_DIR: path.join(state, 'downloads'), MYAB_VAULT: path.join(state, 'vault') };
  // Exercise the actual launcher, including extraction to a path containing spaces.
  const run = args => {
    const launcher = path.join(bundle, process.platform === 'win32' ? 'myab.cmd' : 'myab');
    const result = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${launcher}" ${args.join(' ')}"`], { cwd: temp, env, encoding: 'utf8', windowsVerbatimArguments: true })
      : spawnSync(launcher, args, { cwd: temp, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result.stdout;
  };
  assert.match(run(['help']), /Usage: myab/);
  assert.match(run(['help']), /panopto-sync/);
  assert.doesNotMatch(run(['help']), /obsidian|vault/i);
  assert.match(run(['merge-vault', '--help']), /Obsidian/);
  assert.match(run(['recordings', '--help']), /--search byte --format text/);
  for (const shell of ['bash', 'zsh', 'fish', 'powershell']) assert.match(run(['completion', shell]), /recordings/);
  const demo = run(['demo']);
  assert.match(demo, /CS1000_27.*Example Computing/);
  assert.match(demo, /\[00:00:12\.000\].*Eight bits form a byte/);
  assert.match(demo, /Binary lab\.md[\s\S]+Next cursor/);
  assert.doesNotMatch(demo, /Enter for/);
  assert.ok(!demo.includes('\x1b'));
  await assert.rejects(fs.access(state), { code: 'ENOENT' });
  await fs.access(path.join(app, 'skills/myaberdeen-cli/SKILL.md'));
  assert.equal(run(['version']).trim(), pkg.version);
  const build = JSON.parse(await fs.readFile(path.join(bundle, 'BUILD.json'), 'utf8'));
  assert.equal(build.node, `v${RELEASE_NODE}`);
  assertSupportedRuntime(build.node);
  await fs.access(path.join(app, 'CHANGELOG.md'));
  assert.equal(JSON.parse(run(['paths'])).stateDir, state);
  assert.equal(JSON.parse(run(['doctor'])).node, JSON.parse(await fs.readFile(path.join(bundle, 'BUILD.json'), 'utf8')).node);
  // Run the bundled dependency graph and SQLite against synthetic data, without Chrome or an account.
  const fixture = `
    import { ArchiveDatabase } from './src/database.js';
    import { chromium, request } from 'playwright-core';
    import { storeRecording, viewerUrl } from './src/panopto-data.js';
    const db = new ArchiveDatabase(process.env.MYAB_DATABASE);
    if (db.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('SQLite integrity failed');
    db.upsertCourse({id:'synthetic',courseId:'CS1000_27',name:'Synthetic course',isAvailable:true});
    db.startRun();
    db.upsertContent('synthetic', null, {id:'page',title:'Synthetic page',body:'Synthetic baseline wording'});
    storeRecording(db, 'synthetic', {id:'11111111-1111-1111-1111-111111111111',url:viewerUrl('11111111-1111-1111-1111-111111111111'),title:'Synthetic recording',duration:3,transcripts:{'1':{captions:[{start:0,duration:3,text:'Synthetic transcript'}]}}});
    db.close();
    if (chromium.name() !== 'chromium') throw new Error('Missing Playwright browser dependency');
    const context = await request.newContext();
    await context.dispose();
  `;
  execFileSync(runtime, ['--input-type=module', '-e', fixture], { cwd: app, env, stdio: 'inherit' });
  JSON.parse(run(['status']));
  for (const command of ['status', 'brief']) assert.match(run([command, '--format', 'text']), /CS1000_27.*Synthetic course/);
  assert.match(run(['changes', '--format', 'text']), /Next cursor/);
  assert.match(run(['recordings', '--course', 'CS1000_27', '--search', 'transcript', '--format', 'text']), /\[00:00:00\.000\] Language ID 1\s+Synthetic transcript/);
  assert.equal(JSON.parse(run(['content-history', '--course', 'CS1000_27', '--enable'])).versions, 1);
  const contentVersion = JSON.parse(run(['content-history', '--course', 'CS1000_27', '--id', 'page']))[0].version;
  assert.equal(JSON.parse(run(['content-history', '--course', 'CS1000_27', '--id', 'page', '--version', String(contentVersion)])).after.text, 'Synthetic baseline wording');
  assert.equal(JSON.parse(run(['content-history', '--course', 'CS1000_27', '--disable'])).versions, 1);
  assert.equal(JSON.parse(run(['recordings', '--course', 'CS1000_27']))[0].captionCount, 1);
  assert.match(run(['transcript', '--course', 'CS1000_27', '--id', '11111111-1111-1111-1111-111111111111', '--format', 'srt']), /Synthetic transcript/);
  assert.equal(JSON.parse(run(['doctor'])).databaseIntegrity, 'ok');
  console.log(`Portable release smoke check passed: ${name}`);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}

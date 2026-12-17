import fs from 'node:fs/promises';
import { assertSupportedRuntime, RELEASE_NODE } from '../src/runtime-policy.ts';
assertSupportedRuntime();
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { firstObject, object, parseObject } from './json.ts';
import { manifest, modules, releaseTarget, root, runtimeLock, runtimePackages } from './portable.ts';

const { name, archive } = releaseTarget();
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
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(parseObject(await fs.readFile(path.join(app, 'package.json'), 'utf8')), manifest);
  assert.deepEqual(parseObject(await fs.readFile(path.join(app, 'package-lock.json'), 'utf8')), runtimeLock);
  assert.deepEqual((await fs.readdir(path.join(app, 'src'))).sort(), modules.map(m => m + '.js').sort());
  const installed = (await fs.readdir(path.join(app, 'node_modules'))).filter(n => !n.startsWith('.'));
  assert.deepEqual(installed.sort(), runtimePackages.map(([key]) => key.slice('node_modules/'.length)).sort());
  for (const [key] of runtimePackages) await fs.access(path.join(app, key, 'LICENSE'));
  await fs.access(path.join(bundle, 'lib/runtime/LICENSE'));
  await fs.access(path.join(app, 'SECURITY.md'));
  await fs.access(path.join(app, 'CONTRIBUTING.md'));
  const docs = (await fs.readdir(path.join(root, 'docs'))).filter(name => name.endsWith('.md'));
  const expectedMedia = new Set<string>();
  const checkCopy = async (item: string) => {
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
  const run = (args: string[]) => {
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
  assert.equal(run(['version']).trim(), manifest.version);
  const build = parseObject(await fs.readFile(path.join(bundle, 'BUILD.json'), 'utf8'));
  assert.equal(build.version, manifest.version);
  assert.equal(build.platform, process.platform);
  assert.equal(build.arch, process.arch);
  assert.equal(build.node, `v${RELEASE_NODE}`);
  assertSupportedRuntime(build.node);
  await fs.access(path.join(app, 'CHANGELOG.md'));
  assert.equal(parseObject(run(['paths'])).stateDir, state);
  assert.equal(parseObject(run(['doctor'])).node, build.node);
  const fixture = path.join(app, 'scripts/smoke-fixture.ts');
  await fs.mkdir(path.dirname(fixture));
  await fs.copyFile(path.join(root, 'scripts/smoke-fixture.ts'), fixture);
  execFileSync(runtime, [fixture], { cwd: app, env, stdio: 'inherit' });
  parseObject(run(['status']));
  for (const command of ['status', 'brief']) assert.match(run([command, '--format', 'text']), /CS1000_27.*Synthetic course/);
  assert.match(run(['changes', '--format', 'text']), /Next cursor/);
  assert.match(run(['recordings', '--course', 'CS1000_27', '--search', 'transcript', '--format', 'text']), /\[00:00:00\.000\] Language ID 1\s+Synthetic transcript/);
  assert.equal(parseObject(run(['content-history', '--course', 'CS1000_27', '--enable'])).versions, 1);
  const contentVersion = firstObject(run(['content-history', '--course', 'CS1000_27', '--id', 'page'])).version;
  assert.ok(typeof contentVersion === 'number' && Number.isSafeInteger(contentVersion));
  const snapshot = parseObject(run(['content-history', '--course', 'CS1000_27', '--id', 'page', '--version', String(contentVersion)]));
  assert.equal(object(snapshot.after).text, 'Synthetic baseline wording');
  assert.equal(parseObject(run(['content-history', '--course', 'CS1000_27', '--disable'])).versions, 1);
  assert.equal(firstObject(run(['recordings', '--course', 'CS1000_27'])).captionCount, 1);
  assert.match(run(['transcript', '--course', 'CS1000_27', '--id', '11111111-1111-1111-1111-111111111111', '--format', 'srt']), /Synthetic transcript/);
  assert.equal(parseObject(run(['doctor'])).databaseIntegrity, 'ok');
  console.log(`Portable release smoke check passed: ${name}`);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}

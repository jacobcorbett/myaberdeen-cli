import fs from 'node:fs/promises';
import { assertSupportedRuntime, RELEASE_NODE } from '../src/runtime-policy.ts';
assertSupportedRuntime();
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { manifest, modules, releaseTarget, root, runtimeLock } from './portable.ts';

const runtimeVersion = (await fs.readFile(path.join(root, '.node-version'), 'utf8')).trim();
if (runtimeVersion !== RELEASE_NODE) throw new Error('.node-version must match the reviewed release runtime policy.');
assertSupportedRuntime(runtimeVersion);
const platform = process.platform, arch = process.arch;
const { tag, platformName, name, archive: output } = releaseTarget();
if (process.env.RELEASE_TAG && process.env.RELEASE_TAG !== tag) throw new Error(`Release tag ${process.env.RELEASE_TAG} does not match package version ${tag}.`);
const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'myab-build-'));
const bundle = path.join(stage, name);
const app = path.join(bundle, 'lib', 'app');
const runtime = path.join(bundle, 'lib', 'runtime');
const downloadRoot = `https://nodejs.org/dist/v${runtimeVersion}`;
const nodeName = platform === 'win32' ? 'node.exe' : 'node';
const runtimeBase = `node-v${runtimeVersion}-${platform === 'win32' ? 'win' : platform}-${arch}`;
const runtimeArchive = `${runtimeBase}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;

async function download(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
try {
  const compiled = path.join(stage, 'compiled');
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'),
    '-p', 'tsconfig.release.json', '--outDir', compiled], { cwd: root, stdio: 'inherit' });
  await fs.mkdir(path.join(app, 'src'), { recursive: true });
  await fs.mkdir(runtime, { recursive: true });
  for (const module of modules) {
    const file = module + '.js';
    await fs.copyFile(path.join(compiled, file), path.join(app, 'src', file));
  }
  if (platform !== 'win32') await fs.chmod(path.join(app, 'src/cli.js'), 0o755);
  await fs.writeFile(path.join(app, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await fs.writeFile(path.join(app, 'package-lock.json'), JSON.stringify(runtimeLock, null, 2) + '\n');
  const guides = ['authentication', 'demo', 'development', 'installation', 'obsidian', 'panopto', 'usage'];
  const media = [
    'archive.svg', 'banner.png', 'changes.svg', 'demo.json', 'lecture.svg',
    'terminal-demo.gif', 'terminal-demo.mp4', 'terminal-demo.png', 'terminal-mobile.svg'
  ];
  for (const item of [
    ...guides.map(name => `docs/${name}.md`),
    ...media.map(name => `docs/media/${name}`), 'docs/feature-map.json',
    'skills/myaberdeen-cli/SKILL.md', '.node-version', 'README.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
    'SECURITY.md', 'LICENSE', 'AGENTS.md', 'config.example.json'
  ]) {
    await fs.mkdir(path.dirname(path.join(app, item)), { recursive: true });
    await fs.copyFile(path.join(root, item), path.join(app, item));
  }
  const install = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  const command = platform === 'win32' ? 'cmd.exe' : 'npm';
  const args = platform === 'win32' ? ['/d', '/s', '/c', 'npm.cmd', ...install] : install;
  execFileSync(command, args, { cwd: app, stdio: 'inherit' });
  const artifact = runtimeArchive;
  const sums = (await download(`${downloadRoot}/SHASUMS256.txt`)).toString();
  const expected = sums.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(([, file]) => file === artifact)?.[0];
  if (!expected) throw new Error(`No official checksum for ${artifact}`);
  const bytes = await download(`${downloadRoot}/${artifact}`);
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Node runtime checksum mismatch.');
  const archivePath = path.join(stage, runtimeArchive);
  await fs.writeFile(archivePath, bytes);
  if (platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:MYAB_PACKAGE_INPUT -DestinationPath $env:MYAB_PACKAGE_OUTPUT'], {
      env: { ...process.env, MYAB_PACKAGE_INPUT: archivePath, MYAB_PACKAGE_OUTPUT: stage }, stdio: 'inherit'
    });
  } else execFileSync('tar', ['-xzf', archivePath, '-C', stage], { stdio: 'inherit' });
  const extracted = path.join(stage, runtimeBase);
  await fs.copyFile(path.join(extracted, ...(platform === 'win32' ? ['node.exe'] : ['bin', 'node'])), path.join(runtime, nodeName));
  await fs.copyFile(path.join(extracted, 'LICENSE'), path.join(runtime, 'LICENSE'));
  if (platform !== 'win32') await fs.chmod(path.join(runtime, nodeName), 0o755);
  if (platform === 'win32') {
    await fs.writeFile(path.join(bundle, 'myab.cmd'), '@echo off\r\n"%~dp0lib\\runtime\\node.exe" "%~dp0lib\\app\\src\\cli.js" %*\r\nexit /b %errorlevel%\r\n');
  } else {
    await fs.writeFile(path.join(bundle, 'myab'), '#!/bin/sh\n# Keep this launcher beside lib/; add the bundle directory to PATH.\nMYAB_BUNDLE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1\nexec "$MYAB_BUNDLE_DIR/lib/runtime/node" "$MYAB_BUNDLE_DIR/lib/app/src/cli.js" "$@"\n', { mode: 0o755 });
  }
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = !!execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim();
  await fs.writeFile(path.join(bundle, 'BUILD.json'), JSON.stringify({ version: manifest.version, revision, dirty, node: `v${runtimeVersion}`, buildNode: process.version, platform, arch }, null, 2) + '\n');
  await fs.writeFile(path.join(bundle, 'README.txt'), `MyAberdeen CLI ${tag} (${platformName} ${arch})\n\nExtract the entire folder. Run ${platform === 'win32' ? '.\\myab.cmd' : './myab'} help from a terminal.\nKeep lib/ beside the launcher. Node is included; Google Chrome is still required.\nAdd this folder to PATH for the myab command. Do not move or symlink only the launcher.\nSetup and updates: lib/app/README.md\nAI skill: lib/app/skills/myaberdeen-cli/SKILL.md\nBuild details: BUILD.json\nNode and dependency licences are preserved under lib/.\nThese portable bundles are not signed/notarised.\n`);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.rm(output, { force: true });
  if (platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Compress-Archive -LiteralPath $env:MYAB_PACKAGE_INPUT -DestinationPath $env:MYAB_PACKAGE_OUTPUT'], {
      env: { ...process.env, MYAB_PACKAGE_INPUT: bundle, MYAB_PACKAGE_OUTPUT: output }, stdio: 'inherit'
    });
  } else execFileSync('tar', ['-czf', output, '-C', stage, name], { stdio: 'inherit' });
  const sha = createHash('sha256').update(await fs.readFile(output)).digest('hex');
  await fs.writeFile(`${output}.sha256`, `${sha}  ${path.basename(output)}\n`);
  console.log(output);
} finally {
  await fs.rm(stage, { recursive: true, force: true });
}

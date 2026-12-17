import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NODE_RANGE, NODE_MINIMUMS, RELEASE_NODE, assertSupportedRuntime } from '../src/runtime-policy.ts';
import { auditRuntimePolicy } from '../scripts/audit-runtime.ts';
import pkg from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };
import { manifest, modules, releaseTarget, runtimeLock, runtimePackages } from '../scripts/portable.ts';

const releases = [
  { version: 'v22.23.4', security: true, lts: 'Jod' },
  { version: 'v24.22.1', security: true, lts: 'Krypton' },
  { version: 'v24.22.2', security: false, lts: 'Krypton' },
  { version: 'v26.12.1', security: true, lts: 'Lithium' },
  { version: 'v26.13.0', security: false, lts: 'Lithium' },
  { version: 'v26.15.0', security: true, lts: 'Lithium' }
];
const schedule = { v22: { end: '2027-04-30' }, v24: { end: '2028-04-30' }, v26: { end: '2029-04-30' } };
const today = new Date('2026-12-17T12:00:00Z');

test('runtime guard rejects affected patches, EOL majors and unreviewed future/prerelease lines', () => {
  for (const version of ['20.20.0', '22.13.0', '22.23.3', '22.23.4', '23.11.0', '24.0.0', '24.19.0', '24.20.0', '24.22.1', '24.22.2', '25.9.0', '26.12.1', '26.13.0', '26.13.1', '26.14.0', '26.14.99', '27.0.0-alpha.0', '28.0.0']) {
    assert.throws(() => assertSupportedRuntime(version), /Unsupported or unpatched/);
  }
  for (const version of ['26.15.0', 'v26.15.0', '26.15.1']) assert.doesNotThrow(() => assertSupportedRuntime(version));
});

test('engine metadata and pinned runtime cannot drift from the reviewed policy', () => {
  assert.equal(pkg.bin.myab, './src/cli.ts');
  assert.equal(lock.packages[''].bin.myab, 'src/cli.ts');
  assert.equal(pkg.engines.node, NODE_RANGE); assert.equal(lock.packages[''].engines.node, NODE_RANGE);
  assert.equal(fs.readFileSync('.node-version', 'utf8').trim(), RELEASE_NODE);
  assert.ok(Object.values(NODE_MINIMUMS).includes(RELEASE_NODE));
});

test('official security audit accepts supported floors at or above published fixes', () => {
  const result = auditRuntimePolicy(releases, schedule, today);
  assert.deepEqual(result.findings, []); assert.equal(result.checked.length, 1);
});

test('portable metadata points to emitted modules and retains only production dependencies', () => {
  assert.equal(manifest.bin.myab, './src/cli.js');
  assert.equal(runtimeLock.packages[''].bin.myab, 'src/cli.js');
  assert.deepEqual(manifest.dependencies, pkg.dependencies);
  assert.equal(Object.hasOwn(manifest, 'devDependencies'), false);
  assert.equal(Object.hasOwn(runtimeLock.packages[''], 'devDependencies'), false);
  assert.deepEqual(runtimePackages.map(([name]) => name).sort(), ['node_modules/entities', 'node_modules/parse5', 'node_modules/playwright-core']);
  assert.equal(new Set(modules).size, modules.length);
  for (const name of modules) assert.ok(fs.statSync(`src/${name}.ts`).isFile());
  assert.ok(modules.includes('cli'));
  for (const [platform, arch, suffix] of [
    ['darwin', 'arm64', 'macos-arm64.tar.gz'], ['linux', 'x64', 'linux-x64.tar.gz'], ['win32', 'x64', 'windows-x64.zip']
  ] as const) assert.ok(releaseTarget(platform, arch).archive.endsWith(`myab-v${pkg.version}-${suffix}`));
  assert.throws(() => releaseTarget('darwin', 'x64'), /Unsupported/);
});

test('a new official security release fails the audit until policy is updated', () => {
  const result = auditRuntimePolicy([...releases, { version: 'v26.15.1', security: true, lts: 'Lithium' }], schedule, today);
  assert.ok(result.findings.some(f => f.includes('minimum 26.15.0 is below security release v26.15.1')));
  assert.ok(result.findings.some(f => f.includes('Bundled runtime 26.15.0 is below security release')));
});

test('missing official data, EOL support and a missing release pin cannot pass', () => {
  assert.throws(() => auditRuntimePolicy([], schedule, today), /Invalid official/);
  assert.throws(() => auditRuntimePolicy([...releases, { version: 'v26.16.0', security: 'yes' }], schedule, today), /Invalid official/);
  assert.ok(auditRuntimePolicy(releases, { v26: { end: '2029' } }, today).findings.some(f => f.includes('Missing official')));
  assert.ok(auditRuntimePolicy(releases.filter(r => !r.version.startsWith('v26.')), schedule, today).findings.some(f => f.includes('Missing official')));
  assert.ok(auditRuntimePolicy(releases, { ...schedule, v26: { end: '2026-11-01' } }, today).findings.some(f => f.includes('end-of-life')));
  assert.ok(auditRuntimePolicy(releases.filter(r => r.version !== 'v26.15.0'), schedule, today).findings.some(f => f.includes('not an official LTS')));
});

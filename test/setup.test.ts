import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setup } from '../src/setup.ts';
import { ConfigurationError, getConfig } from '../src/config.ts';
import { academicYear } from '../src/course-paths.ts';
import { mergeVault, repairLocalIndex } from '../src/merge.ts';
import { localDoctor } from '../src/health.ts';
import { parseArgs, resumedOptions } from '../src/cli-options.ts';

const courses = [
  { id: '_1_1', courseId: 'CS1000_27', name: 'Test course', term_name: '2026–27' },
  { id: '_2_1', courseId: 'CS2000_27', name: 'Other course' }
];
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = getConfig({ MYAB_STATE_DIR: root, MYAB_CHROME: path.join(root, 'missing-chrome') });
  return { root, config, read: (): unknown => JSON.parse(fs.readFileSync(config.configPath, 'utf8')) };
}
const quiet = { log() {} };

test('new user gets no implicit vault or academic start year', t => {
  const { config } = fixture(t);
  assert.equal(config.vaultRoot, null);
  assert.equal(config.academicStartYear, undefined);
  assert.equal(academicYear('Term 1, 2026-27', config), '2026-27');
  assert.equal(repairLocalIndex(null, config), 0);
  assert.throws(() => mergeVault(null, config), /Obsidian integration is optional/);
});

test('guided setup chooses exact memberships without creating an archive or vault', async t => {
  const { config, read } = fixture(t);
  const answers = ['2,1,2'];
  const messages: string[] = [];
  await setup(config, courses, {}, { log: line => messages.push(line), ask: async () => answers.shift() });
  assert.match(messages.join('\n'), /myab paths.*private and unsynced[\s\S]+myab check --active/);
  assert.deepEqual(read(), { profiles: { current: ['_2_1', '_1_1'] }, profileCodes: { current: [] } });
  assert.equal(fs.existsSync(config.databasePath), false);
  assert.equal(fs.existsSync(config.profileDir), false);
});

test('setup preserves custom settings and other profiles, and validates optional vault', async t => {
  const { root, config, read } = fixture(t);
  const original = { profiles: { current: ['old'], other: ['keep'] }, academicStartYear: 2020, panoptoFolders: { custom: ['folder'] }, custom: true };
  fs.writeFileSync(config.configPath, JSON.stringify(original));
  const vault = path.join(root, 'vault'); fs.mkdirSync(path.join(vault, 'Uni'), { recursive: true });
  await setup(config, courses, { course: ['CS1000_27'], vault }, quiet);
  assert.deepEqual(read(), { ...original, profiles: { current: ['_1_1'], other: ['keep'] }, profileCodes: { current: [] }, vaultRoot: vault });
  assert.equal(getConfig({ MYAB_CONFIG: config.configPath }).vaultRoot, vault);
  await setup(config, courses, {}, { ...quiet, ask: async prompt => {
    assert.match(prompt, /Course numbers/);
    return '2';
  } });
  assert.deepEqual(read(), { ...original, profiles: { current: ['_2_1'], other: ['keep'] }, profileCodes: { current: [] }, vaultRoot: vault });
});

test('cancelled or invalid guided setup leaves existing configuration byte-for-byte intact', async t => {
  const { config } = fixture(t);
  const before = '{"profiles":{"current":["keep"]}}\n'; fs.writeFileSync(config.configPath, before);
  await setup(config, courses, {}, { ...quiet, ask: async () => '' });
  const invalidThenCancel = ['999', ''];
  await setup(config, courses, {}, { ...quiet, ask: async () => invalidThenCancel.shift() });
  await assert.rejects(setup(config, courses, { course: ['CS1000_27'], vault: '/missing-vault' }, quiet), /vault directory not found/);
  await assert.rejects(setup(config, courses, { course: ['CS'] }, quiet), /exactly one/);
  assert.equal(fs.readFileSync(config.configPath, 'utf8'), before);
});

test('setup rejects ambiguous course codes and empty memberships without saving', async t => {
  const { config } = fixture(t);
  await assert.rejects(setup(config, [...courses, { ...courses[0], id: '_3_1' }], { course: ['CS1000_27'] }, quiet), /exactly one/);
  await assert.rejects(setup(config, [], { course: ['CS1000_27'] }, quiet), /No course memberships/);
  await assert.rejects(setup(config, [{ id: '\ud800' }], {}, { ...quiet, ask: async () => '1' }), /Invalid course ID/);
  assert.equal(fs.existsSync(config.configPath), false);
});

test('setup detects configuration changes during prompts', async t => {
  const { config } = fixture(t);
  await assert.rejects(setup(config, courses, {}, { ...quiet, ask: async () => {
    fs.writeFileSync(config.configPath, '{"custom":"new"}'); return '1';
  } }), /changed during setup/);
  assert.equal(fs.readFileSync(config.configPath, 'utf8'), '{"custom":"new"}');
});

test('doctor distinguishes optional vault/tools from missing onboarding configuration', async t => {
  const { config } = fixture(t);
  let result = localDoctor(config);
  assert.equal(result.configFound, false);
  assert.equal(result.currentCoursesConfigured, false);
  assert.equal(result.vaultConfigured, false);
  assert.ok(result.suggestions.some(s => s.includes('myab setup')));
  await setup(config, courses, { course: ['_1_1'] }, quiet);
  result = localDoctor(getConfig({ MYAB_CONFIG: config.configPath }));
  assert.equal(result.configFound, true);
  assert.equal(result.currentCoursesConfigured, true);
  assert.equal(typeof result.extractionTools.pdftotext, 'boolean');
  assert.equal(result.extractionTools.office, true);
  assert.ok(!result.suggestions.some(s => s.includes('then myab setup')));
});

test('setup options accept repeated course selection and validate start years', () => {
  assert.deepEqual(parseArgs(['setup', '--course', '_1_1', '--course', '_2_1', '--academic-start-year', '2025']).options,
    { course: ['_1_1', '_2_1'], academicStartYear: 2025 });
  assert.throws(() => parseArgs(['setup', '--academic-start-year', 'no']), /four-digit year/);
});

test('configuration rejects malformed path, map and profile types without changing the file', t => {
  const { config } = fixture(t);
  for (const value of [
    null, [], { pdftotext: 4 }, { courseDirectories: { example: [] } }, { courseAliases: [] },
    { profiles: { current: [5] } }, { profileCodes: { current: [5] } }, { panoptoFolders: { example: 'folder' } }, { deepCheckHours: '1' }
  ]) {
    const raw = JSON.stringify(value);
    fs.writeFileSync(config.configPath, raw);
    assert.throws(() => getConfig({ MYAB_CONFIG: config.configPath }), ConfigurationError);
    assert.equal(fs.readFileSync(config.configPath, 'utf8'), raw);
  }
});

test('saved run options cannot enable downloads or reset limits via malformed values', () => {
  for (const saved of [null, [], { downloadFiles: 'false' }, { roster: 1 }, { limitFiles: 0 }, { limitFiles: '2' }]) {
    assert.throws(() => resumedOptions({ resume: 2 }, saved), /Invalid saved run/);
  }
});

test('CLI rejects missing vault before opening or creating any archive', t => {
  const { config } = fixture(t);
  const result = spawnSync(process.execPath, ['src/cli.ts', 'merge-vault', '--course', 'CS1000_27'], {
    encoding: 'utf8', env: { ...process.env, MYAB_CONFIG: config.configPath, MYAB_STATE_DIR: config.stateDir, MYAB_VAULT: '' }
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Obsidian integration is optional/);
  assert.equal(fs.existsSync(config.databasePath), false);
});

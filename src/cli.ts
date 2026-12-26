#!/usr/bin/env node
import fs from 'node:fs';
import { configureHistory, historyStatus, readHistory, pruneHistory } from './content-history.ts';
import { assertSupportedRuntime } from './runtime-policy.ts';
import path from 'node:path';
import { getConfig, getConfigPaths, ConfigurationError, requireVault } from './config.ts';
import { BlackboardSession, AuthenticationRequiredError } from './browser.ts';
import { checkDestination, claimDestination, destinationKey, inspectOwner, requireOwner } from './ownership.ts';
import { currentUser, getAccountOverview, courseFromMembership, courseCode, selectCourseIds, selectCourses } from './api.ts';
import { ArchiveDatabase } from './database.ts';
import { checkedRow, parseContent, parseObject, schemaVersion } from './archive-state.ts';
import type { Config, CourseRow } from './types.ts';
import { syncArchive } from './sync.ts';
import { exportArchive, planExport } from './export.ts';
import { liveDestination, type DirectoryCourse } from './course-paths.ts';
import { mergeVault, repairLocalIndex } from './merge.ts';
import { extractFiles } from './extract.ts';
import { parseArgs, courseQueries, resumedOptions, type CliOptions, type Command } from './cli-options.ts';
import { acquireLock, hash, safeMessage, throwIfAborted } from './io.ts';
import { brief, verifyFiles, relocationPlan, applyRelocation, localDoctor } from './health.ts';
import { PanoptoClient } from './panopto-browser.ts';
import { syncPanopto } from './panopto-sync.ts';
import { getRecordings, searchRecordings, transcriptText, recordingId } from './panopto-data.ts';
import { downloadRecording } from './panopto-download.ts';

import { getAssessmentReviews, renderAssessmentReviews } from './assessment-reviews.ts';
import { readRosters, renderRosters } from './roster.ts';
import { OFFLINE_READ_COMMANDS, readCourseItems, renderCourseItems } from './offline-reading.ts';
import { setup, type SetupCourse } from './setup.ts';
import { help } from './help.ts';
import { completion } from './completion.ts';
import { demo } from './demo.ts';
import { clean, diagnostic, plainText, progress, renderBrief, renderChanges, renderRecordings, styledText } from './terminal.ts';

let config: Config, options: CliOptions, command: Command | undefined;
let release: ReturnType<typeof acquireLock> | undefined;
let releaseDatabase: ReturnType<typeof acquireLock> | undefined;
let activeSession: BlackboardSession | null = null;
const controller = new AbortController();
const onSignal = (signal: 'SIGINT' | 'SIGTERM') => { controller.abort(new Error(`Cancelled by ${signal}.`)); process.exitCode = signal === 'SIGINT' ? 130 : 143; if (activeSession) activeSession.close().catch(() => {}); };
process.once('SIGINT', () => onSignal('SIGINT')); process.once('SIGTERM', () => onSignal('SIGTERM'));
try {
  assertSupportedRuntime();
  ({ command, options } = parseArgs(process.argv.slice(2)));
  if (command === 'help') console.log(help(options.topic));
  else if (command === 'completion') console.log(completion(required(options.shell, 'shell')));
  else if (command === 'demo') await demo({ signal: controller.signal, onInterrupt: () => onSignal('SIGINT') });
  else if (command === 'version') {
    const manifest = parseObject(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof manifest.version !== 'string') throw new Error('Missing package version.');
    console.log(manifest.version);
  }
  else {
    config = getConfig();
    if (command === 'repair' && !fs.existsSync(config.databasePath)) throw new Error('No archive to repair. Run myab check --course CODE first.');
    if (options.folder !== undefined) options.folder = recordingId(options.folder);
    if (command === 'setup' && !options.course && !process.stdin.isTTY) throw new Error('Interactive setup needs a terminal. Use myab setup --course <exact-ID/code> (repeatable) for non-interactive setup.');
    const mutates = ['setup', 'login', 'panopto-login', 'panopto-sync', 'panopto-download', 'sync', 'check', 'download', 'refresh', 'repair', 'extract'].includes(command) || ['export', 'merge-vault'].includes(command) && !options.dryRun || command === 'relocate-files' && options.apply;
    if (mutates || command === 'content-history' && (options.enable || options.disable || options.apply)) release = acquireLock(config.stateDir);
    if (release && !options.dryRun && !['setup', 'login', 'panopto-login'].includes(command)) {
      const file = config.databasePath;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Use a private database file without links.');
      releaseDatabase = acquireLock(path.dirname(file), '.' + path.basename(file) + '.myab.lock');
    }
    if (command === 'merge-vault') requireVault(config);
    if (command === 'paths') output(config);
    else if (command === 'setup') {
      const { courses, owner } = await withSession(async session => {
        let selectedId: string | undefined;
        const courses = await liveCourses(session, id => { selectedId = id; });
        const { id } = await currentUser(session);
        if (id !== selectedId) throw new AuthenticationRequiredError('Blackboard account changed during setup.');
        checkProfileOwner(id);
        if (fs.existsSync(config.databasePath)) preflightSync(id);
        return { courses, owner: hash(id) };
      });
      await setup(config, courses, options, { owner, signal: controller.signal });
    }
    else if (command === 'login') await login();
    else if (command === 'panopto-login') await panoptoLogin();
    else if (['panopto-sync', 'panopto-download'].includes(command)) await runPanopto();
    else if (command === 'courses') await withSession(async session => {
      const courses = selected(await liveCourses(session)).slice(0, options.limitCourses);
      if (options.json) output(courses); else for (const c of courses) console.log([courseCode(c), c.name, c.id].map(clean).join('\t'));
    });
    else if (['sync', 'check', 'download', 'refresh'].includes(command)) await runSync();
    else if (command === 'doctor') {
      const result: ReturnType<typeof localDoctor> & {
        authentication?: 'verified' | 'required' | 'unavailable';
        error?: string;
        databaseIntegrity?: string;
        schemaVersion?: number;
        lastRun?: ReturnType<ArchiveDatabase['status']>['lastRun'];
      } = localDoctor(config);
      if (options.live) { try { await withSession(async () => { result.authentication = 'verified'; }); } catch (e) { result.authentication = e instanceof AuthenticationRequiredError ? 'required' : 'unavailable'; result.error = safeMessage(e); process.exitCode = e instanceof AuthenticationRequiredError ? 2 : 1; } }
      if (fs.existsSync(config.databasePath)) {
        const db = new ArchiveDatabase(config.databasePath, { readOnly: true });
        try { result.databaseIntegrity = integrity(db); result.schemaVersion = schemaVersion(db.db); result.lastRun = db.status().lastRun; } finally { db.close(); }
      }
      output(result);
    } else await localCommand();
  }
} catch (error) {
  if (error instanceof ConfigurationError && (command === 'paths' || command === 'doctor')) output({ ...getConfigPaths(), configError: safeMessage(error), suggestions: ['Fix the configuration file, then retry. Help and version work without valid configuration.'] });
  else diagnostic(error instanceof Error ? error.message : error);
  if (!controller.signal.aborted) process.exitCode = error instanceof AuthenticationRequiredError ? 2 : 1;
} finally { try { releaseDatabase?.(); } finally { release?.(); } }

function required<T extends string>(value: T | undefined, name: string): T {
  if (!value) throw new Error(`${command} requires ${name}.`);
  return value;
}

function integrity(database: ArchiveDatabase) {
  return checkedRow(database.db.prepare('PRAGMA quick_check').get(), { quick_check: 'text' }).quick_check;
}

async function liveCourses(session: BlackboardSession, verify?: (id: string) => void): Promise<SetupCourse[]> {
  const { user, memberships, terms } = await getAccountOverview(session);
  checkProfileOwner(user.id);
  verify?.(user.id);
  const names = new Map(terms.map(t => [t.id, t.name || t.id]));
  return memberships.map(courseFromMembership).filter(c => c !== null)
    .map(c => ({ ...c, term_name: c.termId ? names.get(c.termId) : undefined }));
}

function archivedCourses(database: ArchiveDatabase, ordered = true): CourseRow[] {
  const sql = ordered ? 'SELECT * FROM courses ORDER BY course_code' : 'SELECT * FROM courses';
  return database.db.prepare(sql).all().map(row => {
    const course = checkedRow(row, {
      id: 'text', course_code: 'text?', name: 'text?', term_id: 'text?', term_name: 'text?',
      available: 'number?', synced_at: 'text', json: 'text'
    });
    const { available } = course;
    if (available !== null && available !== 0 && available !== 1) throw new Error('Invalid archived course availability.');
    return { ...course, available };
  });
}

function selected<T extends SetupCourse | CourseRow>(courses: T[]): T[] {
  let result = selectCourses(courses, courseQueries(config, options));
  const term = options.term?.toLowerCase();
  if (term) result = result.filter(c => (c.term_name || ('termId' in c && c.termId) || '').toLowerCase().includes(term));
  if (!result.length && (options.course || options.profile || options.term)) throw new Error('No courses match this selection.');
  return result;
}
function openDatabase(readOnly = false, preflight = false) {
  if (readOnly && !fs.existsSync(config.databasePath)) throw new Error('No local archive yet. Run: myab check --course <code>');
  const database = new ArchiveDatabase(config.databasePath, { readOnly, preflight });
  if (options.profile === 'current' && config.currentProfileOwner && readOnly) {
    try { checkProfileOwner(database.db.prepare("SELECT value FROM meta WHERE key='user_id'").get()?.value); }
    catch (error) { database.close(); throw error; }
  }
  if (readOnly && schemaVersion(database.db) < 2 && command !== 'status') { database.close(); throw new Error('Archive needs migration. Run: myab repair'); }
  return database;
}
function checkProfileOwner(id: unknown) {
  if ((command === 'setup' || options.profile === 'current') && config.currentProfileOwner &&
      (typeof id !== 'string' || hash(id) !== config.currentProfileOwner)) {
    throw new Error('The saved current profile belongs to another Blackboard account. Check myab paths and use separate settings for this account.');
  }
}
function preflightSync(id: string, destinations?: readonly DirectoryCourse[]) {
  checkProfileOwner(id);
  const file = config.databasePath;
  if (!fs.existsSync(file)) {
    if (options.confirmArchiveOwner || options.resume || ['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(file + suffix))) throw new Error('Missing archive database. Preserve existing files and check myab paths.');
    checkDestination(config.downloadDir);
    if (destinations) planExport(null, config, undefined, destinations);
    return;
  }
  const archive = new ArchiveDatabase(file, { readOnly: true, preflight: true });
  try {
    const nonce = inspectOwner(archive.db, id, options.confirmArchiveOwner);
    checkDestination(config.downloadDir, nonce);
    if (destinations) planExport(archive, config, undefined, destinations);
    return nonce;
  }
  finally { archive.close(); }
}

async function localCommand() {
  const writable = command === 'content-history' && (options.enable || options.disable || options.apply) || command === 'repair' || command === 'extract' || command === 'relocate-files' && options.apply;
  if (writable && options.profile === 'current' && config.currentProfileOwner) openDatabase(true, true).close();
  const database = openDatabase(!writable, command === 'merge-vault' || command === 'export');
  try {
    if (command === 'repair') {
      const hasOwner = database.db.prepare("SELECT 1 FROM meta WHERE key='user_id'").get();
      const indexedFiles = hasOwner && config.vaultRoot && fs.existsSync(path.join(config.vaultRoot, 'Uni')) ? repairLocalIndex(database, config) : 0;
      output({ indexedFiles, backup: database.backupPath || null, integrity: integrity(database) }); return;
    }
    const courses = selected(archivedCourses(database));
    const courseIds = courses.map(c => c.id);
    if (command === 'export' || command === 'merge-vault') checkDestination(config.downloadDir, requireOwner(database.db));
    if (command === 'export' && options.dryRun) planExport(database, config, courseIds);
    if (command === 'content-history') {
      if (schemaVersion(database.db) < 6) throw new Error('Archive needs migration. Run: myab repair');
      if (options.enable || options.disable) output(configureHistory(database, courseIds, !!options.enable));
      else if (options.keep) output(pruneHistory(database, courseIds, options.keep, !!options.apply));
      else if (options.id) {
        if (courseIds.length !== 1) throw new Error('Select exactly one course for content history.');
        output(readHistory(database, courseIds[0], options.id, options.version));
      } else output(historyStatus(database, courseIds));
    } else if (command && OFFLINE_READ_COMMANDS.some(name => name === command)) {
      const result = readCourseItems(database, courses, command, { ...options, freshnessMinutes: config.freshnessMinutes ?? 60 });
      if (options.format === 'text') process.stdout.write(styledText(renderCourseItems(result)));
      else output(result);
    } else if (command === 'roster') {
      const rosters = readRosters(database, courses);
      if (options.format === 'text') process.stdout.write(styledText(renderRosters(rosters)));
      else output(rosters);
    } else if (command === 'test-reviews') {
      let reviews = getAssessmentReviews(database, courseIds);
      if (options.id) {
        if (courseIds.length !== 1) throw new Error('Select exactly one course for an attempt ID.');
        reviews = reviews.filter(review => review.id === options.id);
        if (!reviews.length) throw new Error('Test review not archived. Run check for this course first.');
      }
      if (options.format === 'text') process.stdout.write(styledText(renderAssessmentReviews(reviews)));
      else output(reviews);
    } else if (command === 'recordings' || command === 'recording' || command === 'transcript') {
      const records = getRecordings(database, courseIds);
      if (command === 'recordings') {
        const result = searchRecordings(records, options.search);
        if (options.format === 'text') console.log(renderRecordings(result, courses, options.search));
        else output(result);
        return;
      }
      const matches = records.filter(r => r.id === recordingId(options.id));
      if (matches.length !== 1) throw new Error('Select one course containing this archived recording. Run panopto-sync first if needed.');
      const record = matches[0];
      if (command === 'recording') { output(record); return; }
      const language = options.language || Object.keys(record.transcripts || {})[0];
      const track = record.transcripts?.[language];
      if (!track) throw new Error('Requested transcript is not available; inspect recording for available languages.');
      const format = options.format || (options.json ? 'json' : 'text');
      const text = transcriptText(track.captions, format);
      if (format === 'text') process.stdout.write(styledText(text));
      else if (process.stdout.isTTY && format !== 'json') process.stdout.write(plainText(text));
      else process.stdout.write(text);
    } else if (command === 'status' || command === 'brief') {
      const legacy = command === 'status' && schemaVersion(database.db) < 2;
      if (legacy) {
        if (options.format !== 'text') return output(database.status());
        const files = database.db.prepare('SELECT COUNT(*) AS n FROM files WHERE course_id=?');
        const total = courseIds.reduce((n, id) => n + checkedRow(files.get(id), { n: 'number' }).n, 0);
        console.log(renderBrief({ counts: { courses: courseIds.length, files: total } }));
        return;
      }
      const result = brief(database, config, courseIds);
      if (options.format === 'text') console.log(renderBrief(result));
      else output(result);
    } else if (command === 'changes') {
      const changes = database.changes({ courseIds, since: options.since || 0, limit: options.limit || 100 });
      const result = { changes, nextCursor: changes.at(-1)?.id || options.since || 0 };
      if (options.format === 'text') console.log(renderChanges(result, courses));
      else output(result);
    } else if (command === 'show') {
      if (courseIds.length !== 1) throw new Error('show requires exactly one selected course.');
      const row = database.db.prepare('SELECT * FROM content WHERE course_id=? AND id=?').get(courseIds[0], required(options.id, '--id'));
      if (!row) throw new Error('Content item not found in the local archive.');
      const content = checkedRow(row, { id: 'text', course_id: 'text', synced_at: 'text', json: 'text' });
      output({ ...parseContent(content.json), _archive: database.provenance('content', content) });
    } else if (command === 'extract') { const result = extractFiles(database, config, { courseIds }); output(result); if (result.errors.length) process.exitCode = 3; }
    else if (command === 'verify-files') { const result = verifyFiles(database, { courseIds }); output(result); if (result.missing || result.mismatched) process.exitCode = 3; }
    else if (command === 'export') output(options.dryRun ? { dryRun: true, courses: courses.map(c => ({ id: c.id, code: c.course_code })) } : exportArchive(database, config, { courseIds }));
    else if (command === 'merge-vault') {
      output(mergeVault(database, config, { courseIds, dryRun: !!options.dryRun, refreshExports: true }));
    } else if (command === 'relocate-files') {
      const result = relocationPlan(database, { from: required(options.from, '--from'), to: required(options.to, '--to'), courseIds });
      output(options.apply ? { ...result, updated: applyRelocation(database, result) } : result);
      if (result.skipped.length) process.exitCode = 3;
    }
  } finally { database.close(); }
}
function reportSyncErrors(database: ArchiveDatabase, runId: number) {
  for (const row of database.errors(runId)) diagnostic(`${row.course_id} · ${row.section} · ${row.error}`);
}
async function runSync() {
  let database: ArchiveDatabase | undefined;
  try {
    let resumeIds: string[] | undefined;
    let downloadFiles = command === 'download' || command === 'refresh' || !!options.downloadFiles;
    if (options.resume) {
      database = openDatabase(true, true);
      const { saved, ids, status } = database.resumeSelection(options.resume);
      resumeIds = ids;
      const resumed = resumedOptions(options, saved);
      options = resumed;
      downloadFiles = resumed.downloadFiles;
      database.close();
      database = undefined;
      if (!resumeIds.length) {
        if (!options.dryRun && status === 'running') {
          await withSession(async session => {
            preflightSync((await currentUser(session)).id);
            database = openDatabase();
            database.recoverInterruptedRuns(options.resume);
          });
        }
        if (!options.dryRun) console.error('No collection work remains. Exports were not retried. To regenerate them, run myab export with the original course selection.');
        output({ status: 'nothing-to-resume' });
        return;
      }
    }
    await withSession(async session => {
      let selectedAccount: string | undefined;
      if (options.dryRun || options.term) {
        const available = await liveCourses(session, id => { selectedAccount = id; preflightSync(id); });
        const courses = (resumeIds ? selectCourseIds(available, resumeIds) : selected(available)).slice(0, options.limitCourses);
        if (options.dryRun && selectedAccount) preflightSync(selectedAccount, courses.map(c => liveDestination(c, c.term_name)));
        if (options.dryRun) { output({ dryRun: true, downloadFiles, includeVideos: !!options.includeVideos, roster: !!options.roster, courses }); return; }
        resumeIds = courses.map(c => c.id);
      }
      const open = (id: string, proposed: string, destinations: DirectoryCourse[]) => {
        if (selectedAccount && selectedAccount !== id) throw new Error('Blackboard account changed during selection. Sign in again.');
        const nonce = preflightSync(id, destinations);
        claimDestination(config.downloadDir, nonce ?? destinationKey(proposed, config.databasePath));
        database = openDatabase();
        return database;
      };
      const result: Awaited<ReturnType<typeof syncArchive>> & {
        panopto?: Awaited<ReturnType<typeof syncPanopto>>;
        extraction?: ReturnType<typeof extractFiles>;
      } = await syncArchive({ session, database: open, confirmLegacy: options.confirmArchiveOwner, config, courseQuery: courseQueries(config, options), selectedIds: resumeIds, resumeFrom: options.resume, limitCourses: options.limitCourses, limitFiles: options.limitFiles, downloadFiles, includeVideos: !!options.includeVideos, deep: !!options.deep, roster: !!options.roster, signal: controller.signal, onProgress: progress });
      if (!database) throw new Error('Archive is not open for sync.');
      reportSyncErrors(database, result.runId);
      if (options.panopto) {
        const courses = archivedCourses(database, false).filter(c => result.courseIds.includes(c.id));
        result.panopto = await syncPanopto({ session, database, config, courses, recoverInterrupted: false, limitRecordings: options.limitRecordings, signal: controller.signal, onProgress: progress });
        reportSyncErrors(database, result.panopto.runId);
        if (result.panopto.status !== 'completed') process.exitCode = 3;
      }
      progress('Writing course exports…');
      try { exportArchive(database, config, { courseIds: result.courseIds }); }
      catch (error) {
        console.error('Collection finished but export failed. Resolve the error and run myab export with the original course selection.');
        throw error;
      }
      if (options.extract) { result.extraction = extractFiles(database, config, { courseIds: result.courseIds }); if (result.extraction.errors.length) process.exitCode = 3; }
      output(result);
      if (result.errors || result.deferredFiles) process.exitCode = 3;
    });
  } finally { if (database) database.close(); }
}
async function withSession<T>(callback: (session: BlackboardSession) => Promise<T>): Promise<T> {
  const session = new BlackboardSession(config, { headless: !options.headed, signal: controller.signal }); activeSession = session;
  try { await session.open(); return await callback(session); }
  finally { await session.close(); activeSession = null; }
}
function output(value: unknown) { console.log(JSON.stringify(value, null, 2)); }
async function login() {
  console.log('Opening the dedicated MyAberdeen Chrome profile.');
  console.log('This stores sign-in cookies locally, extending session-only cookies to seven days on disk; provider expiry still applies.');
  console.log('OS keychain integration is reduced. Use a trusted account and never share or sync the profile. See README: Authentication and local data.');
  console.log('Complete the Aberdeen sign-in in that window; it will close after verification.');
  console.log('If Microsoft asks "Stay signed in?", choose Yes to allow future automatic sign-in.');
  const session = new BlackboardSession(config, { headless: false, signal: controller.signal }); activeSession = session;
  let authenticatedCookies = null;
  try {
    await session.openInteractive();
    const signIn = session.page.getByRole('link', { name: 'Sign In', exact: true })
      .or(session.page.getByRole('button', { name: 'Sign In', exact: true }));
    if (await signIn.count()) {
      await signIn.first().click();
      await session.page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => {});
      await session.page.bringToFront();
    }
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      throwIfAborted(controller.signal);
      await session.waitForXsrf(1_000);
      if (session.xsrfToken) {
        try {
          const user = await session.verifyAuthentication();
          console.log(`Login verified for ${clean(user.userName || user.name?.given || user.id)}.`);
          authenticatedCookies = await session.context.cookies();
          break;
        } catch (error) {
          if (!(error instanceof AuthenticationRequiredError)) throw error;
        }
      }
      await session.page.waitForTimeout(1_000);
    }
    if (!authenticatedCookies) throw new Error('Login was not completed within 15 minutes. Run myab login to try again.');
  } finally {
    await session.close();
  }

  const persistenceSession = new BlackboardSession(config, { headless: true, signal: controller.signal }); activeSession = persistenceSession;
  try {
    await persistenceSession.open({ requireAuthentication: false });
    const retainedUntil = Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60);
    const retainedCookies = authenticatedCookies.map(cookie => cookie.expires < 0
      ? { ...cookie, expires: retainedUntil }
      : cookie);
    await persistenceSession.context.addCookies(retainedCookies);
    persistenceSession.xsrfToken = null;
    await persistenceSession.page.goto(`${config.baseUrl}/ultra/course`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await persistenceSession.waitForXsrf(15_000);
    await persistenceSession.verifyAuthentication();
    console.log('Persistent headless session verified.');
    console.log('Future commands can run without a visible browser.');
  } finally {
    await persistenceSession.close();
  }
}

async function withPanoptoSession<T>(callback: (session: BlackboardSession) => Promise<T>, { interactive = false } = {}): Promise<T> {
  const session = new BlackboardSession(config, { headless: !interactive && !options.headed, signal: controller.signal }); activeSession = session;
  try {
    if (interactive) await session.openInteractive();
    else await session.open({ requireAuthentication: false });
    return await callback(session);
  } finally { await session.close(); activeSession = null; }
}
async function panoptoLogin() {
  console.error('Opening Panopto in the dedicated Chrome profile. Complete any university sign-in/MFA in that window.');
  await withPanoptoSession(async session => {
    const client = new PanoptoClient(session, { interactive: true, signal: controller.signal });
    try { await client.open(); console.log('Panopto browser sign-in verified.'); } finally { await client.close(); }
  }, { interactive: true });
}
async function runPanopto() {
  let database = openDatabase(true, true);
  try {
    const courses = selected(archivedCourses(database));
    if (!courses.length) throw new Error('No archived courses. Run myab check with a course selection first.');
    if (options.folder && courses.length !== 1) throw new Error('--folder requires exactly one selected course.');
    if (command === 'panopto-sync') {
      checkDestination(config.downloadDir, requireOwner(database.db));
      planExport(database, config, courses.map(c => c.id));
    }
    if (command === 'panopto-sync' && options.dryRun) { output({ dryRun: true, courses: courses.map(c => ({ id: c.id, code: c.course_code })), folder: options.folder || null, limitRecordings: options.limitRecordings || null }); return; }
    if (command === 'panopto-download') {
      if (courses.length !== 1) throw new Error('panopto-download requires exactly one selected course.');
      const id = recordingId(options.id);
      if (!getRecordings(database, [courses[0].id]).some(r => r.id === id && r.presence !== 'historical')) throw new Error('Recording is not currently archived for this course. Run panopto-sync first.');
    }
    await withSession(async session => {
      const verify = async () => {
        const account = await currentUser(session);
        const nonce = requireOwner(database.db, account.id);
        checkDestination(config.downloadDir, nonce);
        return nonce;
      };
      await verify();
      const client = new PanoptoClient(session, { signal: controller.signal });
      try {
        await client.open();
        const nonce = await verify();
        if (!options.dryRun) {
          claimDestination(config.downloadDir, nonce);
          const writable = openDatabase();
          database.close();
          database = writable;
        }
        if (command === 'panopto-sync') {
          const result = await syncPanopto({ client, session, database, config, courses, limitRecordings: options.limitRecordings, folder: options.folder, signal: controller.signal, onProgress: progress });
          reportSyncErrors(database, result.runId);
          exportArchive(database, config, { courseIds: courses.map(c => c.id) }); output(result);
          if (result.status !== 'completed') process.exitCode = 3;
        } else {
          output(await downloadRecording({ client, session, database, config, courseId: courses[0].id, id: required(options.id, '--id'), signal: controller.signal, dryRun: !!options.dryRun, maxBytes: options.maxBytes, onProgress: progress }));
        }
      } finally { await client.close(); }
    });
  } finally { database.close(); }
}

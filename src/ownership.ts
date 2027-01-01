import { accountId } from './api.ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { checkedRow, parseObject, schemaVersion } from './archive-state.ts';
import { atomicWrite, hash, isRecord } from './io.ts';

const separate = 'Preserve the archive. Use separate private state, database, Chrome profile and downloadDir for each account. Check myab paths.';
const unknown = 'Cannot verify the archive owner. ' + separate;
const destination = 'Unsafe or unrecognised downloadDir. Choose a new empty private folder. Changing MYAB_STATE_DIR alone is insufficient.';
const marker = '.myab-archive';

export function checkStudentRecord(value: unknown, courseId: string, userId: string) {
  if (!isRecord(value)) return;
  if (value.courseId != null && value.courseId !== courseId) throw new Error('Invalid grade course.');
  if (value.userId != null && value.userId !== userId) throw new Error(unknown);
}

export function checkGradeIdentity(item: Record<string, unknown>, courseId: string, userId: string) {
  for (const source of [item, item.gradebookColumn, item.column, item.grade, item.displayGrade]) {
    checkStudentRecord(source, courseId, userId);
  }
}

export function checkReviewIdentity(review: Record<string, unknown>, courseId: string, userId: string) {
  if (!isRecord(review.attempt) || !Array.isArray(review.answers)) throw new Error(unknown);
  checkStudentRecord(review, courseId, userId);
  checkGradeIdentity(review.attempt, courseId, userId);
  for (const answer of review.answers) {
    if (!isRecord(answer)) throw new Error(unknown);
    checkStudentRecord(answer, courseId, userId);
    const responses = Array.isArray(answer.givenAnswer) ? answer.givenAnswer : [answer.givenAnswer];
    for (const response of responses) checkStudentRecord(response, courseId, userId);
  }
}

function checkRecords(db: DatabaseSync, id: string, tables: Set<string>) {
  for (const table of ['grades', 'assessment_reviews']) {
    if (!tables.has(table)) continue;
    const check = table === 'grades' ? checkGradeIdentity : checkReviewIdentity;
    for (const row of db.prepare(`SELECT course_id,json FROM ${table}`).iterate()) {
      const { course_id, json } = checkedRow(row, { course_id: 'text', json: 'text' });
      check(parseObject(json), course_id, id);
    }
  }
}

export function archiveUser(db: DatabaseSync) {
  const id = metadata(db, 'user_id');
  if (!id) throw new Error(unknown);
  return id;
}

function metadata(db: DatabaseSync, key: string) {
  const rows = db.prepare('SELECT value, hex(value) AS bytes FROM meta WHERE key=?').all(key);
  if (!rows.length) return;
  const { value, bytes } = checkedRow(rows[0], { value: 'text', bytes: 'text' });
  if (rows.length !== 1 || !value || Buffer.from(value).toString('hex').toUpperCase() !== bytes) throw new Error(unknown);
  return value;
}

export function inspectOwner(db: DatabaseSync, current?: string, confirmLegacy = false) {
  if (schemaVersion(db) > 6) throw new Error('Archive needs a newer CLI. ' + separate);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
    .all().map(row => checkedRow(row, { name: 'text' }).name));
  if (!tables.has('meta')) throw new Error(unknown);
  const stored = metadata(db, 'user_id');
  const binding = metadata(db, 'archive_owner');
  if (stored === undefined) {
    if (current === undefined || confirmLegacy || [...tables].some(table => db.prepare(`SELECT 1 FROM "${table.replaceAll('"', '""')}" LIMIT 1`).get())) throw new Error(unknown);
    return;
  }
  const id = accountId(stored);
  if (current !== undefined && current !== id) throw new Error('This archive belongs to a different Blackboard account. Return to the original account. ' + separate);
  try { checkRecords(db, id, tables); } catch { throw new Error(unknown); }
  if (binding === undefined) {
    if (current !== undefined && confirmLegacy) return;
    throw new Error('Legacy archive. Only after a backup and independent verification of a single owner, use check --course CODE --confirm-archive-owner with an empty downloadDir. ' + separate);
  }
  return destinationKey(verifyBinding(binding, id), db.location());
}

export function destinationKey(nonce: string, file: string | null) {
  if (!file) throw new Error(unknown);
  const location = fs.existsSync(file) ? fs.realpathSync.native(file) : path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  return hash(JSON.stringify([nonce, location]));
}

function verifyBinding(binding: string, id: string) {
  const nonce = binding.slice(0, 36);
  if (!/^[a-f0-9-]{36}$/.test(nonce) || binding !== nonce + ':' + hash(nonce + id)) throw new Error(unknown);
  return nonce;
}

function checkAncestors(root: string) {
  let cursor = path.resolve(root);
  while (!fs.lstatSync(cursor, { throwIfNoEntry: false })) {
    if (cursor === path.dirname(cursor)) throw new Error(destination);
    cursor = path.dirname(cursor);
  }
  const actual = fs.realpathSync(cursor);
  for (let parent = cursor === path.resolve(root) ? path.dirname(actual) : actual; ; parent = path.dirname(parent)) {
    if (fs.lstatSync(path.join(parent, marker), { throwIfNoEntry: false })) throw new Error(destination);
    if (parent === path.dirname(parent)) break;
  }
}

export function checkDestination(root: string, nonce?: string) {
  checkAncestors(root);
  const directory = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!directory) return false;
  if (!directory.isDirectory()) throw new Error(destination);
  const file = path.join(root, marker);
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!existing && !fs.readdirSync(root).length) return false;
  if (!nonce || !existing?.isFile() || existing.nlink !== 1 || existing.size !== nonce.length || fs.readFileSync(file, 'utf8') !== nonce) throw new Error(destination);
  return true;
}

export function claimDestination(root: string, nonce: string) {
  if (checkDestination(root, nonce)) return;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (checkDestination(root, nonce)) return;
  fs.writeFileSync(path.join(root, marker), nonce, { flag: 'wx', mode: 0o600 });
  checkAncestors(root);
}

export function bindArchive(db: DatabaseSync, current: string, root: string, confirmLegacy = false, proposed = randomUUID()) {
  const id = accountId(current);
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = inspectOwner(db, id, confirmLegacy);
    claimDestination(root, existing ?? destinationKey(proposed, db.location()));
    if (!existing) {
      const insert = db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
      if (!metadata(db, 'user_id')) insert.run('user_id', id);
      insert.run('archive_owner', proposed + ':' + hash(proposed + id));
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function requireOwner(db: DatabaseSync, current?: string) {
  const nonce = inspectOwner(db, current);
  if (!nonce) throw new Error(unknown);
  return nonce;
}

export function ownDestination(db: DatabaseSync, root: string, current?: string) {
  claimDestination(root, requireOwner(db, current));
}

export function requireBinding(db: DatabaseSync, expected?: string) {
  const binding = metadata(db, 'archive_owner');
  const id = metadata(db, 'user_id');
  if (!binding || !id || (expected !== undefined && expected !== id)) throw new Error(unknown);
  return destinationKey(verifyBinding(binding, id), db.location());
}

export function requireDestination(db: DatabaseSync, root: string) {
  if (!checkDestination(root, requireBinding(db))) throw new Error(destination);
}

export function checkOutput(root: string, target: string) {
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(destination);
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) throw new Error(destination);
  let cursor = root;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (stat.isDirectory() && fs.lstatSync(path.join(cursor, marker), { throwIfNoEntry: false }))) throw new Error(destination);
  }
  return target;
}

export function pathKey(target: string) {
  return path.resolve(target).normalize('NFC').toUpperCase();
}

export function resolvedKey(target: string, depth = 0): string {
  if (depth > 40) throw new Error('Cannot verify a linked vault destination.');
  let current = path.resolve(target);
  const missing = [];
  let state = fs.lstatSync(current, { throwIfNoEntry: false });
  while (!state) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error('Cannot verify the archive location.');
    missing.unshift(path.basename(current));
    current = parent;
    state = fs.lstatSync(current, { throwIfNoEntry: false });
  }
  if (state.isSymbolicLink() && !fs.existsSync(current)) {
    const parent = fs.realpathSync.native(path.dirname(current));
    const link = fs.readlinkSync(current);
    const parts = link.split(path.sep);
    if (parts.some((part, index) => part === '..' && parts.slice(0, index).some(p => p && p !== '.' && p !== '..'))) {
      throw new Error('Conflicting path through an unresolved link. Use separate directories.');
    }
    return resolvedKey(path.resolve(parent, link, ...missing), depth + 1);
  }
  return pathKey(path.join(fs.realpathSync.native(current), ...missing));
}

export function protectedPaths(db: DatabaseSync, databasePath?: string) {
  const file = db.location();
  if (!file) throw new Error('Cannot verify the archive location.');
  const paths = new Set<string>();
  const protect = (target: string) => {
    paths.add(pathKey(target));
    paths.add(resolvedKey(target));
  };
  for (const base of new Set([file, databasePath ?? file, fs.realpathSync.native(file)])) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) protect(base + suffix);
  }
  const recordings = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='recording_assets'").get() ? ' UNION SELECT local_path FROM recording_assets' : '';
  const sources = db.prepare('SELECT local_path FROM files WHERE local_path IS NOT NULL ' +
    'UNION SELECT local_path FROM file_versions UNION SELECT local_path FROM text_extractions WHERE local_path IS NOT NULL' + recordings);
  for (const row of sources.iterate()) protect(checkedRow(row, { local_path: 'text' }).local_path);
  return paths;
}

export function checkVaultPath(directory: string, downloadDir: string) {
  checkAncestors(directory);
  const notes = resolvedKey(directory), raw = resolvedKey(downloadDir);
  if (notes === raw || notes.startsWith(raw + path.sep) || raw.startsWith(notes + path.sep) ||
      fs.lstatSync(path.join(directory, marker), { throwIfNoEntry: false })) {
    throw new Error('Conflicting folders. Keep the vault and downloadDir in separate directories.');
  }
}

const unsafe = 'Unverified, edited or conflicting export. Preserve it and choose a new empty downloadDir.';

function exportReader(root: string, protectedFiles?: Set<string>) {
  return (target: string) => {
    checkOutput(root, target);
    if (protectedFiles?.has(pathKey(target)) || protectedFiles?.has(resolvedKey(target))) throw new Error(unsafe);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(unsafe);
    return fs.readFileSync(target);
  };
}

function verifiedExport(root: string, archive: string, target: string, courseId: string | null, read: ReturnType<typeof exportReader>) {
  const relative = path.relative(root, target).split(path.sep).join('/');
  const key = hash(JSON.stringify([archive, courseId, relative]));
  const receipt = path.join(root, '.myab-exports', hash(relative));
  const previous = read(target);
  const proof = read(receipt)?.toString('utf8');
  const before = previous && hash(previous);
  if (proof !== undefined && (!proof.startsWith(key + ':') || !/^[a-f0-9]{64}(?:,[a-f0-9]{64})?$/.test(proof.slice(65)))) throw new Error(unsafe);
  if (before && !proof?.slice(65).split(',').includes(before)) throw new Error(unsafe);
  return { key, receipt, previous, proof, before };
}

export function checkCourseOutput(db: DatabaseSync | undefined, root: string, directory: string, id: string, claim = false) {
  checkOutput(root, directory);
  const relative = path.relative(root, directory).split(path.sep).join('/').normalize('NFC').toUpperCase();
  const markerPath = path.join(root, '.myab-exports', 'course-' + hash(relative));
  const read = exportReader(root);
  const marker = read(markerPath);
  const file = path.join(directory, '_course-data', 'course.json');
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!claim && !existing && !marker && !fs.existsSync(path.join(root, '.myab-exports'))) return;
  if (!db) throw new Error(unsafe);
  const archive = requireBinding(db);
  const expected = hash(JSON.stringify([archive, id, relative]));
  if (marker && marker.toString('utf8') !== expected) throw new Error(unsafe);
  const { previous, proof } = verifiedExport(root, archive, file, id, read);
  if (previous && parseObject(previous.toString('utf8')).id !== id) throw new Error(unsafe);
  if (existing && (!existing.isDirectory() || (!marker && !proof && fs.readdirSync(directory).length))) throw new Error(unsafe);
  if (claim && !marker) {
    requireDestination(db, root);
    atomicWrite(markerPath, expected, { exclusive: true, beforePublish: () => requireDestination(db, root) });
  }
}

export function exportWriter(db: DatabaseSync, root: string, databasePath?: string) {
  const archive = requireOwner(db);
  requireDestination(db, root);
  const verify = () => {
    if (requireBinding(db) !== archive || !checkDestination(root, archive)) throw new Error(destination);
  };
  const protectedFiles = protectedPaths(db, databasePath);
  const read = exportReader(root, protectedFiles);
  return (target: string, value: string, courseId: string | null) => {
    verify();
    const { key, receipt, previous, proof, before } = verifiedExport(root, archive, target, courseId, read);
    const after = hash(value);
    if (before === after) return;
    const pending = key + ':' + (before ? before + ',' : '') + after;
    atomicWrite(receipt, pending, { exclusive: proof === undefined, beforePublish: verify });
    const current = read(target);
    if (current ? !previous?.equals(current) : previous) throw new Error(unsafe);
    atomicWrite(target, value, { exclusive: !previous, beforePublish: verify });
    if (before) {
      if (read(receipt)?.toString('utf8') !== pending) throw new Error(unsafe);
      atomicWrite(receipt, key + ':' + after, { beforePublish: verify });
    }
  };
}

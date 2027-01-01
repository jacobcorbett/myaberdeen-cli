import { checkOutput, exportWriter, requireBinding, requireDestination, requireOwner } from './ownership.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchiveDatabase } from './database.ts';
import { checkedRow, readSnapshot, schemaVersion, stateProvenance } from './archive-state.ts';
import { isRecord } from './io.ts';
import path from 'node:path';
import { safeFilename } from './downloads.ts';

export interface Caption {
  start: number;
  duration: number;
  text: string;
}

export interface Transcript {
  language?: number;
  automatic?: boolean;
  captions: Caption[];
}

export interface Recording {
  id: string;
  title: string;
  url?: string;
  description?: string;
  folderId?: string | null;
  folderName?: string;
  duration?: number | null;
  startTime?: string | null;
  owner?: string;
  aiSummary?: string;
  aiKeyPoints?: string[];
  chapters?: { start: number; end?: number | null; title: string; aiGenerated?: boolean }[];
  contents?: { start: number; title: string; type: string | number; sequence: number | null }[];
  transcripts: Record<string, Transcript>;
  hasCaptions?: boolean;
  downloadable?: boolean;
  playback?: { position: number | null; percentCompleted?: number | null };
}

type Archive = { db: DatabaseSync };
type RecordingReader = Archive & Pick<ArchiveDatabase, 'provenance'>;

export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function normaliseDuration(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
}

export const PANOPTO_ORIGIN = 'https://abdn.cloud.panopto.eu';
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function recordingId(value: unknown) {
  if (typeof value !== 'string' || !GUID.test(value)) throw new Error('A valid Panopto recording/folder ID is required.');
  return value.toLowerCase();
}
export function viewerUrl(id: string, time?: number) {
  const url = new URL('/Panopto/Pages/Viewer.aspx', PANOPTO_ORIGIN);
  url.searchParams.set('id', recordingId(id));
  if (isFiniteNumber(time) && time >= 0) url.searchParams.set('start', String(time));
  return url.href;
}

// Only explicit Panopto viewer/embed/folder URLs count as discovery evidence.
export function panoptoLinks(value: unknown) {
  const recordings = new Set<string>(), folders = new Set<string>();
  const visit = (input: unknown): void => {
    if (isList(input)) return input.forEach(visit);
    if (isRecord(input)) return Object.values(input).forEach(visit);
    if (typeof input !== 'string') return;
    for (const match of input.replace(/&amp;/g, '&').matchAll(/https:\/\/[^\s<>"']+/g)) {
      let url; try { url = new URL(match[0]); } catch { continue; }
      if (url.origin !== PANOPTO_ORIGIN) continue;
      const id = url.searchParams.get('id');
      if (/\/Pages\/(Viewer|Embed)\.aspx$/i.test(url.pathname) && id && GUID.test(id)) recordings.add(id.toLowerCase());
      const fragment = new URLSearchParams(url.hash.slice(1));
      const folder = url.searchParams.get('folderID') || fragment.get('folderID');
      if (folder && GUID.test(folder)) folders.add(folder.toLowerCase());
    }
  };
  visit(value); return { recordings: [...recordings], folders: [...folders] };
}

export function normaliseCaptions(rows: unknown): Caption[] {
  if (!isList(rows)) throw new Error('Unexpected Panopto caption response; existing transcript retained.');
  return rows.map(row => {
    if (!isRecord(row) || typeof row.Caption !== 'string' || !isFiniteNumber(row.Time) || row.Time < 0
      || !isFiniteNumber(row.CaptionDuration) || row.CaptionDuration < 0) throw new Error('Invalid Panopto caption timing or text.');
    return { start: row.Time, duration: row.CaptionDuration, text: row.Caption };
  }).sort((a, b) => a.start - b.start);
}
export function formatDuration(seconds: number | string | null | undefined) {
  const value = seconds === null || seconds === undefined || seconds === '' ? NaN : Number(seconds);
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  const total = Math.round(value);
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}
export function clock(seconds: number, separator = '.') {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}${separator}${String(ms % 1000).padStart(3, '0')}`;
}
export function transcriptText(captions: readonly Caption[], format = 'text') {
  if (!['text', 'srt', 'vtt', 'json'].includes(format)) throw new Error('Transcript format must be text, srt, vtt or json.');
  if (format === 'json') return JSON.stringify(captions, null, 2) + '\n';
  if (format === 'text') return captions.map(c => `[${clock(c.start)}] ${c.text}`).join('\n') + '\n';
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + captions.map((c, i) => `${format === 'srt' ? `${i + 1}\n` : ''}${clock(c.start, format === 'srt' ? ',' : '.')} --> ${clock(c.start + c.duration, format === 'srt' ? ',' : '.')}\n${c.text.replace(/\r?\n\s*\r?\n/g, '\n')}`).join('\n\n') + '\n';
}

export function migratePanopto(archive: Archive) {
  if (schemaVersion(archive.db) >= 3) return;
  archive.db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS recordings (
      course_id TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,folder_id TEXT,
      checked_at TEXT NOT NULL,json TEXT NOT NULL,PRIMARY KEY(course_id,id));
    CREATE TABLE IF NOT EXISTS recording_folders (
      course_id TEXT NOT NULL,id TEXT NOT NULL,name TEXT,source TEXT NOT NULL,
      checked_at TEXT NOT NULL,PRIMARY KEY(course_id,id));
    CREATE TABLE IF NOT EXISTS recording_assets (
      course_id TEXT NOT NULL,recording_id TEXT NOT NULL,kind TEXT NOT NULL,
      sha256 TEXT NOT NULL,local_path TEXT NOT NULL,byte_size INTEGER NOT NULL,
      checked_at TEXT NOT NULL,PRIMARY KEY(course_id,recording_id,kind,sha256));
    PRAGMA user_version=3; COMMIT;`);
}
export function hasPanopto(database: Archive) {
  return database.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recordings'").get() !== undefined;
}
export function storeRecording(database: Archive & Pick<ArchiveDatabase, 'observe'>, courseId: string, recording: Recording, account: string) {
  const now = new Date().toISOString();
  database.db.exec('BEGIN IMMEDIATE');
  try {
    if (!account) throw new Error('Verify the Blackboard account before saving a recording.');
    requireBinding(database.db, account);
    requireOwner(database.db);
    // Playback position changes on viewing, not on lecture content changes.
    const { playback, ...content } = recording;
    database.observe('recordings', courseId, recording.id, content, { title: recording.title });
    database.db.prepare(`INSERT INTO recordings VALUES(?,?,?,?,?,?) ON CONFLICT(course_id,id)
      DO UPDATE SET title=excluded.title,folder_id=excluded.folder_id,checked_at=excluded.checked_at,json=excluded.json`)
      .run(courseId, recording.id, recording.title, recording.folderId || null, now, JSON.stringify(recording));
    database.db.exec('COMMIT');
  } catch (error) { database.db.exec('ROLLBACK'); throw error; }
}
function isTranscript(track: unknown): track is Transcript {
  return isRecord(track) && (track.language === undefined || isFiniteNumber(track.language))
    && (track.automatic === undefined || typeof track.automatic === 'boolean')
    && isList(track.captions) && track.captions.every(c => isRecord(c)
      && isFiniteNumber(c.start) && c.start >= 0 && isFiniteNumber(c.duration) && c.duration >= 0 && typeof c.text === 'string');
}

function isRecording(value: unknown): value is Recording {
  if (!isRecord(value) || typeof value.id !== 'string' || !GUID.test(value.id) || typeof value.title !== 'string') return false;
  const { transcripts, playback, chapters, contents, aiKeyPoints } = value;
  return isRecord(transcripts) && Object.values(transcripts).every(isTranscript)
    && [value.url, value.description, value.folderName, value.owner, value.aiSummary].every(x => x === undefined || typeof x === 'string')
    && [value.folderId, value.startTime].every(x => x == null || typeof x === 'string')
    && [value.downloadable, value.hasCaptions].every(x => x === undefined || typeof x === 'boolean')
    && (value.duration == null || isFiniteNumber(value.duration))
    && (playback === undefined || (isRecord(playback) && (playback.position === null || isFiniteNumber(playback.position))
      && (playback.percentCompleted == null || isFiniteNumber(playback.percentCompleted))))
    && (aiKeyPoints === undefined || (isList(aiKeyPoints) && aiKeyPoints.every(x => typeof x === 'string')))
    && (chapters === undefined || (isList(chapters) && chapters.every(c => isRecord(c) && isFiniteNumber(c.start)
      && typeof c.title === 'string' && (c.end == null || isFiniteNumber(c.end))
      && (c.aiGenerated === undefined || typeof c.aiGenerated === 'boolean'))))
    && (contents === undefined || (isList(contents) && contents.every(c => isRecord(c) && isFiniteNumber(c.start)
      && typeof c.title === 'string' && (typeof c.type === 'string' || isFiniteNumber(c.type))
      && (c.sequence === null || isFiniteNumber(c.sequence)))));
}

function* archivedRecordings(database: RecordingReader, courseIds: readonly string[]) {
  if (!courseIds.length || !hasPanopto(database)) return;
  const scope = JSON.stringify(courseIds);
  using assetRows = database.db.prepare(`SELECT a.course_id,a.recording_id,a.kind,a.sha256,a.local_path,a.byte_size,a.checked_at
    FROM recording_assets a JOIN recordings r ON r.course_id=a.course_id AND r.id=a.recording_id
    WHERE a.course_id IN (SELECT value FROM json_each(?))
    ORDER BY a.course_id,a.recording_id,a.kind,a.sha256`).iterate(scope);
  const assets = Map.groupBy(assetRows, row => JSON.stringify([row.course_id, row.recording_id]));
  using recordings = database.db.prepare(`SELECT r.course_id,r.id,r.checked_at,r.json,s.presence,s.last_seen_at,s.last_changed_at,s.last_seen_run
    FROM recordings r LEFT JOIN record_state s ON s.dataset='recordings' AND s.course_id=r.course_id AND s.record_id=r.id
    WHERE r.course_id IN (SELECT value FROM json_each(?)) ORDER BY r.title,r.id,r.rowid`).iterate(scope);
  for (const row of recordings) {
    const { course_id, id, checked_at, json } = checkedRow(row, { course_id: 'text', id: 'text', checked_at: 'text', json: 'text' });
    let record: unknown;
    try { record = JSON.parse(json); } catch { throw new Error('Invalid archived recording JSON.'); }
    if (isRecord(record) && 'duration' in record) record.duration = normaliseDuration(record.duration);
    if (!isRecording(record) || record.id !== id) throw new Error('Invalid archived recording.');
    const files = assets.get(JSON.stringify([course_id, id])) ?? [];
    yield { ...record, courseId: course_id, checkedAt: checked_at, presence: stateProvenance(row).presence,
      assets: files.map(asset => {
        delete asset.course_id;
        delete asset.recording_id;
        return checkedRow(asset, { kind: 'text', sha256: 'text', local_path: 'text', byte_size: 'number', checked_at: 'text' });
      }) };
  }
}
export function getRecordings(database: RecordingReader, courseIds: readonly string[]) {
  return readSnapshot(database.db, () => [...archivedRecordings(database, courseIds)]);
}
function recordingSummary<T extends Recording>(recording: T, needle?: string) {
  const { transcripts, ...summary } = recording;
  const matches = needle ? Object.entries(transcripts).flatMap(([language, track]) => track.captions
    .filter(c => c.text.toLowerCase().includes(needle)).map(c => ({ language, ...c, url: viewerUrl(recording.id, c.start) }))) : [];
  return { ...summary, languages: Object.keys(transcripts), captionCount: Object.values(transcripts).reduce((n, t) => n + t.captions.length, 0),
    ...(needle ? { matches } : {}) };
}
export function recordingSummariesByCourse(database: RecordingReader, courseIds: readonly string[]) {
  return readSnapshot(database.db, () => {
    const summaries = archivedRecordings(database, courseIds).map(record => recordingSummary(record));
    return Map.groupBy(summaries, record => record.courseId);
  });
}
export function searchRecordings<T extends Recording>(recordings: readonly T[], search?: string) {
  const needle = search?.toLowerCase();
  return recordings.map(recording => recordingSummary(recording, needle))
    .filter(r => !needle || r.matches?.length || `${r.title} ${r.description || ''} ${r.aiSummary || ''}`.toLowerCase().includes(needle));
}
export function exportRecordings(database: RecordingReader, courseId: string, directory: string, downloadDir = directory, write = exportWriter(database.db, downloadDir)) {
  const writeText = (target: string, value: string) => write(target, value, courseId);
  requireDestination(database.db, downloadDir);
  const recordings = getRecordings(database, [courseId]);
  for (const source of recordings) {
    const { checkedAt, ...record } = source;
    const root = checkOutput(downloadDir, path.join(directory, 'recordings', recordingId(record.id)));
    writeText(path.join(root, 'recording.json'), JSON.stringify(record, null, 2) + '\n');
    for (const [language, track] of Object.entries(record.transcripts)) for (const format of ['text', 'srt', 'vtt']) {
      writeText(path.join(root, `${safeFilename(language)}.${format === 'text' ? 'txt' : format}`), transcriptText(track.captions, format));
    }
    const lines = [`# ${record.title}`, '', `[Open recording](${record.url})`, '', `Duration: ${formatDuration(record.duration)}`,
      '', '## AI-generated summary', '', record.aiSummary || 'Not available.', '', '## Chapters', '',
      ...(record.chapters || []).map(c => `- [${clock(c.start)}](${viewerUrl(record.id, c.start)}) ${c.title}`),
      '', '## Transcript', '', 'Automatic captions may contain errors.', '',
      ...Object.entries(record.transcripts).flatMap(([language, track]) => [`### ${language}`, '', ...track.captions.map(c => `[${clock(c.start)}](${viewerUrl(record.id, c.start)}) ${c.text}`), ''])];
    writeText(path.join(root, 'README.md'), lines.join('\n'));
  }
  return recordings.map(({ checkedAt, ...record }) => record);
}

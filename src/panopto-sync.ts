import { currentUser } from './api.ts';
import { ownDestination, requireBinding, requireOwner } from './ownership.ts';
import type { Config, CourseRow, JsonReader, Progress, RunOutcome } from './types.ts';
import type { ArchiveDatabase } from './database.ts';
import type { PanoptoSession } from './panopto-browser.ts';
import type { Recording } from './panopto-data.ts';
import { checkedRow, parseObject } from './archive-state.ts';
import { PanoptoClient } from './panopto-browser.ts';
import { panoptoLinks, recordingId, storeRecording } from './panopto-data.ts';
import { AuthenticationRequiredError } from './browser.ts';
import { isRecord, safeMessage, throwIfAborted } from './io.ts';

type PanoptoCourse = Pick<CourseRow, 'id' | 'course_code' | 'available'>;
type PanoptoConfig = Pick<Config, 'panoptoFolders' | 'courseAliases'>;

export interface RecordingClient {
  folderSessions(id: string): Promise<{ Id: string }[]>;
  searchSessions?(code: string): Promise<{ Id: string; FolderName?: string | null }[]>;
  launchLti?(route: string, courseId: string): Promise<string>;
  recording(id: string): Promise<{ record: Recording }>;
}

type SyncOptions = {
  database: Pick<ArchiveDatabase, 'db' | 'recoverInterruptedRuns' | 'observe' | 'startRun' | 'setScope' | 'recordSyncError' | 'finishSection' | 'courseResult' | 'finishRun'>;
  config: PanoptoConfig & Pick<Config, 'downloadDir'>;
  courses: readonly PanoptoCourse[];
  limitRecordings?: number;
  folder?: string;
  recoverInterrupted?: boolean;
  signal?: AbortSignal;
  onProgress?: Progress;
} & ({ session: PanoptoSession & JsonReader; client?: never } | { client: RecordingClient; session: JsonReader });

export interface PanoptoResult {
  runId: number;
  status: Extract<RunOutcome, 'completed' | 'partial' | 'limited'>;
  courseIds: string[];
  courses: number;
  recordings: number;
  errors: { courseId: string; error: string }[];
  deferred: number;
  discovery: {
    courseId: string;
    coverage: 'folders' | 'course-links-and-search';
    listedFolders: number;
    searchUsed: boolean;
    folderInventoryComplete: boolean;
    discovered: number;
  }[];
}

export function matchesCourseFolder(name: string | null | undefined, code: string | null, aliases: Config['courseAliases'] = {}) {
  const endYear = String(code).match(/_(\d{2})$/)?.[1];
  if (!endYear) return false;
  const base = String(code).replace(/_\d{2}$/, '');
  const codes = (aliases[base] || base).match(/[A-Z]{2,}\d{4}/gi) || [];
  const words = String(name).replace(/<[^>]*>/g, '').toLowerCase();
  const year = 2000 + Number(endYear);
  return codes.some(c => new RegExp(`(^|[^a-z0-9])${c}([^a-z0-9]|$)`, 'i').test(words))
    && new RegExp(`(?:${year - 1}|${String(year - 1).slice(-2)})[\\s_–/-]+(?:${year}|${endYear})(?!\\d)`).test(words);
}
export function courseRecordingSources(database: Pick<ArchiveDatabase, 'db'>, course: Pick<PanoptoCourse, 'id' | 'course_code'>, config: PanoptoConfig) {
  const rows = database.db.prepare(`SELECT c.json FROM content c LEFT JOIN record_state r ON r.dataset='content' AND r.course_id=c.course_id AND r.record_id=c.id
    WHERE c.course_id=? AND COALESCE(r.presence,'unknown')!='historical'`).all(course.id);
  const items = rows.map(row => {
    const { json } = checkedRow(row, { json: 'text' });
    try { return parseObject(json); } catch { throw new Error('Invalid archived course content.'); }
  });
  const found = panoptoLinks(items);
  const configured = config.panoptoFolders?.[course.id] || (course.course_code && config.panoptoFolders?.[course.course_code]) || [];
  if (!Array.isArray(configured)) throw new Error('panoptoFolders mappings must be arrays of folder IDs.');
  const launches: Record<string, string> = {};
  for (const item of items) {
    if (!isRecord(item.contentDetail)) continue;
    const lti = item.contentDetail['resource/x-bb-blti-link'];
    if (isRecord(lti) && isRecord(lti.domainConfig) && lti.domainConfig.primaryDomain === 'abdn.cloud.panopto.eu'
      && isRecord(lti.customParams) && lti.customParams.context_delivery) {
      const id = recordingId(lti.customParams.context_delivery); found.recordings.push(id);
      if (lti.launchLink) {
        if (typeof lti.launchLink !== 'string') throw new Error('Invalid course-scoped Panopto launch link.');
        launches[id] = lti.launchLink;
      }
    }
  }
  return { recordings: [...new Set(found.recordings)], launches, folders: [...new Set([...found.folders, ...configured.map(recordingId)])] };
}
export async function syncPanopto(options: SyncOptions) {
  const { database, config, courses, folder, signal } = options;
  if (folder !== undefined) recordingId(folder);
  if (folder && courses.length !== 1) throw new Error('--folder requires exactly one selected course.');
  const account = (await currentUser(options.session)).id;
  requireOwner(database.db, account);
  const ownClient = options.client ? undefined : new PanoptoClient(options.session, { signal });
  try {
    await ownClient?.open();
    const client = options.client ?? ownClient;
    if (!client) throw new Error('Missing recording client.');
    if (ownClient && (await currentUser(options.session)).id !== account) throw new AuthenticationRequiredError('Blackboard account changed. Sign in again.');
    throwIfAborted(signal);
    ownDestination(database.db, config.downloadDir, account);
    if (options.recoverInterrupted !== false) database.recoverInterruptedRuns();
    return await collect(options, client, account);
  } finally { await ownClient?.close(); }
}

async function collect(options: SyncOptions, client: RecordingClient, account: string) {
  const verify = async () => {
    if ((await currentUser(options.session)).id !== account) throw new AuthenticationRequiredError('Blackboard account changed. Sign in again.');
    requireBinding(options.database.db, account);
  };
  const { database, config, courses, limitRecordings, folder, signal, onProgress = () => {} } = options;
  const runId = database.startRun();
  database.setScope(runId, courses, { kind: 'panopto', limitRecordings: limitRecordings || null });
  const result: PanoptoResult = { runId, status: 'completed', courseIds: courses.map(c => c.id), courses: 0, recordings: 0, errors: [], deferred: 0, discovery: [] };
  let attempts = 0;
  try {
    for (const [index, course] of courses.entries()) {
      throwIfAborted(signal);
      onProgress(`Panopto ${index + 1}/${courses.length} · ${course.course_code} · Finding recordings`);
      let complete = true;
      const report = (error: unknown) => { complete = false; const message = safeMessage(error); result.errors.push({ courseId: course.id, error: message }); database.recordSyncError(runId, course.id, 'panopto', new Error(message)); };
      if (course.available === 0) {
        report(new Error('Course is unavailable in Blackboard; recordings were not accessed.'));
        database.finishSection(runId, course.id, 'panopto', 'unavailable'); database.courseResult(runId, course.id, 'inaccessible'); continue;
      }
      try {
        const sources = courseRecordingSources(database, course, config);
        const ids = new Set(sources.recordings), folders = new Map(sources.folders.map(id => [id, { Id: id, Name: '', source: 'course-link-or-config' }]));
        if (folder) folders.set(recordingId(folder), { Id: recordingId(folder), Name: '', source: 'explicit' });
        // Student viewers may see a recording without being allowed to enumerate its folder.
        // Search is supplementary; only exact course/year matches are selected.
        let successfulFolders = 0, folderErrors = 0;
        for (const f of folders.values()) {
          try {
            const sessions = await client.folderSessions(f.Id);
            await verify();
            successfulFolders++;
            for (const row of sessions) ids.add(recordingId(row.Id));
            database.db.prepare(`INSERT INTO recording_folders VALUES(?,?,?,?,?) ON CONFLICT(course_id,id) DO UPDATE SET name=excluded.name,source=excluded.source,checked_at=excluded.checked_at`)
              .run(course.id, f.Id, f.Name || '', f.source, new Date().toISOString());
          } catch (error) { if (error instanceof AuthenticationRequiredError || signal?.aborted) throw error; folderErrors++; report(error); }
        }
        if (!successfulFolders || folderErrors) {
          if (course.course_code === null) throw new Error('Panopto search requires a course code.');
          const codes = [...new Set(course.course_code.match(/[A-Z]{2,}\d{4}/gi) || [])];
          for (const code of codes) {
            try {
              if (!client.searchSessions) throw new Error('Panopto search is unavailable.');
              for (const row of await client.searchSessions(code)) if (matchesCourseFolder(row.FolderName, course.course_code, config.courseAliases)) ids.add(recordingId(row.Id));
            } catch (error) { if (error instanceof AuthenticationRequiredError || signal?.aborted) throw error; report(error); }
          }
        }
        result.discovery.push({ courseId: course.id, coverage: successfulFolders ? 'folders' : 'course-links-and-search', listedFolders: successfulFolders, searchUsed: !successfulFolders || folderErrors > 0, folderInventoryComplete: folders.size > 0 && complete && !folder, discovered: ids.size });
        const processed = new Set<string>();
        for (const id of ids) {
          throwIfAborted(signal);
          if (processed.has(id)) continue;
          if (attempts >= (limitRecordings ?? Infinity)) { result.deferred++; complete = false; continue; }
          attempts++;
          try {
            let viewerId = id;
            if (sources.launches[id]) {
              if (!client.launchLti) throw new Error('Panopto link launch is unavailable.');
              viewerId = await client.launchLti(sources.launches[id], course.id);
            }
            if (processed.has(viewerId)) { attempts--; continue; }
            onProgress(`Recording ${attempts} · Checking metadata and captions`);
            const { record } = await client.recording(viewerId);
            await verify();
            processed.add(viewerId);
            storeRecording(database, course.id, record, account); result.recordings++;
          } catch (error) { if (error instanceof AuthenticationRequiredError || signal?.aborted) throw error; report(error); }
        }
      } catch (error) {
        if (error instanceof AuthenticationRequiredError || signal?.aborted) { database.finishSection(runId, course.id, 'panopto', 'partial'); throw error; }
        report(error);
      }
      await verify();
      const status = complete ? 'completed' : 'partial';
      const coverage = result.discovery.find(d => d.courseId === course.id);
      database.finishSection(runId, course.id, coverage?.folderInventoryComplete ? 'panopto' : 'panopto-linked', status); database.courseResult(runId, course.id, status); result.courses++;
    }
    result.status = result.errors.length ? 'partial' : result.deferred ? 'limited' : 'completed';
    database.finishRun(runId, result.status, result.courses);
    onProgress(`Panopto ${result.status} · ${result.recordings} archived · ${result.deferred} deferred`);
    return result;
  } catch (error) {
    database.finishRun(runId, signal?.aborted ? 'interrupted' : error instanceof AuthenticationRequiredError ? 'authentication-required' : 'failed', result.courses, safeMessage(error)); throw error;
  }
}

import { currentUser } from './api.ts';
import { checkOutput, ownDestination, requireDestination, requireOwner } from './ownership.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { Config, JsonReader, Progress } from './types.ts';
import type { Recording } from './panopto-data.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PANOPTO_ORIGIN, recordingId } from './panopto-data.ts';
import { throwIfAborted } from './io.ts';

interface MediaClient {
  blackboard?: JsonReader;
  context: { cookies(url: string): Promise<{ name: string; value: string }[]> };
  recording(id: string): Promise<{
    record: Pick<Recording, 'title'> & { downloadable: boolean };
    downloadUrl: string | null;
  }>;
}

interface DownloadOptions {
  client: MediaClient;
  session?: JsonReader;
  database: { db: DatabaseSync };
  config: Pick<Config, 'downloadDir'>;
  courseId: string;
  id: string;
  signal?: AbortSignal;
  dryRun?: boolean;
  maxBytes?: number;
  fetchImpl?: (url: string, options: { headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;
  onProgress?: Progress;
}

export type DownloadResult =
  | { dryRun: true; id: string; title: string; downloadable: true; maxBytes: number }
  | { id: string; kind: 'video'; path: string; sha256: string; bytes: number };

export function allowedMediaUrl(value: string) {
  let url; try { url = new URL(value); } catch { throw new Error('Invalid Panopto media URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443'
    || !(url.origin === PANOPTO_ORIGIN || url.hostname === 'download.cdn.cloud.panopto.eu' || /^[a-z0-9-]+\.cloudfront\.net$/i.test(url.hostname))) throw new Error('Panopto returned an unsupported media host. No credentials were forwarded.');
  return url;
}
export async function downloadRecording({ client, session = client.blackboard, database, config, courseId, id, signal, dryRun = false, maxBytes = 2 * 1024 ** 3, fetchImpl = fetch, onProgress = () => {} }: DownloadOptions): Promise<DownloadResult> {
  id = recordingId(id);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('--max-bytes must be a positive integer.');
  if (!session || (client.blackboard && session !== client.blackboard)) throw new Error('Use the authenticated Blackboard session for this Panopto client.');
  const verify = async () => requireOwner(database.db, (await currentUser(session)).id);
  await verify();
  const { record, downloadUrl } = await client.recording(id);
  if (!record.downloadable || !downloadUrl) throw new Error('Panopto does not permit a download for this recording.');
  let url = allowedMediaUrl(downloadUrl);
  if (dryRun) return { dryRun: true, id, title: record.title, downloadable: true, maxBytes };
  ownDestination(database.db, config.downloadDir, (await currentUser(session)).id);
  const directory = checkOutput(config.downloadDir, path.join(config.downloadDir, '_panopto-media', id));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${crypto.randomUUID()}.part`);
  let handle: fs.promises.FileHandle | null = null;
  let response: Response | null = null;
  try {
    for (let redirects = 0; redirects < 6; redirects++) {
      throwIfAborted(signal);
      const headers: Record<string, string> = { Accept: 'video/*,application/octet-stream' };
      if (url.origin === PANOPTO_ORIGIN) {
        const cookies = await client.context.cookies(url.href);
        if (cookies.length) headers.Cookie = cookies.map(c => `${c.name}=${c.value}`).join('; ');
      }
      try { response = await fetchImpl(url.href, { headers, redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) }); }
      catch { throw new Error('Panopto download failed or timed out.'); }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new Error('Panopto download redirect had no destination.');
        url = allowedMediaUrl(new URL(location, url).href); response = null; continue;
      }
      break;
    }
    if (!response || response.status !== 200) throw new Error(`Panopto download unavailable${response ? ` (HTTP ${response.status})` : ''}.`);
    if (response.headers.has('content-range')) throw new Error('Partial Panopto media response. Download not saved.');
    const type = response.headers.get('content-type') || '';
    if (!/^(video\/(mp4|x-m4v)|application\/octet-stream)(;|$)/i.test(type)) throw new Error('Panopto did not return a downloadable video file.');
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) throw new Error('Recording exceeds --max-bytes; download was not saved.');
    if (!response.body) throw new Error('Panopto media download was incomplete.');
    handle = await fs.promises.open(temporary, 'wx', 0o600);
    const mib = 1024 ** 2;
    const total = Number.isFinite(length) && length > 0 ? ` of ${(length / mib).toFixed(1)} MiB` : '';
    let nextUpdate = 16 * mib;
    onProgress('Downloading recording…');
    const hash = crypto.createHash('sha256'); let bytes = 0, prefix = Buffer.alloc(0);
    for await (const chunk of response.body) {
      throwIfAborted(signal); bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('Recording exceeds --max-bytes; partial download discarded.');
      if (prefix.length < 512) prefix = Buffer.concat([prefix, Buffer.from(chunk).subarray(0, 512 - prefix.length)]);
      if (/^\s*(?:<!doctype|<html|<head|<body|\{\s*")/i.test(prefix.toString('utf8'))) throw new Error('Panopto returned an HTML or JSON error instead of media.');
      hash.update(chunk); await handle.writeFile(chunk);
      if (bytes >= nextUpdate) {
        onProgress(`Received ${(bytes / mib).toFixed(1)} MiB${total}`);
        nextUpdate = bytes + 16 * mib;
      }
    }
    if (!bytes || Number.isFinite(length) && length > 0 && bytes !== length) throw new Error('Panopto media download was incomplete.');
    await handle.sync(); await handle.close(); handle = null;
    await verify();
    requireDestination(database.db, config.downloadDir);
    const sha256 = hash.digest('hex'), target = checkOutput(config.downloadDir, path.join(directory, `${sha256}.mp4`));
    if (fs.existsSync(target)) {
      const existingHash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(target)) {
        if (!Buffer.isBuffer(chunk)) throw new Error('Could not verify existing recording.');
        existingHash.update(chunk);
      }
      if (existingHash.digest('hex') === sha256) fs.unlinkSync(temporary);
      else throw new Error('Recording destination contains different bytes. Preserve it and choose a new downloadDir.');
    } else fs.linkSync(temporary, target);
    database.db.prepare('INSERT OR REPLACE INTO recording_assets VALUES(?,?,?,?,?,?,?)').run(courseId, id, 'video', sha256, target, bytes, new Date().toISOString());
    onProgress(`Recording saved · ${bytes} bytes`);
    return { id, kind: 'video', path: target, sha256, bytes };
  } finally {
    await handle?.close();
    if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    // Best-effort cleanup must not replace an earlier download or verification error.
    try { fs.unlinkSync(temporary); } catch { /* A leftover temporary file is harmless and is never catalogued. */ }
  }
}

import { checkCourseOutput, checkOutput, requireDestination } from './ownership.ts';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { ArchiveDatabase } from './database.ts';
import type { BinaryReader, Config, Course } from './types.ts';
import { parseFragment } from 'parse5';
import { atomicWrite, errorCode, fileMatches, hash, isRecord } from './io.ts';
import { baseCourseCode, liveDestination, rawCourseDirectory, safeFilename } from './course-paths.ts';

// Re-exported so existing importers keep one stable path-safety entry point.
export { safeFilename };

export type ContentItem = Record<string, unknown> & { id: string };

export function contentHandler(item: ContentItem) {
  const handler = item.contentHandler;
  return String((isRecord(handler) && handler.id) || handler || item.type || '');
}

export function isBlackboardFile(item: ContentItem) {
  return contentHandler(item).toLowerCase().includes('file');
}

export function fileRoute(courseId: string, contentId: string) {
  return `/ultra/courses/${encodeURIComponent(courseId)}/outline/file/${encodeURIComponent(contentId)}?courseId=${encodeURIComponent(courseId)}`;
}

function rawFile(item: ContentItem) {
  const detail = item.contentDetail;
  const resource = isRecord(detail) ? detail['resource/x-bb-file'] : undefined;
  return isRecord(resource) ? resource.file : undefined;
}

export function isVideo(item: ContentItem) {
  const file = rawFile(item);
  if (isRecord(file) && typeof file.mimeType === 'string' && file.mimeType.startsWith('video/')) return true;
  const name = (isRecord(file) && typeof file.fileName === 'string' && file.fileName) || item.title;
  return typeof name === 'string' && /\.(mp4|m4v|mov|avi|mkv|webm|wmv)$/i.test(name);
}

export function fileMetadata(item: ContentItem) {
  const file = rawFile(item);
  if (file == null) return {};
  if (!isRecord(file) || [file.permanentUrl, file.fileName, file.mimeType].some(value => value != null && typeof value !== 'string')) {
    throw new Error('Invalid Blackboard file metadata.');
  }
  return {
    permanentUrl: typeof file.permanentUrl === 'string' ? file.permanentUrl : undefined,
    fileName: typeof file.fileName === 'string' ? file.fileName : undefined,
    mimeType: typeof file.mimeType === 'string' ? file.mimeType : undefined
  };
}

export function sourceRoute(courseId: string, item: ContentItem) {
  return fileMetadata(item).permanentUrl || fileRoute(courseId, item.id);
}

// Parse HTML rather than matching attributes with a regex: Blackboard entity-encodes JSON.
export function embeddedFiles(item: ContentItem, baseUrl: string, onInvalid?: () => void) {
  const found = new Map<string, ContentItem & { title: string }>();
  let invalid = false;
  function readAttachment(href: string, encoded: string) {
    const url = URL.parse(href, baseUrl);
    if (!url || url.origin !== new URL(baseUrl).origin || !url.pathname.startsWith('/bbcswebdav/')) return;
    let metadata: unknown;
    try { metadata = JSON.parse(encoded); }
    catch { invalid = true; return; }
    if (!isRecord(metadata) || (metadata.linkName != null && typeof metadata.linkName !== 'string')) {
      invalid = true;
      return;
    }
    const name = metadata.linkName || metadata.fileName;
    if (name != null && typeof name !== 'string') { invalid = true; return; }
    url.hash = '';
    const id = `${item.id}:attachment:${hash(url.href).slice(0, 24)}`;
    found.set(url.href, { id, title: name || id,
      contentHandler: { id: 'resource/x-bb-file' },
      contentDetail: { 'resource/x-bb-file': { file: { ...metadata,
        fileName: name, permanentUrl: url.href } } } });
  }
  function walk(node: DefaultTreeAdapterTypes.Node) {
    const attrs = Object.fromEntries(('attrs' in node ? node.attrs : []).map(a => [a.name, a.value]));
    if ('tagName' in node && node.tagName === 'a' && attrs.href && Object.hasOwn(attrs, 'data-bbfile')) {
      readAttachment(attrs.href, attrs['data-bbfile']);
    }
    if ('childNodes' in node) for (const child of node.childNodes) walk(child);
  }
  if (isRecord(item.body)) for (const html of [item.body.rawText, item.body.displayText]) {
    if (typeof html === 'string') walk(parseFragment(html));
  }
  if (invalid) onInvalid?.();
  return [...found.values()];
}

export type DownloadDatabase = Pick<ArchiveDatabase, 'upsertFile'>
  & Partial<Pick<ArchiveDatabase, 'db' | 'getFile' | 'setFileValidators'>> & {
    findLocalFileByHash(sha256: string, courseCode: string): { path: string } | null;
  };

export interface DownloadOptions {
  session: BinaryReader;
  database: DownloadDatabase;
  downloadRoot: string;
  course: Course;
  termName?: string | null;
  item: ContentItem;
  canonicalCourseCode?: string;
  config?: Pick<Config, 'courseAliases'>;
}

export async function downloadContentFile({ session, database, downloadRoot, course, termName, item, canonicalCourseCode, config = {} }: DownloadOptions) {
  const directory = rawCourseDirectory({ downloadDir: downloadRoot }, liveDestination(course, termName));
  const verify = (claim = false) => {
    if (!database.db) return;
    requireDestination(database.db, downloadRoot);
    checkCourseOutput(database.db, downloadRoot, directory, course.id, claim);
  };
  verify();
  const sourceUrl = sourceRoute(course.id, item);
  const previous = database.getFile?.(course.id, item.id);
  const verified = previous?.source_url === sourceUrl && fileMatches(previous.local_path, previous.sha256);
  let result = await session.getBinary(sourceUrl, verified ? { etag: previous.etag, lastModified: previous.last_modified } : {});
  verify();
  if (result.notModified) {
    // A validator is trusted only after a full download established this file/validator pair.
    if (!verified || !previous.local_path || !fileMatches(previous.local_path, previous.sha256)) result = await session.getBinary(sourceUrl);
    else {
      database.setFileValidators?.(course.id, item.id, { etag: result.etag || previous.etag, lastModified: result.lastModified || previous.last_modified });
      return { downloaded: false, unchanged: true, notModified: true, path: previous.local_path, bytes: 0 };
    }
  }
  if (result.notModified || !Buffer.isBuffer(result.body)) throw new Error('Download returned no usable file body.');
  if (/text\/html/i.test(result.contentType)) throw new Error('Blackboard returned an HTML viewer rather than a file; previous file record preserved.');
  const filename = safeFilename(filenameFromDisposition(result.disposition) || fileMetadata(item).fileName || String(item.title || item.name || item.id));
  const incomingHash = hash(result.body);
  const reused = (target: string) => previous?.local_path !== target || previous?.sha256 !== incomingHash;
  const record = (target: string) => {
    verify();
    database.upsertFile({ courseId: course.id, contentId: item.id, title: filename, sourceUrl, localPath: target, sha256: incomingHash, byteSize: result.body.length });
    database.setFileValidators?.(course.id, item.id, result);
  };
  const canonical = database.findLocalFileByHash(incomingHash, canonicalCourseCode || baseCourseCode(course.courseId || course.externalId || course.id, config));
  if (canonical?.path && fileMatches(canonical.path, incomingHash)) {
    record(canonical.path);
    return { downloaded: false, unchanged: true, deduplicated: true, reused: reused(canonical.path), path: canonical.path, bytes: result.body.length };
  }
  verify(true);
  checkOutput(downloadRoot, directory);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let target = checkOutput(downloadRoot, path.join(directory, filename));
  try {
    if (hash(await fs.readFile(target)) !== incomingHash) {
      const extension = path.extname(filename);
      target = path.join(directory, `${path.basename(filename, extension)}-${incomingHash}${extension}`);
    }
  } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  checkOutput(downloadRoot, target);
  const written = atomicWrite(target, result.body, { exclusive: true, beforePublish: verify });
  record(target);
  return { downloaded: written, unchanged: !written, reused: !written && reused(target), path: target, bytes: result.body.length };
}

function filenameFromDisposition(value?: string) {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value || '');
  if (encoded) {
    try { return decodeURIComponent(encoded[1]); } catch { return encoded[1]; }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value || '');
  return plain?.[1] || null;
}

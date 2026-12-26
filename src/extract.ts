import { checkOutput } from './ownership.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { Config } from './types.ts';
import type { ArchiveDatabase } from './database.ts';
import { checkedRow } from './archive-state.ts';
import { atomicWrite, errorCode, fileMatches, isRecord } from './io.ts';
import { readZipEntries } from './zip.ts';

type ExtractConfig = Pick<Config, 'stateDir' | 'pdftotext'>;
interface SourceFile {
  title: string | null;
  local_path: string;
}

export interface ExtractionResult {
  extracted: number;
  cached: number;
  unsupported: number;
  errors: { contentId: string; error: string }[];
  version: string;
}

const VERSION = 'text-v2';
const SLIDE = /^ppt\/slides\/slide(\d+)\.xml$/;
function officeXml(file: SourceFile, extension: string) {
  if (extension === '.docx') {
    const [document] = readZipEntries(file.local_path, name => name === 'word/document.xml');
    if (!document) throw Object.assign(new Error('Missing document body'), { code: 'EZIP' });
    return document.data.toString('utf8');
  }
  return readZipEntries(file.local_path, name => SLIDE.test(name))
    .map(entry => ({ number: Number(SLIDE.exec(entry.name)?.[1]), xml: entry.data.toString('utf8') }))
    .sort((a, b) => a.number - b.number)
    .map(slide => slide.xml).join('\n');
}
function notebookText(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.cells)) throw new Error('Invalid notebook.');
  return value.cells.map((cell: unknown) => {
    if (!isRecord(cell)) throw new Error('Invalid notebook cell.');
    if (!cell.source) return '';
    if (typeof cell.source === 'string') return cell.source;
    if (Array.isArray(cell.source) && cell.source.every(line => typeof line === 'string')) return cell.source.join('');
    throw new Error('Invalid notebook source.');
  }).join('\n\n');
}

function extractText(file: SourceFile, config: ExtractConfig) {
  const extension = path.extname(file.title || file.local_path).toLowerCase();
  const options: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
  if (extension === '.pdf') return execFileSync(config.pdftotext || 'pdftotext', ['-layout', file.local_path, '-'], options);
  if (['.docx', '.pptx'].includes(extension)) {
    const fragments = officeXml(file, extension).replace(/<\/(?:w:p|a:p)>/g, '\n');
    const texts: string[] = [];
    const walk = (node: DefaultTreeAdapterTypes.Node) => {
      if ('value' in node && node.nodeName === '#text') texts.push(node.value);
      if ('childNodes' in node) for (const child of node.childNodes) walk(child);
    };
    walk(parseFragment(fragments)); return texts.join('');
  }
  if (extension === '.ipynb') {
    return notebookText(JSON.parse(fs.readFileSync(file.local_path, 'utf8')));
  }
  if (['.txt', '.md', '.csv', '.py', '.js', '.java', '.r'].includes(extension)) return fs.readFileSync(file.local_path, 'utf8');
  return null;
}
export function extractFiles(database: Pick<ArchiveDatabase, 'db' | 'fileState'>, config: ExtractConfig, { courseIds }: { courseIds?: readonly string[] } = {}) {
  const records = database.db.prepare('SELECT course_id, content_id, title, local_path, sha256 FROM files').all();
  const result: ExtractionResult = { extracted: 0, cached: 0, unsupported: 0, errors: [], version: VERSION };
  const seen = new Set<string>();
  for (const file of records) {
    const { course_id, content_id, sha256, local_path, title } = checkedRow(file, {
      course_id: 'text', content_id: 'text', sha256: 'text?', local_path: 'text?', title: 'text?'
    });
    if (courseIds && !courseIds.includes(course_id)) continue;
    if (database.fileState(course_id, content_id).presence === 'historical') continue;
    if (!sha256 || seen.has(sha256)) continue;
    seen.add(sha256);
    const previous = database.db.prepare('SELECT * FROM text_extractions WHERE sha256=? AND extractor_version=?').get(sha256, VERSION);
    if (previous?.status === 'complete' && typeof previous.local_path === 'string' && fs.existsSync(previous.local_path)) { result.cached++; continue; }
    if (typeof local_path !== 'string' || !fileMatches(local_path, sha256)) { result.errors.push({ contentId: content_id, error: 'Source missing or hash mismatch' }); continue; }
    try {
      const text = extractText({ title, local_path }, config);
      if (text === null) { result.unsupported++; continue; }
      if (!text.trim()) throw new Error('No text extracted; scanned or image-only documents need separate inspection.');
      const target = path.join(config.stateDir, 'text-cache', `${sha256}-${VERSION}.txt`);
      checkOutput(config.stateDir, target);
      atomicWrite(target, text, { exclusive: true });
      database.db.prepare('INSERT OR REPLACE INTO text_extractions VALUES(?,?,?,?,?,?)').run(sha256, VERSION, target, 'complete', new Date().toISOString(), null);
      result.extracted++;
    } catch (error) {
      const code = errorCode(error);
      const message = code === 'ENOENT' ? 'Text extraction utility unavailable; install Poppler for PDF text.'
        : code === 'EZIP' ? 'Office document is malformed, unsupported or too large to extract; inspect the original source.'
          : 'Text extraction failed; inspect the original source.';
      database.db.prepare('INSERT OR REPLACE INTO text_extractions VALUES(?,?,?,?,?,?)').run(sha256, VERSION, null, 'failed', new Date().toISOString(), message);
      result.errors.push({ contentId: content_id, error: message });
    }
  }
  return result;
}

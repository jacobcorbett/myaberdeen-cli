import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { comments, language } from './comment-check/comments.ts';
import { git, isRecord, repositoryRoot } from './repo-starter.ts';

function* changes(root: string, base: string) {
  const records = git(root, 'diff', '--raw', '-z', '--find-renames', '--diff-filter=ADMRT', base, '--')
    .toString().split('\0');
  const deleted = new Set<string>();
  const changed: { before?: string; after: string }[] = [];
  for (let index = 0; index < records.length - 1;) {
    const [oldMode, newMode, , , status] = records[index++].split(' ');
    const before = records[index++];
    const after = status.startsWith('R') ? records[index++] : before;
    if (status === 'D' && oldMode.startsWith(':100')) deleted.add(before);
    if (newMode.startsWith('100') && language(after)) {
      changed.push({ before: oldMode.startsWith(':100') ? before : undefined, after });
    }
  }
  for (const change of changed) {
    const extension = extname(change.after);
    if (!change.before && /^\.[cm]?ts$/.test(extension)) {
      const stem = change.after.slice(0, -extension.length);
      const candidates = extension === '.ts' ? ['.js', '.mjs', '.cjs'] : [extension.replace('ts', 'js')];
      change.before = candidates.map(suffix => stem + suffix).find(path => deleted.delete(path));
    }
    yield change;
  }
}

function exceptions(root: string) {
  const path = join(root, '.comment-exceptions.json');
  const result = new Map<string, string[]>();
  if (!existsSync(path)) return result;
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const invalid = '.comment-exceptions.json must map repository paths to lists of exact comment strings';
  if (!isRecord(data)) throw new Error(invalid);
  for (const [name, entries] of Object.entries(data)) {
    if (!Array.isArray(entries) || !entries.every((entry): entry is string => typeof entry === 'string')) {
      throw new Error(invalid);
    }
    result.set(name, entries);
  }
  return result;
}

function counts(entries: string[]) {
  const result = new Map<string, number>();
  for (const text of entries) result.set(text, (result.get(text) ?? 0) + 1);
  return result;
}

export function violations(root: string, base: string) {
  const allowed = exceptions(root);
  const errors: string[] = [];
  for (const { before, after } of changes(root, base)) {
    const previous = before && language(before) === language(after)
      ? comments(before, git(root, 'show', `${base}:${before}`)) : [];
    const remaining = counts(previous.map(comment => comment.text));
    for (const [text, count] of counts(allowed.get(after) ?? [])) {
      remaining.set(text, Math.max(count, remaining.get(text) ?? 0));
    }
    for (const { line, text } of comments(after, readFileSync(join(root, after)))) {
      const count = remaining.get(text) ?? 0;
      if (count) remaining.set(text, count - 1);
      else errors.push(`${after}:${line}: new source comment: ${text.split(/\r?\n/, 1)[0]}`);
    }
  }
  return errors;
}

if (import.meta.main) {
  try {
    const [option, revision] = process.argv.slice(2);
    if (option !== '--base' || !revision || process.argv.length !== 4) {
      throw new Error('Usage: node scripts/check-comments.ts --base REVISION');
    }
    const root = repositoryRoot('.');
    const commit = git(root, 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).toString().trim();
    const base = git(root, 'merge-base', commit, 'HEAD').toString().trim();
    const errors = violations(root, base);
    for (const error of errors) console.error(error);
    process.exitCode = Number(errors.length > 0);
  } catch (error) {
    console.error('comment check:', error instanceof Error ? error.message : 'Failed to check comments');
    process.exitCode = 2;
  }
}

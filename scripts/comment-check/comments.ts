import { execFileSync } from 'node:child_process';
import { extname } from 'node:path';
import { parse, type Comment } from 'acorn';
import { parser } from 'typescript-eslint';
import { isRecord } from '../repo-starter.ts';

type SourceComment = { line: number; text: string };

export function language(path: string) {
  const extension = extname(path).toLowerCase();
  if (extension === '.py') return 'python';
  if (/^\.(?:[cm]?[jt]s|[jt]sx)$/.test(extension)) return 'ecmascript';
}

function javascript(source: string, extension: string) {
  function collect(sourceType: 'script' | 'module') {
    const comments: Comment[] = [];
    parse(source, {
      sourceType, ecmaVersion: 'latest', allowReturnOutsideFunction: sourceType === 'script',
      locations: true, allowHashBang: true, onComment: comments
    });
    return comments.filter(({ start }) => start !== 0 || !source.startsWith('#!')).map(({ loc, start, end }) => {
      if (!loc) throw new Error('Missing JavaScript comment position');
      return { line: loc.start.line, text: source.slice(start, end) };
    });
  }
  if (extension === '.cjs') return collect('script');
  try {
    return collect('module');
  } catch (error) {
    if (extension === '.mjs') throw error;
    return collect('script');
  }
}

function typescript(source: string, filePath: string): SourceComment[] {
  const parseSource: (text: string, options: object) => { ast: unknown } = parser.parseForESLint;
  const { ast } = parseSource(source, { filePath, comment: true, loc: true, range: true });
  if (!isRecord(ast) || !Array.isArray(ast.comments)) throw new Error('Missing TypeScript comments');
  return ast.comments.map((comment: unknown) => {
    if (!isRecord(comment) || !isRecord(comment.loc) || !isRecord(comment.loc.start) ||
        typeof comment.loc.start.line !== 'number' || !Array.isArray(comment.range) ||
        typeof comment.range[0] !== 'number' || typeof comment.range[1] !== 'number') {
      throw new Error('Missing TypeScript comment position');
    }
    return { line: comment.loc.start.line, text: source.slice(comment.range[0], comment.range[1]) };
  });
}

function python(input: Buffer): SourceComment[] {
  const tokenizer = [
    'import json, sys, tokenize',
    'tokens = tokenize.tokenize(sys.stdin.buffer.readline)',
    'print(json.dumps([dict(line=t.start[0], text=t.string) for t in tokens',
    ' if t.type == tokenize.COMMENT and not (t.start == (1, 0) and t.string.startswith("#!"))]))'
  ].join('\n');
  const data: unknown = JSON.parse(execFileSync('python3', ['-I', '-c', tokenizer], {
    input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: 'pipe'
  }));
  if (!Array.isArray(data) || !data.every((item: unknown): item is SourceComment =>
    isRecord(item) && typeof item.line === 'number' && typeof item.text === 'string')) {
    throw new Error('Invalid Python comment data');
  }
  return data;
}

export function comments(path: string, input: Buffer): SourceComment[] {
  if (language(path) === 'python') return python(input);
  const source = input.toString('utf8').replaceAll('\r\n', '\n');
  const extension = extname(path).toLowerCase();
  return /^\.[cm]?js$/.test(extension) ? javascript(source, extension) : typescript(source, path);
}

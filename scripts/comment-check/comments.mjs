import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { parse } from 'acorn';

const path = process.argv[2];
const source = readFileSync(0, 'utf8');
const modes = extname(path) === '.cjs' ? ['script']
  : extname(path) === '.mjs' ? ['module']
    : ['module', 'script'];

function commentsFor(sourceType) {
  const comments = [];
  parse(source, {
    ecmaVersion: 'latest',
    sourceType,
    allowReturnOutsideFunction: sourceType === 'script',
    locations: true,
    allowHashBang: true,
    onComment(_block, _text, start, end, loc) {
      if (start !== 0 || !source.startsWith('#!')) {
        comments.push([loc.line, source.slice(start, end)]);
      }
    },
  });
  return comments;
}

for (const [index, mode] of modes.entries()) {
  try {
    process.stdout.write(JSON.stringify(commentsFor(mode)));
    break;
  } catch (error) {
    if (index === modes.length - 1) {
      console.error(`${path}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

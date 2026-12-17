import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { completion } from '../src/completion.ts';
import type { Shell } from '../src/cli-options.ts';

const checks: [line: string, expected: RegExp | null, unwanted?: RegExp][] = [
  ['recordings --se', /--search/],
  ['recordings --format ', /\btext\b/, /vtt/],
  ['transcript --format ', /vtt/],
  ['recordings --search ', null, /--/],
  ['setup --vault ', /Vault Example/, /--/],
  ['relocate-files --from ', /Vault Example/, /--/],
  ['completion ', /powershell/],
  ['completion bash ', null, /powershell|fish|zsh/],
  ['help recordings ', null, /announcements|--/],
  ['demo --format ', null, /\btext\b|\bjson\b/]
];

function script(shell: Shell) {
  const prelude = shell === 'zsh' ? `autoload -Uz compinit
compinit -D -i
compadd() { shift; print -rl -- "$@"; }
_files() { [[ $1 == -/ ]] && print 'Vault Example'; }
` : '';
  const commands = checks.map(([args]) => {
    if (shell === 'powershell') return `Write-Output 'BEGIN'
$line = 'myab ${args}'
(TabExpansion2 $line $line.Length).CompletionMatches | ForEach-Object { $_.CompletionText }`;
    if (shell === 'fish') return `echo BEGIN
complete -C 'myab ${args}'`;
    const tokens = args.split(' ');
    const words = `(myab ${tokens.map(token => `'${token}'`).join(' ')})`;
    if (shell === 'zsh') return `echo BEGIN
words=${words}; CURRENT=${tokens.length + 1}; _myab || :`;
    return `echo BEGIN
COMP_WORDS=${words}; COMP_CWORD=${tokens.length}; _myab
printf '%s\\n' "\${COMPREPLY[@]}"`;
  });
  return prelude + completion(shell) + '\n' + commands.join('\n') + '\n';
}

const shells: [shell: Shell, binary: string, ...args: string[]][] = process.platform === 'win32'
  ? [['powershell', 'powershell.exe', '-NoProfile', '-NonInteractive', '-Command']]
  : [['bash', 'bash', '--noprofile', '--norc'], ['zsh', 'zsh', '-f'], ['fish', 'fish', '--no-config'],
    ['powershell', 'pwsh', '-NoProfile', '-NonInteractive', '-Command']];
for (const [shell, binary, ...args] of shells) {
  test(`${shell} native completion respects argument positions, paths and command formats`, t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'myab-complete-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cwd, 'Vault Example'));
    const source = script(shell);
    if (shell === 'powershell') args.push(source);
    else {
      fs.writeFileSync(path.join(cwd, 'probe'), source);
      args.push('probe');
    }
    const result = spawnSync(binary, args, { cwd, encoding: 'utf8', timeout: 60000 });
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return t.skip(`${binary} unavailable`);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stderr, '');
    const answers = result.stdout.split(/BEGIN\r?\n/).slice(1);
    assert.equal(answers.length, checks.length);
    for (const [i, [line, expected, unwanted]] of checks.entries()) {
      if (expected) assert.match(answers[i], expected, line);
      if (unwanted) assert.doesNotMatch(answers[i], unwanted, line);
    }
  });
}

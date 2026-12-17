import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, sep } from 'node:path';

const featureMap = 'docs/feature-map.json';
const configFile = '.repo-starter.json';
const textExtensions = new Set(['.md', '.mdx', '.markdown', '.mdc', '.rst', '.adoc', '.txt']);

export function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

export function repositoryRoot(directory: string) {
  return realpathSync.native(git(directory, 'rev-parse', '--show-toplevel').toString().replace(/\r?\n$/, ''));
}

function trackedPaths(root: string, ...options: string[]) {
  return new Set(git(root, 'ls-files', '-z', ...options).toString().split('\0').filter(Boolean));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withinRoot(root: string, path: string) {
  const target = relative(root, realpathSync.native(path));
  return !isAbsolute(target) && target !== '..' && !target.startsWith(`..${sep}`);
}

function featureErrors(root: string, tracked: Set<string>) {
  const features: unknown = JSON.parse(readFileSync(join(root, featureMap), 'utf8'));
  if (!Array.isArray(features) || !features.length) return [`${featureMap}: expected a non-empty list of features`];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const [index, feature] of features.entries()) {
    if (!isRecord(feature) || typeof feature.id !== 'string' || !feature.id.trim()) {
      errors.push(`${featureMap}: feature ${index + 1} needs a non-empty id`);
      continue;
    }
    const { id } = feature;
    if (seen.has(id)) errors.push(`${featureMap}: duplicate feature id: ${id}`);
    seen.add(id);
    for (const key of ['code', 'tests', 'docs']) {
      const refs = feature[key] === undefined ? [] : feature[key];
      if (!Array.isArray(refs) || (key !== 'docs' && !refs.length) ||
          !refs.every((name): name is string => typeof name === 'string' && !!name.trim())) {
        errors.push(`${featureMap}: ${id}: invalid ${key} references`);
        continue;
      }
      for (const name of refs) {
        const path = join(root, name);
        if (!tracked.has(name) || !statSync(path, { throwIfNoEntry: false })?.isFile() || !withinRoot(root, path)) {
          errors.push(`${featureMap}: ${id}: invalid ${key} path: ${name}`);
        } else if (key !== 'docs' && textExtensions.has(extname(name).toLowerCase())) {
          errors.push(`${featureMap}: ${id}: documentation belongs in docs: ${name}`);
        }
      }
    }
  }
  return errors;
}

function runtimeArtifact(name: string) {
  const parts = name.toLowerCase().split('/');
  const filename = parts.pop() ?? '';
  return (filename !== '.env.example' && /^\.env(?:\.|$)/.test(filename)) ||
    parts.includes('.data') || parts.includes('exports') ||
    /\.(?:sqlite3?|db)(?:[.-]|$)|\.(?:srt|vtt|zst|info\.json)$/.test(filename);
}

function check(directory: string) {
  const root = realpathSync.native(directory);
  if (repositoryRoot(root) !== root) throw new Error(`Expected the repository root: ${root}`);
  const config: unknown = JSON.parse(readFileSync(join(root, configFile), 'utf8'));
  if (!isRecord(config) || config.runtime_data !== true) throw new Error(`${configFile}: runtime_data must be enabled`);
  const tracked = trackedPaths(root);
  const errors = featureErrors(root, tracked);
  if (git(root, 'ls-files', '-u', '-z').length) errors.push('Git index has unresolved merges');
  const ignored = trackedPaths(root, '-ci', '--exclude-per-directory=.gitignore');
  for (const name of tracked) {
    if (ignored.has(name) || runtimeArtifact(name)) {
      errors.push(`${name}: tracked runtime or ignored file`);
      continue;
    }
    const path = join(root, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !withinRoot(root, path)) continue;
    const data = readFileSync(path);
    if (!data.includes(0) && /^(?:<<<<<<<|>>>>>>>) .+/m.test(data.toString('latin1'))) {
      errors.push(`${name}: unresolved conflict marker`);
    }
  }
  for (const error of errors) console.error(error);
  return Number(errors.length > 0);
}

if (import.meta.main) {
  try {
    const [command, directory] = process.argv.slice(2);
    if (command !== 'check' || !directory || process.argv.length !== 4) {
      throw new Error('Usage: node scripts/repo-starter.ts check PATH');
    }
    process.exitCode = check(directory);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Repository check failed');
    process.exitCode = 2;
  }
}

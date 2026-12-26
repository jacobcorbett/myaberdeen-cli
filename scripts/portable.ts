import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

export const root = path.resolve(import.meta.dirname, '..');
export const modules = [
  'api', 'archive-state', 'assessment-reviews', 'browser', 'cli-options', 'cli', 'completion', 'config',
  'content-history', 'course-paths', 'database', 'demo', 'downloads', 'export', 'extract', 'health', 'help',
  'io', 'merge', 'offline-reading', 'ownership', 'panopto-browser', 'panopto-data', 'panopto-download', 'panopto-sync',
  'roster', 'runtime-policy', 'setup', 'sync', 'terminal', 'zip'
];

export function releaseTarget(platform = process.platform, arch = process.arch) {
  if (!((platform === 'darwin' && arch === 'arm64') ||
      ((platform === 'win32' || platform === 'linux') && arch === 'x64'))) {
    throw new Error('Unsupported release platform/architecture.');
  }
  const platformName = { darwin: 'macos', linux: 'linux', win32: 'windows' }[platform];
  const tag = `v${pkg.version}`;
  const name = `myab-${tag}-${platformName}-${arch}`;
  const extension = platform === 'win32' ? 'zip' : 'tar.gz';
  return { tag, platformName, name, archive: path.join(root, 'dist', `${name}.${extension}`) };
}

export const manifest = {
  name: pkg.name, version: pkg.version, private: true, description: pkg.description, type: pkg.type,
  bin: { myab: './src/cli.js' }, engines: pkg.engines, dependencies: pkg.dependencies, license: pkg.license
};

const { devDependencies: _dev, ...rootEntry } = lock.packages[''];
export const runtimePackages = Object.entries(lock.packages)
  .filter(([name, entry]) => name !== '' && !('dev' in entry && entry.dev));
export const runtimeLock = {
  ...lock,
  packages: {
    '': { ...rootEntry, bin: { myab: 'src/cli.js' } },
    ...Object.fromEntries(runtimePackages)
  }
};

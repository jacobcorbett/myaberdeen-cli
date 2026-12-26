import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { Config } from './types.ts';
import { isRecord } from './io.ts';

export const BASE_URL = 'https://abdn.blackboard.com';
export function getConfigPaths(env: NodeJS.ProcessEnv = process.env) {
  const stateDir = expandHome(env.MYAB_STATE_DIR || '~/.local/share/myaberdeen-cli');
  const configPath = expandHome(env.MYAB_CONFIG || path.join(stateDir, 'config.json'));
  return { stateDir, configPath };
}
export class ConfigurationError extends Error {
  readonly configPath: string;
  constructor(message: string, configPath: string) { super(`Configuration error in ${configPath}: ${message}`); this.configPath = configPath; }
}

type Settings = Partial<Pick<Config, 'academicStartYear' | 'freshnessMinutes' | 'deepCheckHours'
  | 'downloadDir' | 'chromePath' | 'pdftotext' | 'profiles' | 'profileCodes' | 'currentProfileOwner' | 'panoptoFolders' | 'courseAliases'
  | 'courseDirectories'>> & { vaultRoot?: string } & Record<string, unknown>;

function validateSettings(settings: unknown, configPath: string): asserts settings is Settings {
  const invalid = (message: string) => new ConfigurationError(message, configPath);
  if (!isRecord(settings)) throw invalid('MyAberdeen configuration must be an object.');
  const owner = settings.currentProfileOwner;
  if (owner !== undefined && (typeof owner !== 'string' || !/^[a-f0-9]{64}$/.test(owner))) throw invalid('Invalid currentProfileOwner. Restore the original settings.');
  if (settings.academicStartYear !== undefined && (typeof settings.academicStartYear !== 'number' || !Number.isInteger(settings.academicStartYear) || settings.academicStartYear < 1900)) throw invalid('academicStartYear must be an integer year.');
  for (const key of ['freshnessMinutes', 'deepCheckHours']) {
    if (settings[key] !== undefined && (typeof settings[key] !== 'number' || !Number.isFinite(settings[key]) || settings[key] < 0)) throw invalid(`${key} must be a non-negative number.`);
  }
  for (const key of ['downloadDir', 'chromePath', 'vaultRoot', 'pdftotext']) {
    const value = settings[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw invalid(`${key} must be a nonempty path.`);
  }
  for (const key of ['profiles', 'profileCodes', 'panoptoFolders', 'courseAliases', 'courseDirectories']) {
    const map = settings[key];
    if (map === undefined) continue;
    if (!isRecord(map)) throw invalid(`${key} must be an object.`);
    for (const value of Object.values(map)) {
      if (key === 'profiles' || key === 'profileCodes' || key === 'panoptoFolders') {
        if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) throw invalid(`${key} entries must be lists of strings.`);
      } else if (typeof value !== 'string') throw invalid(`${key} entries must be strings.`);
    }
  }
}

export function parseSettings(text: string, configPath: string): Settings {
  let settings: unknown;
  try { settings = JSON.parse(text); }
  catch { throw new ConfigurationError('Invalid MyAberdeen configuration JSON; check for trailing commas and missing quotes.', configPath); }
  validateSettings(settings, configPath);
  return settings;
}

export function getConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { stateDir, configPath } = getConfigPaths(env);
  let settings: Settings = {};
  if (fs.existsSync(configPath)) {
    let raw: string;
    try { raw = fs.readFileSync(configPath, 'utf8'); }
    catch { throw new ConfigurationError('Cannot read the MyAberdeen configuration file.', configPath); }
    settings = parseSettings(raw, configPath);
  }
  const profileDir = expandHome(env.MYAB_PROFILE_DIR || path.join(stateDir, 'chrome-profile'));
  const databasePath = expandHome(env.MYAB_DATABASE || path.join(stateDir, 'myaberdeen.sqlite'));
  const configDirectory = path.dirname(configPath);
  const downloadDir = env.MYAB_DOWNLOAD_DIR ? expandHome(env.MYAB_DOWNLOAD_DIR) : expandHome(settings.downloadDir || '~/Documents/MyAberdeen', configDirectory);
  const candidates = chromeCandidates(env);
  const chromePath = env.MYAB_CHROME ? expandHome(env.MYAB_CHROME) : settings.chromePath ? expandHome(settings.chromePath, configDirectory) : candidates.find(p => fs.existsSync(p)) || candidates[0];
  const vault = env.MYAB_VAULT || settings.vaultRoot;
  if (vault !== undefined && !vault.trim()) throw new ConfigurationError('vaultRoot must be a nonempty path.', configPath);
  const vaultRoot = vault ? expandHome(vault, env.MYAB_VAULT ? process.cwd() : configDirectory) : null;
  return { ...settings, stateDir, profileDir, databasePath, downloadDir, chromePath, vaultRoot, configPath, baseUrl: BASE_URL };
}
export function ensurePrivateDirectory(directory: string) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(directory, 0o700); } catch { return; }
}
export function prepareLocalState(config: Pick<Config, 'stateDir' | 'profileDir'>) {
  ensurePrivateDirectory(config.stateDir); ensurePrivateDirectory(config.profileDir);
}
export function expandHome(value: string, base = process.cwd()) {
  if (value === '~') return os.homedir();
  if (/^~[\\/]/.test(value)) return path.join(os.homedir(), value.slice(2));
  return path.resolve(base, value);
}

export function requireVault(config: Partial<Pick<Config, 'vaultRoot'>>) {
  if (!config.vaultRoot) throw new Error('Obsidian integration is optional. Configure vaultRoot with myab setup --vault <path> or set MYAB_VAULT before using merge-vault.');
  const root = path.join(config.vaultRoot, 'Uni');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`University vault directory not found: ${root}. Choose a vault containing a Uni directory.`);
  return root;
}

export function chromeCandidates(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')];
  if (platform === 'win32') return [...new Set([
    env.PROGRAMFILES || 'C:\\Program Files', env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
  ].map(root => path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')))];
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
}

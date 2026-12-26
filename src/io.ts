import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorCode(error: unknown) {
  return isRecord(error) && typeof error.code === 'string' ? error.code : '';
}

function ownerPid(owner: unknown) {
  return isRecord(owner) && typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner.pid : null;
}

export function atomicWrite(target: string, value: string | Uint8Array, { mode = 0o600, exclusive = false, beforePublish }: { mode?: number; exclusive?: boolean; beforePublish?: () => void } = {}) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  try { if (fs.readFileSync(target).equals(body)) return false; }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(target), `.${crypto.randomUUID()}.tmp`);
  let fd: number | undefined, cleanupError: unknown;
  try {
    fd = fs.openSync(temporary, 'wx', mode);
    fs.writeFileSync(fd, body); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    beforePublish?.();
    if (exclusive) fs.linkSync(temporary, target);
    else fs.renameSync(temporary, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    // Record rather than throw here: throwing from finally would replace the original error.
    try { fs.unlinkSync(temporary); } catch (error) { if (errorCode(error) !== 'ENOENT') cleanupError = error; }
  }
  if (cleanupError) throw cleanupError;
  return true;
}
export function hash(value: string | Uint8Array) { return crypto.createHash('sha256').update(value).digest('hex'); }
export function fileMatches(target: string | null | undefined, expectedHash: string | null | undefined) {
  if (!target || !expectedHash) return false;
  try { return hash(fs.readFileSync(target)) === expectedHash; }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(errorCode(error))) return false; throw error; }
}
export function fingerprint(value: unknown) {
  const noise = new Set(['hitCount', 'hasBeenViewedByStudent', 'studentReviewedTimestamp', 'stateCompletion']);
  function normalise(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(normalise);
    if (isRecord(input)) return Object.fromEntries(Object.keys(input).sort().filter(k => !noise.has(k)).map(k => [k, normalise(input[k])]));
    if (typeof input === 'string' && /^https?:\/\//.test(input)) {
      try { const url = new URL(input); for (const key of [...url.searchParams.keys()]) if (/^(x-amz-|signature$|token$|expires$|policy$|key-pair-id$)/i.test(key)) url.searchParams.delete(key); return url.href; } catch { /* Ordinary strings stay unchanged. */ }
    }
    return input;
  }
  return hash(JSON.stringify(normalise(value)));
}
export function safeMessage(error: unknown) {
  return String((isRecord(error) && error.message) || error).replace(/https?:\/\/[^\s)"']+/gi, '[URL redacted]')
    .replace(/(?:authorization|cookie|x-blackboard-xsrf)\s*[:=][^\r\n]*/gi, '[authentication data redacted]');
}
export function throwIfAborted(signal?: AbortSignal) { if (signal?.aborted) throw signal.reason || new Error('Operation cancelled.'); }
export function acquireLock(stateDir: string, name = 'operation.lock') {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = path.join(stateDir, name);
  try { fs.mkdirSync(target, { mode: 0o700 }); }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    // Serialise stale-owner checks so a second recovering process cannot remove
    // the first process's newly acquired lock. An unfinished recovery fails closed.
    const recovery = `${target}.recovery`;
    const busy = () => new Error(`Another MyAberdeen operation holds or is recovering the local archive lock at ${target}. Retry after it finishes. Run myab doctor to inspect the owner; do not remove a lock while a process is active.`);
    try { fs.mkdirSync(recovery, { mode: 0o700 }); }
    catch (e) { if (errorCode(e) === 'EEXIST') throw busy(); throw e; }
    try {
      let owner: unknown;
      try { owner = JSON.parse(fs.readFileSync(path.join(target, 'owner.json'), 'utf8')); } catch { /* A process may still be claiming the lock. */ }
      let live = true;
      const pid = ownerPid(owner);
      if (pid !== null) {
        try { process.kill(pid, 0); } catch (e) { if (errorCode(e) === 'ESRCH') live = false; }
      }
      if (live) throw busy();
      const stale = `${target}.stale-${crypto.randomUUID()}`;
      fs.renameSync(target, stale); fs.rmSync(stale, { recursive: true });
      try { fs.mkdirSync(target, { mode: 0o700 }); }
      catch (e) { if (errorCode(e) === 'EEXIST') throw busy(); throw e; }
    } finally { fs.rmdirSync(recovery); }
  }
  const nonce = crypto.randomUUID();
  fs.writeFileSync(path.join(target, 'owner.json'), JSON.stringify({ pid: process.pid, nonce }), { mode: 0o600 });
  return () => {
    try {
      const owner: unknown = JSON.parse(fs.readFileSync(path.join(target, 'owner.json'), 'utf8'));
      if (isRecord(owner) && owner.nonce === nonce) fs.rmSync(target, { recursive: true });
    }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  };
}

export function lockStatus(stateDir: string) {
  const target = path.join(stateDir, 'operation.lock');
  let owner: unknown = null;
  try { owner = JSON.parse(fs.readFileSync(path.join(target, 'owner.json'), 'utf8')); } catch { /* Missing/malformed ownership stays unknown. */ }
  const pid = ownerPid(owner);
  let ownerAlive = null;
  if (pid !== null) {
    try { process.kill(pid, 0); ownerAlive = true; } catch (error) { ownerAlive = errorCode(error) === 'ESRCH' ? false : null; }
  }
  return { path: target, locked: fs.existsSync(target), recoveryPending: fs.existsSync(`${target}.recovery`), ownerPid: pid, ownerAlive };
}

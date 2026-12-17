import { pathToFileURL } from 'node:url';
import { NODE_MINIMUMS, RELEASE_NODE, assertSupportedRuntime, compareVersions, versionParts } from '../src/runtime-policy.ts';

interface NodeRelease {
  version: string;
  security?: boolean;
  lts?: string | false;
}

function isRelease(value: unknown): value is NodeRelease {
  return typeof value === 'object' && value !== null && 'version' in value && typeof value.version === 'string'
    && (!('security' in value) || typeof value.security === 'boolean')
    && (!('lts' in value) || value.lts === false || typeof value.lts === 'string');
}

function isSchedule(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function auditRuntimePolicy(releases: unknown, schedule: unknown, today = new Date()) {
  if (!Array.isArray(releases) || !releases.length || !releases.every(isRelease) || !isSchedule(schedule)) {
    throw new Error('Invalid official Node release data.');
  }
  const findings: string[] = [], checked = [];
  const securities = releases.filter(r => r.security && versionParts(r.version))
    .sort((a, b) => compareVersions(b.version, a.version));
  const latest = (major: number | undefined) => securities.find(r => versionParts(r.version)?.[0] === major);
  for (const [major, minimum] of Object.entries(NODE_MINIMUMS)) {
    const security = latest(Number(major));
    const support = schedule[`v${major}`];
    if (!security || !isSchedule(support) || typeof support.end !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(support.end) || !Number.isFinite(Date.parse(support.end))) { findings.push(`Missing official security/support data for Node ${major}.`); continue; }
    if (today >= new Date(`${support.end}T00:00:00Z`)) findings.push(`Node ${major} is end-of-life; remove it from the supported range.`);
    if (compareVersions(minimum, security.version) < 0) findings.push(`Node ${major} minimum ${minimum} is below security release ${security.version}; update runtime-policy.ts, package engines, CI, docs and release pin as appropriate.`);
    checked.push({ major: Number(major), minimum, latestSecurity: security.version, endOfLife: support.end });
  }
  const release = releases.find(r => r.version === `v${RELEASE_NODE}`);
  if (!release?.lts) findings.push(`Pinned release runtime ${RELEASE_NODE} is not an official LTS release.`);
  if (release) {
    const security = latest(versionParts(RELEASE_NODE)?.[0]);
    if (security && compareVersions(RELEASE_NODE, security.version) < 0) findings.push(`Bundled runtime ${RELEASE_NODE} is below security release ${security.version}.`);
  }
  return { checked, bundledRuntime: RELEASE_NODE, findings };
}
async function officialJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
  if (!response.ok) throw new Error(`Official Node security data unavailable (HTTP ${response.status}); audit did not pass.`);
  return response.json();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assertSupportedRuntime();
    const [releases, schedule] = await Promise.all([
      officialJson('https://nodejs.org/dist/index.json'),
      officialJson('https://raw.githubusercontent.com/nodejs/Release/main/schedule.json')
    ]);
    const result = auditRuntimePolicy(releases, schedule);
    console.log(JSON.stringify(result, null, 2));
    if (result.findings.length) process.exitCode = 1;
  } catch (error) { console.error(error instanceof Error ? error.message : 'Runtime audit failed.'); process.exitCode = 1; }
}

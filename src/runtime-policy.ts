export const NODE_MINIMUMS = Object.freeze({ 26: '26.15.0' });
export const NODE_RANGE = '>=26.15.0 <27';
export const RELEASE_NODE = '26.15.0';

export function versionParts(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(value));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
export function compareVersions(a: string, b: string) {
  const left = versionParts(a), right = versionParts(b);
  if (!left || !right) throw new Error('Expected stable Node versions in major.minor.patch form.');
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}
export function assertSupportedRuntime(version: string = process.versions.node) {
  const parts = versionParts(version);
  const minimums: Partial<Record<number, string>> = NODE_MINIMUMS;
  const minimum = parts && minimums[parts[0]];
  if (!minimum || compareVersions(version, minimum) < 0) {
    throw new Error(`Unsupported or unpatched Node.js ${version}. Use ${NODE_RANGE}; install the latest security patch for a supported LTS line.`);
  }
}

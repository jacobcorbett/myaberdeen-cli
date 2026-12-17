import assert from 'node:assert/strict';

export function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  return { ...value };
}

export function parseObject(text: string) {
  return object(JSON.parse(text));
}

export function firstObject(text: string) {
  const values: unknown = JSON.parse(text);
  assert.ok(Array.isArray(values) && values.length, 'Expected a non-empty JSON array');
  return object(values[0]);
}

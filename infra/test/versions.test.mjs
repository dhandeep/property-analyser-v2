import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, newestFirst, timestampVersion, VERSION_RE } from '../src/versions.mjs';

test('digit runs compare as numbers', () => {
  assert.deepEqual(newestFirst(['9', '10', '2', '1']), ['10', '9', '2', '1']);
  assert.deepEqual(newestFirst(['v9', 'v10', 'v2']), ['v10', 'v9', 'v2']);
  assert.deepEqual(newestFirst(['1.9', '1.10', '1.2.1', '1.2']), ['1.10', '1.9', '1.2.1', '1.2']);
  assert.deepEqual(newestFirst(['007', '7', '10']), ['10', '7', '007']);
});

test('ISO timestamps order by time', () => {
  assert.deepEqual(newestFirst(['2026-01-05T09:00:00Z', '2026-12-30T18:05:12Z', '2025-12-31T23:59:59Z']),
    ['2026-12-30T18:05:12Z', '2026-01-05T09:00:00Z', '2025-12-31T23:59:59Z']);
});

test('comparison is a consistent total order', () => {
  const vs = ['a', 'a1', 'a10', 'a2', 'b', '1', '01', '10', 'v1.0', 'v1.0.1', '2026-12-30T18:05:12Z'];
  for (const a of vs) for (const b of vs) {
    assert.equal(Math.sign(compareVersions(a, b)) + Math.sign(compareVersions(b, a)), 0, `${a} vs ${b}`);
    if (a !== b) assert.notEqual(compareVersions(a, b), 0, `${a} vs ${b}`);
  }
});

test('ISO timestamps with milliseconds order by time', () => {
  assert.deepEqual(newestFirst(['2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.999Z', '2026-12-28T23:59:59.999Z']),
    ['2026-12-29T00:00:00.999Z', '2026-12-29T00:00:00.000Z', '2026-12-28T23:59:59.999Z']);
});

test('timestampVersion is full ISO-8601 UTC with milliseconds', () => {
  const v = timestampVersion(new Date('2026-12-29T00:00:00.000Z'));
  assert.equal(v, '2026-12-29T00:00:00.000Z');
  assert.match(v, VERSION_RE);
});

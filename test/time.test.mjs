import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isoDay } from '../bin/lib/time.ts';

test('isoDay returns the UTC day when the local day differs', (t) => {
  const previous = process.env.TZ;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  process.env.TZ = 'America/New_York';
  const date = new Date('2025-01-01T00:30:00.000Z');
  assert.equal(date.getDate(), 31);
  assert.equal(isoDay(date), '2025-01-01');
});

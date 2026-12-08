import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets } from '../bin/lib/secrets.ts';

test('findSecrets returns a token kind and start index without its text', () => {
  const token = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key
  const hits = findSecrets(`key: ${token}`);
  assert.ok(!JSON.stringify(hits).includes(token));
  assert.deepEqual(hits, [{ kind: 'aws-access-key', index: 5 }]);
});

test('findSecrets returns the name of a declared value without its text', () => {
  const value = 'made-up-license-value';
  const hits = findSecrets(`license: ${value}`, [['LAB_LICENSE', value]]);
  assert.ok(!JSON.stringify(hits).includes(value));
  assert.deepEqual(hits, [{ kind: 'LAB_LICENSE', index: 9 }]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets } from '../bin/lib/secrets.ts';

test('findSecrets returns a token kind and start index without its text', () => {
  const token = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key
  const hits = findSecrets(`key: ${token}`);
  assert.ok(!JSON.stringify(hits).includes(token));
  assert.deepEqual(hits, [{ kind: 'aws-access-key', index: 5 }]);
});

test('first keeps one hit for each token kind in binary input', () => {
  const body = Buffer.from('é AKIAABCDEFGHIJKLMNOP AKIAQRSTUVWXYZABCDEF xoxb-1234567890');
  assert.deepEqual(findSecrets(body, { first: true }), [
    { kind: 'aws-access-key', index: 3 },
    { kind: 'slack-token', index: 45 },
  ]);
});

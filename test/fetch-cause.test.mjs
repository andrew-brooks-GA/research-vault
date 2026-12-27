import { test } from 'node:test';
import assert from 'node:assert/strict';

test('each failed fetch has the cause of its error or status', async () => {
  const { fetchCause, isTransient } = await import('../bin/lib/fetch-cause.ts');
  const errors = [
    ['FETCH_TIMEOUT', 'timeout', true],
    ['ETIMEDOUT', 'timeout', true],
    ['ECONNRESET', 'connection', true],
    ['ECONNREFUSED', 'connection', true],
    ['EPIPE', 'connection', true],
    ['EAI_AGAIN', 'connection', true],
    ['ENOTFOUND', 'no-such-host', false],
    ['FETCH_REDIRECT', 'redirect', false],
    ['FETCH_BODY_TOO_LARGE', 'body-too-large', false],
    ['UNKNOWN', 'other', false],
    [undefined, 'other', false],
  ];
  for (const [code, cause, transient] of errors) {
    assert.equal(fetchCause({ error: Object.assign(new Error('details'), { code }) }), cause, String(code));
    assert.equal(isTransient(cause), transient, cause);
  }
  const statuses = [
    [408, 'server-busy', true], [429, 'server-busy', true], [502, 'server-busy', true],
    [503, 'server-busy', true], [504, 'server-busy', true], [404, 'not-found', false],
    [410, 'not-found', false], [401, 'not-allowed', false], [403, 'not-allowed', false],
    [400, 'http-error', false], [500, 'http-error', false], [200, undefined], [undefined, undefined],
  ];
  for (const [status, cause, transient] of statuses) {
    assert.equal(fetchCause({ reply: { status } }), cause, String(status));
    if (cause) assert.equal(isTransient(cause), transient, cause);
  }
});

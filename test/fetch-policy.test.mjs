import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFetchPolicy } from '../bin/lib/fetch-policy.ts';

for (const [name, address, code] of [
  ['a user name', 'https://alice@example.org/guide', 'policy-refused'],
  ['a password', 'https://:secret@example.org/guide', 'policy-refused'],
  ['port 8443', 'https://example.org:8443/guide', 'policy-refused'],
  ['http', 'http://example.org/guide', 'policy-refused'],
  ['a private IPv4 literal', 'https://10.0.0.3/guide', 'policy-refused'],
  ['a loopback IPv6 literal', 'https://[::1]/guide', 'policy-refused'],
  ['2049 characters', 'https://example.org/'.padEnd(2049, 'a'), 'policy-refused'],
  ['an invalid address', 'not an address', 'invalid-address'],
]) test(`the fetch policy refuses ${name} with a fixed code`, () => {
  assert.throws(() => checkFetchPolicy(address), { code, message: code });
});

test('the fetch policy refuses a trailing-dot host with a fixed code', () => {
  assert.throws(() => checkFetchPolicy('https://example.org./'), { code: 'policy-refused', message: 'policy-refused' });
});

// An explicit HTTPS port 443 is allowed.
test('the fetch policy allows an explicit port 443', () => {
  assert.equal(checkFetchPolicy('https://example.org:443/guide').href, 'https://example.org/guide');
});

test('the fetch policy allows an ordinary public HTTPS address', () => {
  assert.equal(checkFetchPolicy('https://docs.example.org/guide').hostname, 'docs.example.org');
});

// The limit is 2048 URL characters.
test('the fetch policy measures 2048 Unicode characters as code points', () => {
  const prefix = 'https://example.org/';
  assert.equal(checkFetchPolicy(prefix + '😀'.repeat(2048 - prefix.length)).hostname, 'example.org');
});

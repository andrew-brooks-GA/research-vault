import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify, makeId, isEntryId, entryIdOrNull, normalizeUrl, subjectVersionKey } from '../bin/lib/ids.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';

test('slugify lowercases, kebab-cases, drops stopwords, caps 6 words', () => {
  assert.equal(slugify('The Quick Brown Fox Jumps Over A Lazy Dog'), 'quick-brown-fox-jumps-over-lazy');
});
test('makeId prefixes date', () => {
  assert.equal(makeId('2026-05-27', 'Effective Go'), '2026-05-27-effective-go');
});
// R-57: the hex is the first 8 characters of `printf '%s' <title> | shasum -a 256`, computed outside the code.
test('makeId gives t- and a title hash only when no ASCII word is left', () => {
  assert.equal(makeId('2026-11-24', '日本語のタイトル'), '2026-11-24-t-348774f3');
  assert.equal(makeId('2026-11-24', 'The Of And'), '2026-11-24-t-a6b92725');
  assert.equal(makeId('2026-11-24', 'The Effective Go'), '2026-11-24-effective-go');
});
test('isEntryId accepts a dated slug', () => {
  assert.equal(isEntryId('2026-11-28-some-title'), true);
});

test('isEntryId accepts constructor', () => {
  assert.equal(isEntryId('constructor'), true);
});

test('isEntryId accepts a non-ASCII letter', () => {
  assert.equal(isEntryId('ü'), true);
});

test('isEntryId accepts an id containing a space', () => {
  assert.equal(isEntryId('a b'), true);
});

test('isEntryId refuses the empty string', () => {
  assert.equal(isEntryId(''), false);
});

test('isEntryId refuses a leading slash', () => {
  assert.equal(isEntryId('/ab'), false);
});

test('isEntryId refuses an embedded slash', () => {
  assert.equal(isEntryId('a/b'), false);
});

test('isEntryId refuses a trailing slash', () => {
  assert.equal(isEntryId('ab/'), false);
});

test('isEntryId refuses a backslash', () => {
  assert.equal(isEntryId('a\\b'), false);
});

test('isEntryId refuses NUL', () => {
  assert.equal(isEntryId('a\0b'), false);
});

test('isEntryId refuses the C0 control U+001F', () => {
  assert.equal(isEntryId('a\u001Fb'), false);
});

test('isEntryId refuses DEL', () => {
  assert.equal(isEntryId('a\u007Fb'), false);
});

test('isEntryId refuses the C1 control U+0085', () => {
  assert.equal(isEntryId('a\u0085b'), false);
});

test('isEntryId accepts U+0020 immediately after the C0 range', () => {
  assert.equal(isEntryId('\u0020'), true);
});

test('isEntryId accepts U+00A0 immediately after the C1 range', () => {
  assert.equal(isEntryId('\u00A0'), true);
});

test('isEntryId refuses a single dot', () => {
  assert.equal(isEntryId('.'), false);
});

test('isEntryId refuses two dots', () => {
  assert.equal(isEntryId('..'), false);
});

test('isEntryId refuses a dot-prefixed name', () => {
  assert.equal(isEntryId('.hidden'), false);
});

test('isEntryId accepts an embedded dot', () => {
  assert.equal(isEntryId('a.b'), true);
});

test('isEntryId accepts a trailing dot', () => {
  assert.equal(isEntryId('a.'), true);
});

test('isEntryId refuses a number without throwing', () => {
  assert.equal(isEntryId(42), false);
});

test('isEntryId refuses null without throwing', () => {
  assert.equal(isEntryId(null), false);
});

test('isEntryId refuses undefined without throwing', () => {
  assert.equal(isEntryId(undefined), false);
});

test('isEntryId refuses an array containing a valid id without throwing', () => {
  assert.equal(isEntryId(['2026-11-28-some-title']), false);
});

test('isEntryId refuses a String object without throwing', () => {
  assert.equal(isEntryId(new String('2026-11-28-some-title')), false);
});

test('entryIdOrNull returns an accepted id verbatim and null for refused values', () => {
  assert.equal(entryIdOrNull('a b'), 'a b');
  assert.equal(entryIdOrNull(' 2026-01-01 a '), ' 2026-01-01 a ');
  assert.equal(entryIdOrNull('a/b'), null);
  assert.equal(entryIdOrNull(42), null);
});

test('normalizeUrl strips tracking params, trailing slash, lowercases scheme/host', () => {
  assert.equal(
    normalizeUrl('HTTPS://Go.dev/doc/effective_go/?utm_source=x&ref=y'),
    'https://go.dev/doc/effective_go');
});

test('subjectVersionKey converts a stored version to its string key', () => {
  assert.equal(subjectVersionKey({ name: 'Example', version: 24 }), '24');
});

test('subjectVersionKey returns null for a subject without a version', () => {
  assert.equal(subjectVersionKey({ name: 'Example' }), null);
});

test('subjectVersionKey returns null for an empty version', () => {
  assert.equal(subjectVersionKey({ name: 'Example', version: '' }), null);
});

test('subjectVersionKey returns null when the subject is absent', () => {
  assert.equal(subjectVersionKey(undefined), null);
  assert.equal(subjectVersionKey(null), null);
});

test('sha256 is stable', () => {
  assert.equal(sha256Tagged('abc'), sha256Tagged('abc'));
  assert.notEqual(sha256Tagged('abc'), sha256Tagged('abd'));
});

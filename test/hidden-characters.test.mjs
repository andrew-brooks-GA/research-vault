import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanHiddenCharacters } from '../bin/lib/hidden-characters.ts';

for (const [name, value] of [
  ['control characters', '\0\u0007\u001B\u007F\u0085\u009F'],
  ['bidirectional controls', '\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069'],
]) test(`the cleaner removes ${name}`, () => assert.equal(cleanHiddenCharacters('before' + value + 'after'), 'beforeafter'));

test('the cleaner removes tag characters', () => {
  for (let codePoint = 0xE0000; codePoint <= 0xE007F; codePoint++) {
    assert.equal(cleanHiddenCharacters('before' + String.fromCodePoint(codePoint) + 'after'), 'beforeafter',
      `tag U+${codePoint.toString(16).toUpperCase()}`);
  }
});

for (const [name, value] of [
  ['U+0009', '\t'], ['U+000A', '\n'], ['U+000D', '\r'],
  ['U+200B', '\u200B'], ['U+2060', '\u2060'], ['U+FEFF', '\uFEFF'],
  ['U+206A to U+206F', '\u206A\u206B\u206C\u206D\u206E\u206F'],
  ['U+200C', '\u200C'], ['U+200D', '\u200D'],
  ['BMP variation selectors', '\uFE00\uFE0F'],
  ['supplementary variation selectors', '\u{E0100}\u{E01EF}'],
  ['the England flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
  ['the Scotland flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'],
  ['the Wales flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}'],
]) test(`the cleaner keeps ${name}`, () => assert.equal(cleanHiddenCharacters('before' + value + 'after'), 'before' + value + 'after'));

test('the cleaner removes a lone tag letter after a black flag and keeps the flag', () => {
  assert.equal(cleanHiddenCharacters('one\u{1F3F4}\u{E0067}two'), 'one\u{1F3F4}two');
});

test('the cleaner keeps an ordinary string unchanged', () => {
  assert.equal(cleanHiddenCharacters('The draft naïvely uses 本文.'), 'The draft naïvely uses 本文.');
});

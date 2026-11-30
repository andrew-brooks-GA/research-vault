import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenText } from '../bin/lib/screen.ts';

// S-11: each input with the line it must become; expected values are written out, never computed.
const rows = (list) => { for (const [input, max, want] of list) assert.equal(screenText(input, max), want, JSON.stringify(input)); };

test('screenText makes a value one line: each line break becomes a space', () => rows([
  ['a\nb\rc\u0085d\u2028e\u2029f', undefined, 'a b c d e f'],
  ['tab\there\vand\ffeed', undefined, 'tab here and feed'],
]));

// One row per class of invisible character; the visible text around each must survive unchanged.
test('screenText removes controls and invisible format characters', () => rows([
  ['bell\u0007 nul\u0000 esc\u001b[31m del\u007f c1\u009b.', undefined, 'bell nul esc[31m del c1.'],
  ['zero\u200bwidth\u200c\u200d join\u2060 bom\ufeff.', undefined, 'zerowidth join bom.'],
  ['bidi\u200e\u200f \u202aa\u202bb\u202cc\u202dd\u202ee \u2066f\u2067g\u2068h\u2069i \u061cj', undefined, 'bidi abcde fghi j'],
  // tag characters spelling "ignore" after a visible title, with the tag begin and cancel marks
  ['Title\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}', undefined, 'Title'],
  ['var\ufe0fiation\ufe00 sel\u{E0100}ector', undefined, 'variation selector'],
  ['inter\ufff9base\ufffaannotation\ufffblinear', undefined, 'interbaseannotationlinear'],
  ['han\u115fgul\u1160 fil\u3164ler\uffa0s', undefined, 'hangul fillers'],
  ['soft\u00adhyphen cgj\u034f mvs\u180e khmer\u17b4\u17b5 math\u2061\u2062\u2063\u2064 deprecated\u206a\u206f', undefined, 'softhyphen cgj mvs khmer math deprecated'],
  ['music\u{1D173}\u{1D17A} hiero\u{13430}\u{1343F}glyph', undefined, 'music hieroglyph'],
]));

test('screenText keeps accented letters, CJK, emoji, dashes and curly quotes', () => rows([
  ['caf\u00e9 \u4e2d\u6587 \u{1F600} a\u2013b\u2014c \u2018x\u2019 \u201cy\u201d', undefined, 'caf\u00e9 \u4e2d\u6587 \u{1F600} a\u2013b\u2014c \u2018x\u2019 \u201cy\u201d'],
]));

test('screenText collapses runs of spaces and trims the value', () => rows([
  ['  many    spaces \n\n  here  ', undefined, 'many spaces here'],
  [42, undefined, '42'],
]));

test('screenText cuts a value longer than the limit by code points and ends it with the mark', () => rows([
  ['abcdefghij', 10, 'abcdefghij'],
  ['abcdefghijk', 10, 'abcdefghi\u2026'],
  ['abcd efghijk', 6, 'abcd\u2026'],
  ['x'.repeat(301), undefined, `${'x'.repeat(299)}\u2026`],
  ['\u{1F600}\u{1F600}\u{1F600}\u{1F600}', 3, '\u{1F600}\u{1F600}\u2026'],
]));

for (const [description, value] of [
  ['a map with a non-callable toString', { toString: 1 }],
  ['a map with no prototype', Object.create(null)],
  ['a map with a throwing toString', { toString() { throw new Error('cannot coerce'); } }],
]) {
  test(`screenText screens the unreadable value label for ${description}`, () => {
    assert.equal(screenText(value), '(unreadable value)');
    assert.equal(screenText(value, 5), '(unr\u2026');
  });
}

test('screenText keeps the descriptive text of a Symbol', () => {
  assert.equal(screenText(Symbol('s')), 'Symbol(s)');
});

for (const [description, input, want] of [
  ['a lone high surrogate', 'A\udb40B', 'A\ufffdB'],
  ['a lone low surrogate', 'A\udc01B', 'A\ufffdB'],
  ['surrogates separated by NUL', 'A\udb40\u0000\udc01B', 'A\ufffd\ufffdB'],
  ['surrogates separated by a zero-width space', 'A\udb40\u200b\udc01B', 'A\ufffd\ufffdB'],
  ['nested surrogates separated by hidden characters', 'A\udb40\u0000\udb40\u200b\udc01\ufeff\udc49B', 'A\ufffd\ufffd\ufffd\ufffdB'],
  ['two separated surrogate pairs parsed from JSON', JSON.parse('"A\\udb40\\u0000\\udc01B\\udb40\\ufeff\\udc49C"'), 'A\ufffd\ufffdB\ufffd\ufffdC'],
]) {
  test('screenText replaces ' + description + ' with replacement characters', () => {
    assert.equal(screenText(input), want);
  });
}

test('screenText repairs lone surrogates in a Symbol description', () => {
  assert.equal(screenText(Symbol('A\udb40\u0000\udc01B')), 'Symbol(A\ufffd\ufffdB)');
});

test('screenText repairs lone surrogates in a String object', () => {
  assert.equal(screenText(new String('A\udb40\u0000\udc01B')), 'A\ufffd\ufffdB');
});

test('screenText repairs lone surrogates returned by a map toString method', () => {
  assert.equal(screenText({ toString() { return 'A\udb40\u0000\udc01B'; } }), 'A\ufffd\ufffdB');
});

const pieces = ['\udb40', '\udc01', '\u0000', '\u200b', '\ufeff', '\u034f', '\n', '\t', ' ', 'x', '\u{e0001}'];
const searchInputs = new Set();
let inputs = [''];
for (let length = 1; length <= 4; length++) {
  inputs = inputs.flatMap(prefix => pieces.map(piece => prefix + piece));
  for (const input of inputs) searchInputs.add(input);
}
searchInputs.add(['\udb40', '\u0000', '\udb40', '\u200b', '\udc01', '\ufeff', '\udc01'].join(''));

function searchScreenResults(check) {
  for (const input of searchInputs) {
    for (let max = 0; max <= 8; max++) {
      const result = screenText(input, max);
      check(result, max, JSON.stringify({ input, max, result }));
    }
  }
}

test('screenText leaves no breaks or hidden characters in generated results', () => {
  const breaks = /[\t\n\v\f\r\u0085\u2028\u2029]/u;
  const hidden = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
  searchScreenResults((result, max, example) => {
    assert.ok(!breaks.test(result) && !hidden.test(result), example);
  });
});

test('screenText makes every generated result well formed', () => {
  searchScreenResults((result, max, example) => {
    assert.ok(result.isWellFormed(), example);
  });
});

test('screenText preserves generated results on a second pass at the same limit or at nine', () => {
  searchScreenResults((result, max, example) => {
    // Nine exceeds every result length. A first limit of zero can leave a result that
    // a small positive limit would cut, so an arbitrary larger limit is insufficient.
    for (const limit of [max, 9]) {
      assert.equal(screenText(result, limit), result, `${example} at second limit ${limit}`);
    }
  });
});

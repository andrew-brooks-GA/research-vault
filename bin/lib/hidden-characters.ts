import { HEX_RADIX } from './units.ts';

const FLAG = '\u{1F3F4}';
const SUBDIVISIONS = ['gbeng', 'gbsct', 'gbwls'];
const TAG_BASE = 0xe0000;
const END_TAG = '\u{E007F}';
const FLAGS = SUBDIVISIONS.map(name => FLAG + [...name].map(letter => String.fromCodePoint(TAG_BASE + letter.charCodeAt(0))).join('') + END_TAG);
const HIDDEN = new RegExp([
  ...FLAGS,
  '[\\p{Cc}\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069\\u{E0000}-\\u{E007F}]',
].join('|'), 'gu');
const LAYOUT = new Set(['\t', '\n', '\r']);

// The text with each of these characters written out, as \u{1b}, for a record of what was run or printed. A carriage
// return is written out too.
export function showHiddenCharacters(text: string): string {
  return text.replace(HIDDEN, character => character !== '\r' && (LAYOUT.has(character) || FLAGS.includes(character)) ? character : `\\u{${character.codePointAt(0)?.toString(HEX_RADIX)}}`);
}

export function cleanHiddenCharacters(text: string): string {
  return text.replace(HIDDEN, character => LAYOUT.has(character) || FLAGS.includes(character) ? character : '');
}

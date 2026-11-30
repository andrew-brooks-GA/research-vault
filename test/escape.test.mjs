import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, escapeRegExp, markdownListText, markdownText } from '../bin/lib/escape.ts';

test('escapeRegExp escapes every regex metacharacter in the class', () => {
  assert.equal(escapeRegExp('x.*+?^${}()|[]\\z'), 'x\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\z');
});

test('escapes an ampersand', () => {
  assert.equal(escapeHtml('&'), '&amp;');
});

test('escapes a less-than sign', () => {
  assert.equal(escapeHtml('<'), '&lt;');
});

test('escapes a greater-than sign', () => {
  assert.equal(escapeHtml('>'), '&gt;');
});

test('escapes a double quote', () => {
  assert.equal(escapeHtml('"'), '&quot;');
});

// A later task will deliberately add apostrophe escaping.
test('leaves an apostrophe unchanged', () => {
  assert.equal(escapeHtml("'"), "'");
});

test('escapes an existing HTML entity again', () => {
  assert.equal(escapeHtml('&lt;'), '&amp;lt;');
});

test('leaves plain text unchanged', () => {
  assert.equal(escapeHtml('Plain text!'), 'Plain text!');
});

test('escapeHtml escapes every occurrence in a string', () => {
  assert.equal(escapeHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
});

test('markdownText preserves a plain title', () => {
  assert.equal(markdownText('Café notes - version 1.2: A & B'), 'Café notes - version 1.2: A & B');
});

for (const [name, input, expected] of [
  ['a backslash', '\\', '\\\\'],
  ['a backtick', '`', '\\`'],
  ['an opening bracket', '[', '\\['],
  ['a closing bracket', ']', '\\]'],
  ['an opening parenthesis', '(', '\\('],
  ['a closing parenthesis', ')', '\\)'],
  ['an exclamation mark', '!', '\\!'],
  ['a less-than sign', '<', '\\<'],
  ['a greater-than sign', '>', '\\>'],
  ['a pipe', '|', '\\|'],
  ['a hash', '#', '\\#'],
]) {
  test(`markdownText escapes ${name}`, () => {
    assert.equal(markdownText(input), expected);
  });
}

test('markdownText escapes an image and a wikilink in a title', () => {
  assert.equal(markdownText('![x](https://h/p.png) [[other]]'), String.raw`\!\[x\]\(https://h/p.png\) \[\[other\]\]`);
});

test('markdownText escapes a backslash before a bracket without consuming the bracket escape', () => {
  assert.equal(markdownText(String.raw`\[x]`), String.raw`\\\[x\]`);
});

for (const [name, input] of [
  ['an LF', 'one\ntwo'],
  ['a CRLF', 'one\r\ntwo'],
  ['a U+2028 line separator', 'one\u2028two'],
  ['a tab', 'one\ttwo'],
  ['a run of mixed controls', 'one\u0000\u001f\u007f\u0085\u009f\u2029two'],
]) {
  test(`markdownText replaces ${name} with one space`, () => {
    assert.equal(markdownText(input), 'one two');
  });
}

test('markdownText preserves emphasis characters', () => {
  assert.equal(markdownText('a_b*c'), 'a_b*c');
});

for (const [name, input, expected] of [
  ['percent sign', '%%hidden%%', '\\%\\%hidden\\%\\%'],
  ['tilde', '~~struck~~', '\\~\\~struck\\~\\~'],
  ['equals sign', '==highlight==', '\\=\\=highlight\\=\\='],
  ['dollar sign', '$math$', '\\$math\\$'],
]) {
  test(`markdownText escapes the ${name} in an Obsidian delimiter`, () => {
    assert.equal(markdownText(input), expected);
  });
}

for (const [input, expected] of [
  ['***', String.raw`\***`],
  ['___', String.raw`\___`],
  ['____', String.raw`\____`],
  ['* * *', String.raw`\* * *`],
  ['_ _ _', String.raw`\_ _ _`],
  ['- - -', String.raw`\- - -`],
]) {
  test(`markdownListText escapes a thematic break written as ${JSON.stringify(input)}`, () => {
    assert.equal(markdownListText(input), expected);
  });
}

for (const input of ['*proof*', '__init__.py', '--flag', '__']) {
  test(`markdownListText preserves ${JSON.stringify(input)} as written`, () => {
    assert.equal(markdownListText(input), input);
  });
}

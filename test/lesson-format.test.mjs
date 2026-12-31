import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LESSON_ID_RE, RECORD_ID_RE, attrOf, blockSpans, imgAttr, lessonIdOf, lessonNumberOf, openingTags, readPath, uniq } from '../bin/lib/lesson-format.ts';

test('lesson file names yield the extensionless id and four-digit number', () => {
  assert.equal(lessonIdOf('0042-fx-returns.html'), '0042-fx-returns');
  assert.equal(lessonNumberOf('0042-fx-returns'), '0042');
  assert.equal(lessonNumberOf('0042-fx-returns.html'), '0042');
});

test('openingTags reads the real body after a commented body tag', () => {
  assert.equal(bodyTool('<!-- <body> --><body data-tool="tool">'), 'tool');
});

test('openingTags reads a body attribute when the next tag supplies the closing angle bracket', () => {
  assert.equal(bodyTool('<body data-tool="tool"\n<p>Text</p>'), 'tool');
});

test('openingTags reads the body after an abruptly closed empty comment', () => {
  assert.equal(bodyTool('<!--><body data-tool="tool">'), 'tool');
  assert.equal(bodyTool('<!---><body data-tool="tool">'), 'tool');
});

test('openingTags reads an attribute immediately after a slash separator', () => {
  assert.equal(bodyTool('<body/data-tool="tool">'), 'tool');
  assert.equal(bodyTool('<body class="a"/data-tool="tool">'), 'tool');
});

test('openingTags reads an attribute after a stray quote in an attribute name', () => {
  assert.equal(bodyTool('<body class="a""  data-tool="tool">'), 'tool');
});

test('openingTags keeps an apostrophe in an unquoted value', () => {
  assert.equal(bodyTool("<body data-tool=\"tool\" t=it's>"), 'tool');
});

test('openingTags reads the body after the first angle bracket of HTML CDATA syntax', () => {
  assert.equal(bodyTool('<![CDATA[example ><body data-tool="tool">'), 'tool');
});

test('openingTags keeps earlier attributes when a quoted value closes beyond an angle bracket', () => {
  const html = `<body data-tool="tool" title="unfinished>later" t=it's>`;
  assert.equal(bodyTool(html), 'tool');
  assert.equal(attrOf([...openingTags(html)][0].attrs, 'title'), 'unfinished>later');
});

test('openingTags skips a body in a comment even after an angle bracket in the comment', () => {
  assert.equal(bodyTool('<!-- example > <body data-tool="concept"> --><body data-tool="tool">'), 'tool');
});

test('openingTags skips a body in a template', () => {
  assert.equal(bodyTool('<template><body data-tool="concept"></template><body data-tool="tool">'), 'tool');
});

for (const tag of ['script', 'style', 'textarea', 'title', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript']) {
  test(`openingTags skips a body in ${tag} text`, () => {
    assert.equal(bodyTool(`<${tag}><body data-tool="concept"></${tag}><body data-tool="tool">`), 'tool');
  });
}

test('openingTags skips a body in plaintext', () => {
  assert.equal(bodyTool('<plaintext><body data-tool="concept">'), null);
});

const bodyTool = (html) => {
  const body = [...openingTags(html)].find(({ name }) => name === 'body');
  return body ? attrOf(body.attrs, 'data-tool') : null;
};

function pathFixture(t, text) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-lesson-format-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'PATH.md'), text);
  return dir;
}

test('lesson and record id patterns accept and refuse the same ids', () => {
  const cases = [
    ['0001-fx-returns6', true],
    ['fx-returns6', false],
    ['0001-6fx', false],
    ['0001-fx-Returns', false],
    ['0001-Fx-returns', false],
    ['0001-fx.returns', false],
    ['00001-fx', false],
    ['', false],
  ];
  for (const [id, expected] of cases) {
    assert.equal(LESSON_ID_RE.test(id), expected, `lesson id ${JSON.stringify(id)}`);
    assert.equal(RECORD_ID_RE.test(id), expected, `record id ${JSON.stringify(id)}`);
  }
});

test('uniq keeps the first occurrence order', () => {
  assert.deepEqual(uniq(['b', 'a', 'b']), ['b', 'a']);
});

test('blockSpans uses the outer closing tag when the same tag is nested', () => {
  const [block] = blockSpans('<div data-block="fact"><div>inner</div> tail</div>');
  assert.deepEqual({ html: block.html, end: block.end }, { html: '<div>inner</div> tail', end: 44 });
});

test('blockSpans extends an unclosed block to the end of the document', () => {
  const [block] = blockSpans('<div data-block="fact">tail');
  assert.deepEqual({ html: block.html, end: block.end }, { html: 'tail', end: 27 });
});

test('readPath ignores the retired lesson field', (t) => {
  const dir = pathFixture(t, '1. Inspect results | Terms: output | TOOL: fxctl | After: floor | Lesson: 0001-Inspect\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: ['output'], tool: 'fxctl', after: ['floor'] },
  ]);
});

test('readPath lowercases each terms value', (t) => {
  const dir = pathFixture(t, '1. Inspect results | terms: Output, EXIT STATUS\n');
  assert.deepEqual(readPath(dir)[0].terms, ['output', 'exit status']);
});

test('readPath lowercases the tool value', (t) => {
  const dir = pathFixture(t, '1. Inspect results | tool: FxCTL\n');
  assert.equal(readPath(dir)[0].tool, 'fxctl');
});

test('readPath lowercases after values', (t) => {
  const dir = pathFixture(t, '1. Inspect results | after: FLOOR\n');
  assert.deepEqual(readPath(dir)[0].after, ['floor']);
});

test('readPath treats CRLF as a line ending, including across an untitled line', (t) => {
  const dir = pathFixture(t, '1. Inspect results | terms: output\r\n2. \r\n3. Check status | lesson: 0003-status\r\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: ['output'], tool: null, after: [] },
    { n: 3, title: 'Check status', terms: [], tool: null, after: [] },
  ]);
});

test('attrOf reads a double-quoted value', () => {
  assert.equal(attrOf(' data-lab="one two"', 'data-lab'), 'one two');
});

test('attrOf reads a single-quoted value', () => {
  assert.equal(attrOf(" data-lab='one two'", 'data-lab'), 'one two');
});

test('attrOf reads an unquoted value', () => {
  assert.equal(attrOf(' data-lab=demo class=card', 'data-lab'), 'demo');
});

test('attrOf returns an empty string for a bare attribute', () => {
  assert.equal(attrOf(' hidden class=card', 'hidden'), '');
});

test('attrOf returns null for an absent attribute', () => {
  assert.equal(attrOf(' class=card', 'data-lab'), null);
});

test('attrOf skips a name found only inside another attribute value', () => {
  assert.equal(attrOf(' title=" data-lab=demo" class=card', 'data-lab'), null);
});

test('attrOf returns the first value for a repeated name', () => {
  assert.equal(attrOf(' data-lab="first" data-lab="second"', 'data-lab'), 'first');
});

test('attrOf matches a mixed-case attribute name with a lowercase lookup', () => {
  assert.equal(attrOf(' DaTa-LaB="demo"', 'data-lab'), 'demo');
});

test('imgAttr matches an uppercase attribute name with a lowercase lookup', () => {
  assert.equal(imgAttr(' SRC="x.png"', 'src'), 'x.png');
});

test('blockSpans preserves the opening tag attributes', () => {
  const [block] = blockSpans('<section id="claim" data-block="fact" class="card">text</section>');
  assert.equal(block.attrs, ' id="claim" data-block="fact" class="card"');
});

test('readPath fills in defaults for a line without fields', (t) => {
  const dir = pathFixture(t, '1. Inspect results\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: [], tool: null, after: [] },
  ]);
});

test('readPath clears an earlier tool field when the next tool value is empty', (t) => {
  const dir = pathFixture(t, '1. Inspect results | tool: fxctl | tool:\n');
  assert.equal(readPath(dir)[0].tool, null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LESSON_ID_RE, RECORD_ID_RE, attrOf, blockSpans, extractCites, imgAttr, lessonBodyAttr, lessonIdOf, lessonItems, lessonNumberOf, lessonShape, parseQuiz, readPath, uniq } from '../bin/lib/lesson-format.ts';

test('lesson file names yield the extensionless id and four-digit number', () => {
  assert.equal(lessonIdOf('0042-fx-returns.html'), '0042-fx-returns');
  assert.equal(lessonNumberOf('0042-fx-returns'), '0042');
  assert.equal(lessonNumberOf('0042-fx-returns.html'), '0042');
});

test('lessonShape returns null without a body tag', () => {
  assert.equal(lessonShape('<div data-shape="concept"></div>'), null);
});

test('lessonShape returns null when the body has no data-shape attribute', () => {
  assert.equal(lessonShape('<body class="lesson"></body>'), null);
});

test('lessonShape preserves an empty data-shape attribute', () => {
  assert.equal(lessonShape('<body data-shape=""></body>'), '');
});

test('lessonShape trims and lowercases a data-shape value', () => {
  assert.equal(lessonShape('<body data-shape="  DiAgNoSe  "></body>'), 'diagnose');
});

test('lessonShape reads the real body after a commented body tag', () => {
  assert.equal(lessonShape('<!-- <body> --><body data-shape="tool">'), 'tool');
});

test('lessonShape reads a body attribute when the next tag supplies the closing angle bracket', () => {
  assert.equal(lessonShape('<body data-shape="tool"\n<p>Text</p>'), 'tool');
});

test('lessonShape reads the body after an abruptly closed empty comment', () => {
  assert.equal(lessonShape('<!--><body data-shape="tool">'), 'tool');
  assert.equal(lessonShape('<!---><body data-shape="tool">'), 'tool');
});

test('lessonShape reads an attribute immediately after a slash separator', () => {
  assert.equal(lessonShape('<body/data-shape="tool">'), 'tool');
  assert.equal(lessonShape('<body class="a"/data-shape="tool">'), 'tool');
});

test('lessonShape reads an attribute after a stray quote in an attribute name', () => {
  assert.equal(lessonShape('<body class="a""  data-shape="tool">'), 'tool');
});

test('lessonShape keeps an apostrophe in an unquoted value', () => {
  assert.equal(lessonShape("<body data-shape=\"tool\" t=it's>"), 'tool');
});

test('lessonShape reads the body after the first angle bracket of HTML CDATA syntax', () => {
  assert.equal(lessonShape('<![CDATA[example ><body data-shape="tool">'), 'tool');
});

test('lessonShape keeps earlier attributes when a quoted value closes beyond an angle bracket', () => {
  const html = `<body data-shape="tool" title="unfinished>later" t=it's>`;
  assert.equal(lessonShape(html), 'tool');
  assert.equal(lessonBodyAttr(html, 'title'), 'unfinished>later');
});

test('lessonBodyAttr reads the second body when the first lacks the attribute', () => {
  assert.equal(lessonBodyAttr('<body class="lesson"><body data-teaches="fxctl">', 'data-teaches'), 'fxctl');
});

test('lessonShape skips a body in a comment even after an angle bracket in the comment', () => {
  assert.equal(lessonShape('<!-- example > <body data-shape="concept"> --><body data-shape="tool">'), 'tool');
});

test('lessonShape skips a body in a template', () => {
  assert.equal(lessonShape('<template><body data-shape="concept"></template><body data-shape="tool">'), 'tool');
});

for (const tag of ['script', 'style', 'textarea', 'title', 'iframe', 'xmp', 'noembed', 'noframes', 'noscript']) {
  test(`lessonShape skips a body in ${tag} text`, () => {
    assert.equal(lessonShape(`<${tag}><body data-shape="concept"></${tag}><body data-shape="tool">`), 'tool');
  });
}

test('lessonShape skips a body in plaintext', () => {
  assert.equal(lessonShape('<plaintext><body data-shape="concept">'), null);
});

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

test('lessonItems ignores a loose quiz when there is a predict block and no quiz block', () => {
  const html = `<script type="application/json" data-quiz>{"items":[{"options":["Loose"]}]}</script>
<section data-block="predict">
  <script type="application/json" data-quiz>{"items":[{"options":["Prediction"]}]}</script>
</section>`;
  assert.deepEqual(lessonItems(html), { items: [{ options: ['Prediction'] }] });
});

// Stage D, P11: the server's reader keeps a quiz item's tests key and reads nothing from it.
test('lessonItems takes a quiz item with a tests key', () => {
  const html = '<section data-block="quiz"><script type="application/json" data-quiz>{"items":[{"options":["One"],"tests":"fact:0"}]}</script></section>';
  assert.deepEqual(lessonItems(html), { items: [{ options: ['One'], tests: 'fact:0' }] });
});

test('readPath matches field names case-insensitively and preserves the lesson value as written', (t) => {
  const dir = pathFixture(t, '1. Inspect results | Terms: output | TOOL: fxctl | After: floor | Lesson: 0001-Inspect\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: ['output'], tool: 'fxctl', after: ['floor'], lesson: '0001-Inspect' },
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

test('readPath treats CRLF as a line ending, including on an untitled draft line', (t) => {
  const dir = pathFixture(t, '1. Inspect results | terms: output\r\n2. \r\n3. Check status | lesson: 0003-status\r\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: ['output'], tool: null, after: [], lesson: null },
    { n: 3, title: 'Check status', terms: [], tool: null, after: [], lesson: '0003-status' },
  ]);
});

// Stage D, P7: the success lines a path line serves; a line without the field reads as before.
test('readPath reads the serves field as a list of values', (t) => {
  const dir = pathFixture(t, '1. Inspect results | serves: 1, 3\n2. Check status\n');
  assert.deepEqual(readPath(dir).map(({ serves }) => serves), [['1', '3'], undefined]);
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

test('parseQuiz ignores a data-quiz marker in the script body', () => {
  const html = '<script type="application/json">{"items":[],"label":"data-quiz"}</script>';
  assert.deepEqual(parseQuiz(html), { error: 'no quiz data block' });
});

test('parseQuiz includes the JSON parser message for an empty script', () => {
  const html = '<script type="application/json" data-quiz></script>';
  assert.match(parseQuiz(html).error, /^quiz JSON does not parse: ./s);
});

test('extractCites returns attribute values including an empty citation', () => {
  assert.deepEqual(extractCites('<a data-cite="source"></a><a data-cite=\'\'></a>'), ['source', '']);
});

test('blockSpans preserves the opening tag attributes', () => {
  const [block] = blockSpans('<section id="claim" data-block="fact" class="card">text</section>');
  assert.equal(block.attrs, ' id="claim" data-block="fact" class="card"');
});

test('parseQuiz reports a missing items array for a null quiz', () => {
  const html = '<script type="application/json" data-quiz>null</script>';
  assert.deepEqual(parseQuiz(html), { error: 'quiz JSON has no items array' });
});

test('parseQuiz reports a missing items array for numeric items', () => {
  const html = '<script type="application/json" data-quiz>{"items":5}</script>';
  assert.deepEqual(parseQuiz(html), { error: 'quiz JSON has no items array' });
});

test('parseQuiz reports the first invalid item index when that item is null', () => {
  const html = '<script type="application/json" data-quiz>{"items":[{"options":[]},null,{}]}</script>';
  assert.deepEqual(parseQuiz(html), { error: 'quiz item 1 has no options array' });
});

test('parseQuiz reports a missing options array for numeric options', () => {
  const html = '<script type="application/json" data-quiz>{"items":[{"options":5}]}</script>';
  assert.deepEqual(parseQuiz(html), { error: 'quiz item 0 has no options array' });
});

test('lessonItems puts predict items before quiz items even when quiz appears first', () => {
  const html = `<section data-block="quiz">
  <script type="application/json" data-quiz>{"items":[{"options":["Quiz"]}]}</script>
</section>
<section data-block="predict">
  <script type="application/json" data-quiz>{"items":[{"options":["Prediction"]}]}</script>
</section>`;
  assert.deepEqual(lessonItems(html), { items: [{ options: ['Prediction'] }, { options: ['Quiz'] }] });
});

test('lessonItems returns the predict error when both parts fail to parse', () => {
  const html = `<section data-block="predict">
  <script type="application/json" data-quiz>{"items":5}</script>
</section>
<section data-block="quiz">
  <script type="application/json" data-quiz>{"items":[null]}</script>
</section>`;
  assert.deepEqual(lessonItems(html), { error: 'quiz JSON has no items array' });
});

test('readPath fills in defaults for a line without fields', (t) => {
  const dir = pathFixture(t, '1. Inspect results\n');
  assert.deepEqual(readPath(dir), [
    { n: 1, title: 'Inspect results', terms: [], tool: null, after: [], lesson: null },
  ]);
});

test('readPath clears an earlier tool field when the next tool value is empty', (t) => {
  const dir = pathFixture(t, '1. Inspect results | tool: fxctl | tool:\n');
  assert.equal(readPath(dir)[0].tool, null);
});

test('format 2 parses segment-scoped blocks without changing parseBlocks first-wins', async () => {
  const { parseSegments, parseBlocks } = await import('../bin/lib/lesson-format.ts');
  const html = '<body data-lesson-format="2" data-asset-bundle="teach-2"><section data-segment id="s-one"><h2>One</h2><div data-block="model">first</div></section><section data-segment id="s-two"><h2>Two</h2><div data-block="model">second</div></section></body>';
  assert.deepEqual(parseSegments(html).map(segment => [segment.id, segment.heading, segment.blocks.get('model').html]), [
    ['s-one', 'One', 'first'], ['s-two', 'Two', 'second'],
  ]);
  assert.equal(parseBlocks(html).get('model').html, 'first');
});

test('format 2 lessonItems reads identities and roles from every segment in page order', () => {
  const item = (id, role) => ({ id, role, tests: 't-rule', options: ['one'] });
  const block = (name, items) => `<div data-block="${name}"><script type="application/json" data-quiz>${JSON.stringify({ items })}</script></div>`;
  const html = '<body data-lesson-format="2" data-asset-bundle="teach-2">' +
    '<section data-segment id="s-one">' + block('predict', [item('q-open', 'opening')]) + block('quiz', [item('q-one', 'retrieval')]) + '</section>' +
    '<section data-segment id="s-two">' + block('quiz', [item('q-final', 'final')]) + '</section></body>';
  assert.deepEqual(lessonItems(html), { items: [item('q-open', 'opening'), item('q-one', 'retrieval'), item('q-final', 'final')] });
});

test('format 2 quiz parsing ignores scripts in comments and reads the real question', () => {
  const html = '<body data-lesson-format="2" data-asset-bundle="teach-2"><!-- <script type="application/json" data-quiz>{"items":[{"options":["fake"]}]}</script> --><script type="application/json" data-quiz>{"items":[{"id":"q-real","role":"final","tests":"t-rule","options":["real"]}]}</script></body>';
  assert.deepEqual(parseQuiz(html), { items: [{ id: 'q-real', role: 'final', tests: 't-rule', options: ['real'] }] });
});

test('path procedure identities preserve explicit none and shared procedure ids', t => {
  const ws = mkdtempSync(join(tmpdir(), 'rv-procedures-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, 'PATH.md'), '1. Save | procedures: save-v1, check-v1\n2. Explain | procedures: none\n3. Old\n');
  assert.deepEqual(readPath(ws).map(line => line.procedures), [['save-v1', 'check-v1'], ['none'], undefined]);
});

test('commandElements reads only marked code and preserves decoded multiline command text', async () => {
  const { commandElements } = await import('../bin/lib/lesson-format.ts');
  assert.equal(typeof commandElements, 'function');
  const html = '<pre data-transcript>$ ignored</pre><!-- <code data-command>ignored</code> -->' +
    '<pre><code id="c-run" data-command aria-describedby="e-run">cat &lt;&lt;EOF\n  a &amp; b\nEOF</code></pre>' +
    '<p id="e-run" data-expect="c-run">a &amp; b</p><code id="c-blank" data-command="incomplete">tool ____</code>';
  assert.deepEqual(commandElements(html).map(({ id, text, incomplete }) => ({ id, text, incomplete })), [
    { id: 'c-run', text: 'cat <<EOF\n  a & b\nEOF', incomplete: false },
    { id: 'c-blank', text: 'tool ____', incomplete: true },
  ]);
});

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { tmpVault } from './helpers.mjs';
import { cutDraft } from '../bin/lib/gate-format.ts';
import { markdownProvider, mdUnits } from '../bin/lib/gate-markdown.ts';
import { codeProvider, LANGS } from '../bin/lib/codelinks.ts';
import { lessonProvider } from '../bin/lib/lesson-gate.ts';
import { shortProvider } from '../bin/lib/short-gate.ts';
import { shortSteps } from '../bin/lib/short-lesson.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';

test('cutDraft returns the first defined cut in provider order', () => {
  const draft = { text: '# Heading', page: null, language: null };
  const firstCut = { units: [], ranges: [] };
  const secondCut = { units: [{ id: 'second', hashInput: '', invalidatesExactPass: 'never' }], ranges: [] };
  const calls = [];
  let firstResult = firstCut;
  const first = () => { calls.push('first'); return firstResult; };
  const second = () => { calls.push('second'); return secondCut; };

  assert.equal(cutDraft([first, second], draft), firstCut);
  assert.deepEqual(calls, ['first']);
  calls.length = 0;
  firstResult = undefined;
  assert.equal(cutDraft([first, second], draft), secondCut);
  assert.deepEqual(calls, ['first', 'second']);
});

test('cutDraft falls back to one whole-text unit without a range', () => {
  const draft = { text: 'Plain text\r\n\r\n', page: null, language: null };

  assert.deepEqual(cutDraft([() => undefined], draft), {
    units: [{ id: 'all', hashInput: 'Plain text\r\n\r\n', invalidatesExactPass: 'never' }],
    ranges: [],
  });
});

test('the Markdown provider declines a draft without a heading section', () => {
  const draft = Object.freeze({ text: 'Plain text\n\n```sh\n# comment\n```\n', page: null, language: null });

  assert.equal(markdownProvider(draft), undefined);
});

test('the Markdown provider cuts sections and table rows with separate hash inputs in document order', () => {
  const draft = { text: '# Places\r\n| Name |\r\n| --- |\r\n| Lake |\r\n\r\n# Places\r\nMore.\r\n', page: null, language: null };

  assert.deepEqual(markdownProvider(draft), {
    units: [
      { id: 'sec:places', hashInput: '["markdown-2","section",[],"","# Places\\n| Name |\\n| --- |",[]]', invalidatesExactPass: 'never',
        earlier: { hashInput: '# Places\n| Name |\n| --- |', section: 'sec:places', enclosing: [], tables: 1 } },
      { id: 'sec:places/lake', hashInput: '["markdown-2","row",["Places"],"| Name |","| Lake |",[]]', invalidatesExactPass: 'never',
        earlier: { hashInput: '| Lake |', section: 'sec:places', enclosing: [], tables: 1 } },
      { id: 'sec:places#', hashInput: '["markdown-2","section",[],"","# Places\\nMore.",[]]', invalidatesExactPass: 'never',
        earlier: { hashInput: '# Places\nMore.', section: 'sec:places#', enclosing: [], tables: 0 } },
    ],
    ranges: [
      { unit: 'sec:places', start: 1, end: 4 },
      { unit: 'sec:places/lake', start: 4, end: 4, row: true },
      { unit: 'sec:places#', start: 6, end: 7 },
    ],
    markdown: true,
  });
});

test('the code provider declines a draft without a language', () => {
  const draft = Object.freeze({
    text: '-- 2026-01-01-some-entry\nlocal function show() end\n',
    page: 'example.lua',
    language: null,
  });

  assert.equal(codeProvider(draft), undefined);
});

test('the code provider declines a draft without a linked declaration', () => {
  const draft = Object.freeze({
    text: '-- 2026-01-01-some-entry\nprint("ready")\nlocal function show() end\n',
    page: 'example.lua',
    language: LANGS['.lua'],
  });

  assert.equal(codeProvider(draft), undefined);
});

test('the code provider cuts repeated declarations in order with pin versions stripped', () => {
  const draft = {
    text: '-- 2026-01-01-some-entry@dep=1.2.3\nlocal function show() return 1 end\n\n-- 2026-02-02-other-entry\nlocal function show() return 2 end\n',
    page: 'example.lua',
    language: LANGS['.lua'],
  };

  assert.deepEqual(codeProvider(draft), {
    units: [
      { id: 'sym:show', hashInput: '-- 2026-01-01-some-entry@dep\nlocal function show() return 1 end', invalidatesExactPass: 'never', pins: [{ id: '2026-01-01-some-entry', key: 'dep', version: '1.2.3' }] },
      { id: 'sym:show#', hashInput: '-- 2026-02-02-other-entry\nlocal function show() return 2 end', invalidatesExactPass: 'never' },
    ],
    ranges: [
      { unit: 'sym:show', start: 1, end: 2 },
      { unit: 'sym:show#', start: 4, end: 5 },
    ],
  });
});

test('the code provider carries a single pin with trailing version punctuation trimmed', () => {
  const { units: [unit] } = codeProvider({
    text: '-- See 2026-01-01-some-entry@dep=v1.2.3).\nlocal function show() end\n',
    page: 'example.lua',
    language: LANGS['.lua'],
  });

  assert.deepEqual(unit.pins, [{ id: '2026-01-01-some-entry', key: 'dep', version: 'v1.2.3' }]);
});

test('the code provider lists only pinned links in comment order for each declaration', () => {
  const { units } = codeProvider({
    text: [
      '-- 2026-02-02-other-entry 2026-01-01-some-entry@dep=1.2.3',
      'local function show() end',
      '',
      '-- 2026-04-04-later-entry@zlib=4.0',
      '-- 2026-03-03-earlier-entry@archive=3.0',
      'local function list() end',
    ].join('\n'),
    page: 'example.lua',
    language: LANGS['.lua'],
  });

  assert.deepEqual(units.map(unit => unit.pins), [
    [{ id: '2026-01-01-some-entry', key: 'dep', version: '1.2.3' }],
    [
      { id: '2026-04-04-later-entry', key: 'zlib', version: '4.0' },
      { id: '2026-03-03-earlier-entry', key: 'archive', version: '3.0' },
    ],
  ]);
});

test('the code provider omits the pins property for an unpinned unit', () => {
  const { units: [unit] } = codeProvider({
    text: '-- 2026-01-01-some-entry\nlocal function show() end\n',
    page: 'example.lua',
    language: LANGS['.lua'],
  });

  assert.equal(Object.hasOwn(unit, 'pins'), false);
});

test('unitHashes falls through to Markdown when a language has no linked declaration', () => {
  assert.deepEqual(teachGate.unitHashes('# Overview\n\nDetails.\n', LANGS['.sh'], 'example.sh'), {
    'sec:overview': '25fcb1d591fc130ab97a41b313a6f1ecb293209ed7ab3fa9f0b6e73cb01dbeae',
  });
});

const SHORT_TEXT = 'Before\n<section data-step="open"><h1>List files</h1><pre class="run">ls</pre></section>\nBetween\n<section data-step="close"><h1>List files</h1></section>\nAfter\n';
const LESSON_TEXT = '<section data-block="note">List files.</section>';
const LONG_PATH = 'lessons/0001-files.html';

function lessonDraft(t, text, path = LONG_PATH, files = {}) {
  const root = realpathSync(tmpVault('rv-gate-format-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, bytes] of Object.entries({ 'MISSION.md': '# List files\n', [path]: text, ...files })) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  return { root, draft: { text, page: join(root, path), language: null } };
}

function workspaceContents(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isFile() ? readFileSync(path) : null];
    });
}

function assertDeclines(provider, { root, draft }) {
  const before = workspaceContents(root);
  assert.equal(provider(draft), undefined);
  assert.deepEqual(workspaceContents(root), before);
}

test('the short provider declines a path outside the short lesson format', t => {
  assertDeclines(shortProvider, lessonDraft(t, SHORT_TEXT));
});

test('the short provider declines a short lesson without a step', t => {
  assertDeclines(shortProvider, lessonDraft(t, '<p>Before the first step.</p>', 'short/0001-files.html'));
});

test('the short provider puts steps before rest in the units and flags rest ranges in source order', () => {
  assert.deepEqual(shortProvider({ text: SHORT_TEXT, page: 'short/0001-files.html', language: null }), {
    units: [
      { id: 'sec:list-files', hashInput: '[0,[],"<section data-step=\\"open\\"><h1>List files</h1><pre class=\\"run\\">ls</pre></section>"]', invalidatesExactPass: 'never' },
      { id: 'sec:list-files#', hashInput: '[1,["ls"],"<section data-step=\\"close\\"><h1>List files</h1></section>"]', invalidatesExactPass: 'never' },
      { id: 'rest', hashInput: 'rest\0Before\n\0\nBetween\n\0\nAfter\n', invalidatesExactPass: 'never' },
    ],
    ranges: [
      { unit: 'rest', start: 1, end: 1, skippedWhenUncited: true },
      { unit: 'sec:list-files', start: 2, end: 2 },
      { unit: 'rest', start: 3, end: 3, skippedWhenUncited: true },
      { unit: 'sec:list-files#', start: 4, end: 4 },
      { unit: 'rest', start: 5, end: 5, skippedWhenUncited: true },
    ],
  });
});

test('the lesson provider declines a Markdown path with lesson blocks', t => {
  assertDeclines(lessonProvider, lessonDraft(t, LESSON_TEXT, 'files.md'));
});

test('the lesson provider declines a page without a data-block', t => {
  assertDeclines(lessonProvider, lessonDraft(t, '<p>List files.</p>'));
});

test('the lesson provider always invalidates an exact pass for image and script units', t => {
  const { draft } = lessonDraft(t, LESSON_TEXT + '<script src="../assets/list.js"></script><img src="../assets/list.svg">', LONG_PATH, {
    'assets/list.js': 'document.title = "List files";\n',
    'assets/list.svg': '<svg/>',
  });
  const { units } = lessonProvider(draft);
  assert.deepEqual(units.slice(2).map(({ id, invalidatesExactPass }) => [id, invalidatesExactPass]), [
    ['script:../assets/list.js', 'always'],
    ['img:../assets/list.svg', 'always'],
  ]);
});

test('the lesson provider always invalidates an exact pass for the task requirements block', t => {
  const text = '<body data-shape="task"><section data-block="task">Create a file.</section></body>';
  const { draft } = lessonDraft(t, text, LONG_PATH, { 'evidence/0001/requirements.json': '{}' });
  assert.equal(lessonProvider(draft).units.find(({ id }) => id === 'task').invalidatesExactPass, 'always');
});

test('the lesson provider invalidates an exact pass for the step requirements block only when previously hashed', t => {
  const { draft } = lessonDraft(t, '<section data-block="step">Create a file.</section>', LONG_PATH, {
    'evidence/0001/requirements.json': '{}',
  });
  assert.equal(lessonProvider(draft).units.find(({ id }) => id === 'step').invalidatesExactPass, 'whenPreviouslyHashed');
});

test('the lesson provider never invalidates an exact pass for an ordinary block', t => {
  const { draft } = lessonDraft(t, LESSON_TEXT);
  assert.equal(lessonProvider(draft).units.find(({ id }) => id === 'note').invalidatesExactPass, 'never');
});

test('the lesson provider always invalidates an exact pass for an ordinary block named img:x', t => {
  const { draft } = lessonDraft(t, '<section data-block="img:x">List files.</section>');
  assert.equal(lessonProvider(draft).units.find(({ id }) => id === 'img:x').invalidatesExactPass, 'always');
});

test('the lesson provider marks only the script matching the shipped bytes as shipped', t => {
  const { draft } = lessonDraft(t, LESSON_TEXT + '<script src="../assets/quiz.js"></script><script src="../assets/own.js"></script>', LONG_PATH, {
    'assets/quiz.js': readFileSync(new URL('../skills/research-teach/assets/quiz.js', import.meta.url)),
    'assets/own.js': 'document.title = "List files";\n',
  });
  const { units } = lessonProvider(draft);
  assert.equal(units.find(({ id }) => id === 'script:../assets/quiz.js').shipped, true);
  assert.equal(Object.hasOwn(units.find(({ id }) => id === 'script:../assets/own.js'), 'shipped'), false);
});

test('the lesson provider lists existing evidence images once per path in first appearance order', t => {
  const text = LESSON_TEXT + '<img src="../assets/z.svg"><img src="../assets/missing.svg"><img src="../assets/a.svg"><img src="/assets/z.svg">';
  const { root, draft } = lessonDraft(t, text, LONG_PATH, { 'assets/a.svg': '<svg id="a"/>', 'assets/z.svg': '<svg id="z"/>' });
  assert.deepEqual(lessonProvider(draft).evidenceImages, [
    { path: 'assets/z.svg', file: join(root, 'assets/z.svg'), bytes: Buffer.from('<svg id="z"/>') },
    { path: 'assets/a.svg', file: join(root, 'assets/a.svg'), bytes: Buffer.from('<svg id="a"/>') },
  ]);
});

test('the lesson provider includes an empty evidence image list when the page has no existing image', t => {
  const { draft } = lessonDraft(t, LESSON_TEXT + '<img src="../assets/missing.svg">');
  assert.deepEqual(lessonProvider(draft).evidenceImages, []);
});

test('the fallback after the lesson provider declines has no evidence image list', () => {
  const cut = cutDraft([lessonProvider], { text: '<img src="../assets/list.svg">', page: LONG_PATH, language: null });
  assert.equal(Object.hasOwn(cut, 'evidenceImages'), false);
});

test('Markdown keeps the rows of a large table in order', () => {
  const count = 150_000;
  const rows = Array.from({ length: count }, (_, i) => `| row ${i} |`);
  const units = mdUnits(['# Table', '| Label |', '| --- |', ...rows, '# End'].join('\n'));
  assert.equal(units.length, count + 2);
  assert.deepEqual(units.slice(0, 2).map(unit => unit.unit), ['sec:table', 'sec:table/row-0']);
  assert.deepEqual(units.slice(-2).map(unit => unit.unit), ['sec:table/row-149999', 'sec:end']);
});

test('short steps carry a large list of premises into the next step', () => {
  const count = 150_000;
  const html = '<section data-step="idea"><h1>First</h1>' + '<pre class="run">check</pre>'.repeat(count) +
    '<pre class="run">last</pre><p><dfn>Term</dfn></p></section><section data-step="idea"><h1>Next</h1></section>';
  const [, next] = shortSteps(html);
  assert.equal(next.heading, 'Next');
  assert.equal(next.premises.length, count + 2);
  assert.equal(next.premises[0], 'check');
  assert.deepEqual(next.premises.slice(-2), ['last', '<p><dfn>Term</dfn></p></section>']);
});

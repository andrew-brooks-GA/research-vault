import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutDraft } from '../bin/lib/gate-format.ts';
import { markdownProvider } from '../bin/lib/gate-markdown.ts';
import { codeProvider, LANGS } from '../bin/lib/codelinks.ts';
import { unitHashes } from '../bin/lib/gate.ts';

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
      { id: 'sec:places', hashInput: '# Places\n| Name |\n| --- |', invalidatesExactPass: 'never' },
      { id: 'sec:places/lake', hashInput: '| Lake |', invalidatesExactPass: 'never' },
      { id: 'sec:places#', hashInput: '# Places\nMore.', invalidatesExactPass: 'never' },
    ],
    ranges: [
      { unit: 'sec:places', start: 1, end: 4 },
      { unit: 'sec:places/lake', start: 4, end: 4, row: true },
      { unit: 'sec:places#', start: 6, end: 7 },
    ],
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
      { id: 'sym:show', hashInput: '-- 2026-01-01-some-entry@dep\nlocal function show() return 1 end', invalidatesExactPass: 'never' },
      { id: 'sym:show#', hashInput: '-- 2026-02-02-other-entry\nlocal function show() return 2 end', invalidatesExactPass: 'never' },
    ],
    ranges: [
      { unit: 'sym:show', start: 1, end: 2 },
      { unit: 'sym:show#', start: 4, end: 5 },
    ],
  });
});

test('unitHashes falls through to Markdown when a language has no linked declaration', () => {
  assert.deepEqual(unitHashes('# Overview\n\nDetails.\n', LANGS['.sh'], 'example.sh'), {
    'sec:overview': 'fb5e3022b4a58e074695081e88727b4576ba6a50e547194364f92a35f5b3b514',
  });
});

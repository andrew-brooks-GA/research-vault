import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cutDraft } from '../bin/lib/gate-format.ts';
import { markdownProvider } from '../bin/lib/gate-markdown.ts';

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

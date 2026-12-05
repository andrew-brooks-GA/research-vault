import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureOperation } from '../bin/lib/capture-operation.ts';
import { buildResearchPlan, citationSetsMatch, fencedBlock, literalMarkdown, planBody } from '../bin/lib/research-plan.ts';
import { tmpVault } from './helpers.mjs';

for (const [name, body] of [['with a body', '  An example.\nMore detail.\n  '], ['without a body', '']]) {
  test(`the planned body matches the bytes capture stores ${name}`, t => {
    const vault = tmpVault('rv-plan-body-');
    t.after(() => rmSync(vault, { recursive: true, force: true }));
    const path = join(vault, 'plan.json');
    const title = 'Open issue';
    writeFileSync(path, JSON.stringify([{ type: 'question', title, question: 'What is open?', ...(body && { body }) }]));
    const operation = captureOperation(vault, path, 'body-test', { now: '2026-01-02' });
    assert.deepEqual(operation.errors, []);
    const bytes = readFileSync(join(vault, 'questions', '2026-01-02-open-issue.md'));
    const boundary = Buffer.from('\n---\n');
    const offset = bytes.indexOf(boundary);
    assert.ok(offset > 0);
    assert.deepEqual(Buffer.from(planBody(title, body)), bytes.subarray(offset + boundary.length));
  });
}

for (const [name, input, expected] of [
  ['every ASCII punctuation character', "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
    "\\!\\\"\\#\\$\\%\\&\\'\\(\\)\\*\\+\\,\\-\\.\\/\\:\\;\\<\\=\\>\\?\\@\\[\\\\\\]\\^\\_\\`\\{\\|\\}\\~"],
  ['four leading spaces', '    Plain text', 'Plain text'],
  ['a final backslash', 'Text \\', 'Text \\\\'],
]) {
  test(`literal Markdown escapes or trims ${name}`, () => {
    assert.equal(literalMarkdown(input), expected);
  });
}

for (const [name, input, expected] of [
  ['three backticks', '```\ninner text', '````text\n```\ninner text\n````'],
  ['four backticks', 'inner ```` text', '`````text\ninner ```` text\n`````'],
  ['seven backticks', 'inner text\n```````', '````````text\ninner text\n```````\n````````'],
  ['backticks joined across a carriage return', '```\r``\ninner text', '``````text\n`````\ninner text\n``````'],
  // A text with no backticks still uses at least three backticks in its fence.
  ['tildes and Unicode line separators', '~~~\u2028inner\u2029text', '```text\n~~~\ninner\ntext\n```'],
]) {
  test(`a fenced block contains ${name}`, () => {
    assert.equal(fencedBlock(input, 'text'), expected);
  });
}

const SOURCE = '2026-01-02-source';
const OTHER = '2026-01-02-unexpected';
for (const [name, scanned, written, expected] of [
  ['an extra scanned ID', [SOURCE, OTHER], [SOURCE], false],
  ['a missing written ID', [], [SOURCE], false],
  ['a different ID at the same count', [OTHER], [SOURCE], false],
  ['equal sets in different orders', [SOURCE, OTHER], [OTHER, SOURCE], true],
]) {
  test(`body citation comparison handles ${name}`, () => {
    assert.equal(citationSetsMatch(new Set(scanned), new Set(written)), expected);
  });
}


test('the plan flags a body that scans to a URL even when the written IDs agree', () => {
  const proposal = { claims: [], added: [], notes: [],
    questions: [{ title: 'Guide https://docs.example.org/guide.html', question: 'What is open?', blocks: [] }],
    synthesis: { title: 'Overall finding', summary: 'Summary text.', confidence: 'high', basis: 'interpretive',
      notes: [], questions: [], answer: [{ p: 'A summary.', refs: ['c0'] }], evidence: [], recommendation: [] } };
  const quotes = new Map([['c0', { sourceId: SOURCE, quote: 'This is the quote.' }]]);
  const result = buildResearchPlan({ now: '2026-01-02', runKey: 'run-abcdef012345', question: 'What is open?',
    proposal, quotes, sourceTags: () => ({}) });
  assert.deepEqual(result.mismatches, [{ kind: 'question', index: 0, code: 'citation-mismatch' }]);
});

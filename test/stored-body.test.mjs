import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ingest } from '../bin/commands/capture.ts';
import { searchVault } from '../bin/commands/search.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { buildExport } from '../bin/lib/exportjsonl.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { buildPacket } from '../bin/lib/packet.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { bodyText, fencedBlock } from '../bin/lib/stored-body.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const URL = 'https://example.org/page.txt';
const NOW = { now: '2026-06-12', ackDataEgress: true };
const ID = '2026-01-01-page';
const QUOTE = 'This first sentence has enough words to match.';
const PADDING = 'Additional source detail makes the page long enough for a stored quote or a fill. '.repeat(3).trimEnd();
const CONTENT = [
  QUOTE, '```dataviewjs', '```', '~~~', 'middle ````` of a line', '~~~~', '````',
  '<iframe></iframe>', '```\r```', 'Before\u2028between\u2029after', PADDING,
].join('\n');
const BODY = [
  '# Page', '```````', QUOTE, '```dataviewjs', '```', '~~~', 'middle ````` of a line', '~~~~', '````',
  '<iframe></iframe>', '``````', 'Before\u2028between\u2029after', PADDING, '```````', '',
].join('\n');
const SCAFFOLD_BODY = [
  '# Page', '', '## What it says', '-', '', '## Authority & scope', '-', '', '## Open questions', '-',
  '```````', QUOTE, '```dataviewjs', '```', '~~~', 'middle ````` of a line', '~~~~', '````',
  '<iframe></iframe>', '``````', 'Before\u2028between\u2029after', PADDING, '```````', '',
].join('\n');

function fixture(t, body, extra = {}) {
  const root = tmpVault('rv-stored-body-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  const path = join(vault, 'sources', ID + '.md');
  const source = () => put(vault, 'source', ID, { title: 'Page', source_type: 'article', source_url: URL, ...extra }, body);
  return { root, vault, path, source };
}

function snapshotVault(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const path = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshotVault(path) : readFileSync(path)];
  });
}

function capture({ vault }, ...args) {
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'capture', '--vault', vault, ...args], {
    encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 15000,
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr || r.stdout);
}

function singleEntry({ vault }) {
  const folder = join(vault, 'sources');
  const [file] = readdirSync(folder);
  return readEntry(join(folder, file));
}

function assertBody(body, expected) {
  assert.equal(body, expected);
  const lines = body.split('\n');
  const fence = '```````';
  assert.equal(lines.filter(line => line === fence).length, 2);
  const text = lines.slice(lines.indexOf(fence) + 1, -2);
  assert.equal(text.some(line => /^`{7,}$/.test(line)), false);
}

const fetchedText = body => async () => ({ status: 200, hash: 'sha256:fetched', body });
const fetchPage = fetchedText(Buffer.from(CONTENT));

test('stored-body builder uses at least three backticks', () => {
  assert.equal(fencedBlock('one `'), '```\none `\n```');
});

test('stored-body builder exceeds every backtick run', () => {
  assert.equal(fencedBlock('three ``` and five `````'), '``````\nthree ``` and five `````\n``````');
});

test('stored-body builder drops a carriage return before measuring the joined run', () => {
  assert.equal(fencedBlock('```\r```'), '```````\n``````\n```````');
});

test('stored-body builder preserves Unicode line separators', () => {
  assert.equal(fencedBlock('one\u2028two\u2029three'), '```\none\u2028two\u2029three\n```');
});

test('network fill stores one outer fence', async t => {
  const fx = fixture(t);
  fx.source();
  await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage });
  assertBody(readEntry(fx.path).body, BODY);
});

test('saved-file fill stores one outer fence', t => {
  const fx = fixture(t);
  fx.source();
  const file = join(fx.root, 'page.txt');
  writeFileSync(file, CONTENT);
  capture(fx, '--fill', ID, '--content-file', file, '--ack-data-egress');
  assertBody(readEntry(fx.path).body, BODY);
});

function previouslyFilled(t, body, title = 'Page') {
  const fx = fixture(t, body, {
    title,
    verifications: [{ date: '2026-05-01', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'inconclusive',
      notes: 'filled-from-file: old.txt, sha256:old, 256 bytes of text' }],
  });
  fx.source();
  return fx;
}

test('fill replace stores an old body again inside one outer fence', async t => {
  const fx = previouslyFilled(t, '# Page\n\n' + PADDING + '\n');
  await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage, replace: true });
  assertBody(readEntry(fx.path).body, BODY);
});

test('fill replace keeps one outer fence and writes a literal heading', async t => {
  const fx = previouslyFilled(t, BODY, 'Page <b>');
  await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage, replace: true });
  const entry = readEntry(fx.path);
  assert.deepEqual([entry.body, entry.data.title], ['# Page \\<b\\>\n' + BODY.slice('# Page\n'.length), 'Page <b>']);
});

test('fill discard leaves only the literal heading', async t => {
  const fx = previouslyFilled(t, BODY, 'Page\n```');
  await fillSource(fx.vault, ID, { discard: true });
  const entry = readEntry(fx.path);
  assert.deepEqual([entry.body, entry.data.title], ['# Page \\`\\`\\`\n', 'Page\n```']);
});

test('single capture stores inline content inside one outer fence', t => {
  const fx = fixture(t);
  capture(fx, '--type', 'source', '--title', 'Page', '--url', URL, '--content', CONTENT, '--store-body', '--ack-data-egress');
  assertBody(singleEntry(fx).body, BODY);
});

test('single capture stores content-file text inside one outer fence after the scaffold', t => {
  const fx = fixture(t);
  const file = join(fx.root, 'page.txt');
  writeFileSync(file, CONTENT);
  capture(fx, '--type', 'source', '--title', 'Page', '--url', URL, '--content-file', file, '--scaffold', '--store-body', '--ack-data-egress');
  assertBody(singleEntry(fx).body, SCAFFOLD_BODY);
});

test('source capture without stored text still writes a literal heading', t => {
  const fx = fixture(t);
  const { path } = captureEntry(fx.vault, {
    type: 'source', title: 'Page\u0085\u2028\u2029\t<b>', url: URL, ...NOW,
  });
  const entry = readEntry(path);
  assert.deepEqual([entry.body, entry.data.title], ['# Page \\<b\\>\n', 'Page\u0085\u2028\u2029\t<b>']);
});

test('source capture escapes a backslash inside the title heading', t => {
  const fx = fixture(t);
  const { path } = captureEntry(fx.vault, { type: 'source', title: 'Page C:\\path', url: URL, ...NOW });
  assert.equal(readEntry(path).body, '# Page C\\:\\\\path\n');
});

test('source capture escapes a trailing backslash in the title heading', t => {
  const fx = fixture(t);
  const { path } = captureEntry(fx.vault, { type: 'source', title: 'Page\\', url: URL, ...NOW });
  assert.equal(readEntry(path).body, '# Page\\\\\n');
});

test('capture leaves stored content in an authored entry unfenced', t => {
  const fx = fixture(t);
  const { path } = captureEntry(fx.vault, {
    type: 'question', title: 'Page', content: 'Authored content', storeBody: true, ...NOW,
  });
  assert.equal(readEntry(path).body, '# Page\n\nAuthored content\n');
});

for (const [name, flags] of [['JSON batch', []], ['resumable JSON batch', ['--operation-id', 'save-page']]]) {
  test(name + ' stores a storeBody item inside one outer fence', t => {
    const fx = fixture(t);
    const plan = join(fx.root, 'plan.json');
    writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Page', url: URL, storeBody: true, content: CONTENT }]));
    capture(fx, '--batch', plan, '--ack-data-egress', ...flags);
    assertBody(singleEntry(fx).body, BODY);
  });
}

test('URL-list batch stores extracted text inside one outer fence', async t => {
  const fx = fixture(t);
  const list = join(fx.root, 'urls.txt');
  writeFileSync(list, URL + '\n');
  await ingest(fx.vault, list, { ...NOW, storeBody: true, fetch: fetchPage });
  const expected = '# https\\:\\/\\/example\\.org\\/page\\.txt\n' + BODY.slice('# Page\n'.length);
  assertBody(singleEntry(fx).body, expected);
});

for (const [name, title, heading] of [
  ['Markdown and HTML in the title', 'Page ![x](https://example.invalid/x.png) <b>',
    '# Page \\!\\[x\\]\\(https\\:\\/\\/example\\.invalid\\/x\\.png\\) \\<b\\>\n'],
  ['a newline and fence in the title', 'Page\n```', '# Page \\`\\`\\`\n'],
]) {
  test('single capture stores a literal heading for ' + name, t => {
    const fx = fixture(t);
    capture(fx, '--type', 'source', '--title', title, '--url', URL, '--content', 'Stored text', '--store-body', '--ack-data-egress');
    const entry = singleEntry(fx);
    assert.deepEqual([entry.body, entry.data.title], [heading + '```\nStored text\n```\n', title]);
  });

  test('fill stores a literal heading for ' + name, async t => {
    const fx = fixture(t, '# Page\n', { title });
    fx.source();
    await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage });
    const entry = readEntry(fx.path);
    assert.deepEqual([entry.body, entry.data.title], [heading + BODY.slice('# Page\n'.length), title]);
  });
}

// Title extraction already folds whitespace and leaves entities encoded.
for (const [name, htmlTitle, title, heading, text] of [
  ['Markdown and an HTML entity in the title', 'Page ![x](https://example.invalid/x.png) &lt;b&gt;',
    'Page ![x](https://example.invalid/x.png) &lt;b&gt;',
    '# Page \\!\\[x\\]\\(https\\:\\/\\/example\\.invalid\\/x\\.png\\) \\&lt\\;b\\&gt\\;\n',
    '```\nPage ![x](https://example.invalid/x.png) <b>\n\nStored text\n\n```\n'],
  ['a newline and fence in the title', 'Page\n```', 'Page ```', '# Page \\`\\`\\`\n',
    '````\nPage ```\n\nStored text\n\n````\n'],
]) {
  test('URL-list capture stores a literal heading for ' + name, async t => {
    const fx = fixture(t);
    const list = join(fx.root, 'urls.txt');
    writeFileSync(list, URL + '\n');
    const body = Buffer.from(`<html><title>${htmlTitle}</title><p>Stored text</p></html>`);
    await ingest(fx.vault, list, { ...NOW, storeBody: true, fetch: async () => ({ status: 200, body }) });
    const entry = singleEntry(fx);
    assert.deepEqual([entry.body, entry.data.title], [heading + text, title]);
  });
}

test('Markdown-folder batch stores the original Markdown inside one outer fence', t => {
  const fx = fixture(t);
  const dir = join(fx.root, 'markdown');
  mkdirSync(dir);
  writeFileSync(join(dir, 'page.md'), '# Page\n[Source](https://example.org/page.txt)\n' + CONTENT);
  capture(fx, '--batch', dir, '--store-body', '--ack-data-egress');
  const expected = BODY.replace('# Page\n```````\n', '# Page\n```````\n# Page\n[Source](https://example.org/page.txt)\n');
  assertBody(singleEntry(fx).body, expected);
});

const OLD_BODY = [
  '# Install guide', '', QUOTE, 'The installer requires a supported Node version. '.repeat(5).trimEnd(),
  'Run:', '```', 'npm install x', '```', '',
].join('\n');

test('bodyText counts the prose and trailing code block in an old body', () => {
  assert.equal(bodyText(OLD_BODY).length, 318);
});

test('bodyText counts the two outer fence lines of a new body', () => {
  assert.equal(bodyText('# Page\n```\n' + 'x'.repeat(199) + '\n```\n').length, 207);
});

test('the quote check finds prose before the trailing code block in an old body', async t => {
  const fx = fixture(t, OLD_BODY);
  fx.source();
  const [result] = await checkQuotes(fx.vault, ID, [QUOTE], { ...NOW, fetch: fetchedText(Buffer.from('No matching text on the page.')) });
  assert.deepEqual({ foundIn: result.foundIn, lines: result.lines }, { foundIn: 'body', lines: [3] });
});

test('fill keeps an old body ending in a code block without replace', async t => {
  const fx = fixture(t, OLD_BODY);
  fx.source();
  const before = readFileSync(fx.path);
  const result = await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage });
  assert.deepEqual([result.result, readFileSync(fx.path)], ['kept', before]);
});

test('the gate reports text present in an old body ending in a code block', t => {
  const fx = fixture(t, OLD_BODY);
  fx.source();
  const draft = join(fx.root, 'draft.md');
  writeFileSync(draft, '# Draft\n');
  assert.equal(teachGate.evidenceFor(draft, fx.vault, { extra: [ID] }).entries[0].noBody, false);
});

test('fill refuses 199 multibyte characters after removing a carriage return without writing', async t => {
  const fx = fixture(t);
  fx.source();
  const before = snapshotVault(fx.vault);
  const body = Buffer.from('é'.repeat(100) + '\r' + 'é'.repeat(99));
  const result = await fillSource(fx.vault, ID, { ...NOW, fetch: fetchedText(body) });
  assert.deepEqual(result, { id: ID, result: 'no-text' });
  assert.deepEqual(snapshotVault(fx.vault), before);
});

test('fill refuses 300002 UTF-8 bytes after removing a carriage return without writing', async t => {
  const fx = fixture(t);
  fx.source();
  const before = snapshotVault(fx.vault);
  const body = Buffer.from('é'.repeat(75000) + '\r' + 'é'.repeat(75001));
  const result = await fillSource(fx.vault, ID, { ...NOW, fetch: fetchedText(body) });
  assert.deepEqual(result, { id: ID, result: 'too-large', textBytes: 300002 });
  assert.deepEqual(snapshotVault(fx.vault), before);
});

test('fill stores 200 characters and records the byte count after removing a carriage return', async t => {
  const fx = fixture(t);
  fx.source();
  const body = Buffer.from('x'.repeat(100) + '\r' + 'é'.repeat(100));
  const result = await fillSource(fx.vault, ID, { ...NOW, fetch: fetchedText(body) });
  const entry = readEntry(fx.path);
  assert.deepEqual([result, entry.body, entry.data.verifications.at(-1).notes], [
    { id: ID, result: 'filled', textBytes: 300 },
    '# Page\n```\n' + 'x'.repeat(100) + 'é'.repeat(100) + '\n```\n',
    'filled: 2026-06-12, 300 bytes of text, content_hash absent',
  ]);
});

test('fill accepts the byte limit after removing a carriage return', async t => {
  const fx = fixture(t);
  fx.source();
  const body = Buffer.from('x'.repeat(150000) + '\r' + 'y'.repeat(150000));
  const result = await fillSource(fx.vault, ID, { ...NOW, fetch: fetchedText(body) });
  assert.deepEqual(result, { id: ID, result: 'filled', textBytes: 300000 });
});

test('the quote check finds no match across the opening fence and leaves the vault unchanged', async t => {
  const fx = fixture(t, BODY);
  fx.source();
  const before = snapshotVault(fx.vault);
  const [result] = await checkQuotes(fx.vault, ID, ['Page ' + QUOTE], NOW);
  assert.deepEqual(result, { found: false, reason: 'not on one line or over adjacent lines of the stored text' });
  assert.deepEqual(snapshotVault(fx.vault), before);
});

test('the quote check finds no match across the closing fence and leaves the vault unchanged', async t => {
  const postscript = 'This postscript follows the closing fence.';
  const fx = fixture(t, BODY + postscript + '\n');
  fx.source();
  const before = snapshotVault(fx.vault);
  const [result] = await checkQuotes(fx.vault, ID, ['long enough for a stored quote or a fill. ' + postscript], NOW);
  assert.deepEqual(result, { found: false, reason: 'not on one line or over adjacent lines of the stored text' });
  assert.deepEqual(snapshotVault(fx.vault), before);
});

test('a quote from a new fill records the whole row with line three, both hashes and the run key', async t => {
  const fx = fixture(t);
  fx.source();
  await fillSource(fx.vault, ID, { ...NOW, fetch: fetchPage });
  await checkQuotes(fx.vault, ID, [QUOTE], { ...NOW, runKey: 'run-abc123' });
  assert.deepEqual(readEntry(fx.path).data.verifications.at(-1), {
    date: '2026-06-12',
    by_type: 'human',
    by_id: '',
    method: 'quote-matched',
    result: 'inconclusive',
    notes: '2f5414d1 L3@aacf4d77 run-abc123: This first sentence has enough words to match.',
  });
});

test('a packet cut can leave out both outer fence lines', async t => {
  const body = '# Page\n`````\n' + 'x'.repeat(8000) + '\nfirst\nsecond\nthird\n'
    + QUOTE + '\nfifth\nsixth\nseventh\n````\n`````\n';
  const fx = fixture(t, body);
  fx.source();
  await checkQuotes(fx.vault, ID, [QUOTE], { ...NOW, runKey: 'run-abc123' });
  const out = join(fx.root, 'packet');
  buildPacket(fx.vault, [{ id: ID }], out, 'run-abc123', REPO_ROOT);
  const copy = readEntry(join(out, 'sources', ID + '.md')).body;
  assert.equal(copy.split('\n').slice(3).join('\n'),
    '\nL4: first\nL5: second\nL6: third\nL7: This first sentence has enough words to match.\nL8: fifth\nL9: sixth\nL10: seventh\n');
});

test('search body finds an outer fence line', t => {
  const fx = fixture(t, '# Page\n```\nStored text\n```\n');
  fx.source();
  assert.deepEqual(searchVault(fx.vault, { body: '```' }).map(row => row.id), ['2026-01-01-page']);
});

test('export include-bodies emits the actual fenced body', t => {
  const fx = fixture(t);
  const input = join(fx.root, 'page.txt');
  writeFileSync(input, CONTENT);
  capture(fx, '--type', 'source', '--title', 'Page', '--url', URL, '--store-body', '--content-file', input, '--ack-data-egress');
  assert.deepEqual(buildExport(fx.vault, { scope: ['source'], includeBodies: true, ackDataEgress: true }).map(row => row.output), [BODY]);
});

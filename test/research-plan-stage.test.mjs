import { setImmediate as nextTurn } from 'node:timers';
import { takeWriterLock, writeToVault } from '../bin/lib/writer-lock.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import fs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { extractCitations } from '../bin/lib/citations.ts';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { checkAddedQuotes, planLintCounts } from '../bin/lib/research-plan-stage.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { put, REPO_ROOT, testEnv, tmpVault, watchFileOpens, watchFs } from './helpers.mjs';

const CLAIM_MS = 10 * 60 * 1000;
const NOW = new Date('2026-01-02T23:59:00Z');
const NEXT = new Date('2026-01-03T00:01:00Z');
const DAY = '2026-01-02';
const MARKER = 'privateResearchMarker';
const QUOTE = 'The stored page says privateResearchMarker applies to the first example.';
const ADDED = 'Another privateResearchMarker sentence can be verified using stored text.';
const EXTRA = 'The stored source also describes an independent example for these checks.';
const MISS = 'A privateResearchMarker sentence absent from all the sources.';
const SOURCE = '2025-12-01-first-source';
const OTHER = '2025-12-01-second-source';
const UNNAMED = '2025-12-01-unnamed-note';
const MANIFEST = '.vault-manifest.json';
const NOTE = '2026-01-02-reference-finding';
const SECOND = '2026-01-02-further-detail';
const QUESTION = '2026-01-02-open-issue';
const SYNTHESIS = '2026-01-02-overall-finding';
const SOURCE_URL = 'https://docs.example.org/guide.html';
const OTHER_URL = 'https://docs.example.org/another.html';
const MIRROR_URL = 'https://learn.example.org/guide.html';
const QUESTION_TEXT = 'What do these sources establish?';
const PLAN = 'plan-1.json';
const RESULT = 'plan-result-1.json';
const PROGRESS = 'plan-progress-1.json';
const PROPOSAL = 'proposal-1.json';
const ACCEPTED = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const CAPTURED = { date: DAY, by_type: 'agent', by_id: 'research-orchestrate', method: 'captured', result: 'confirmed', notes: '' };

const paragraph = (p = 'The reference supports the finding.', refs = ['c0']) => ({ p, refs });
const saved = (fx, name) => JSON.parse(readFileSync(join(fx.folder, name), 'utf8'));
const files = fx => readdirSync(fx.folder).sort();
const item = (kind, index, code) => ({ kind, index, code });
const plan = (status, { proposal = 1, created = 0, reused = 0, items = [], lint = [] } = {}) =>
  ({ status, proposal, created, reused, items, lint });
const ask = (fx, options) => runResearchStep(fx.tickets.step, [], { ...fx.options, ...options });
const read = (fx, folder, id) => readEntry(join(fx.vault, folder, id + '.md'));
const receipt = (fx, slot = 1) => join(fx.vault, '.capture-operations', `${fx.runKey}-plan-${slot}.json`);
const clutter = 'Additional details are available in the stored text. '.repeat(6);
const hit = quote => ({ claim: 'The reference supports this example.', quote });
const page = (url, title, claims = []) => ({
  url, title, claims, domain: 'learning', topics: 'http', summary: 'The reader summary includes ' + MARKER,
  authorityTier: 'primary', authorityBasis: 'official-docs',
});

const deskCall = (fx, name, args) =>
  handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, fx.options);

async function tool(fx, name, args) {
  const response = await deskCall(fx, name, args);
  assert.equal(response.error, undefined);
  return response.result;
}

function proposal(fx) {
  const blocks = [{ quote: fx.noClaims ? 'a0' : 'c0' }];
  return {
    claims: fx.claims.map((_, n) => ({ n, verdict: 'verified' })),
    added: fx.noClaims ? [{ page: 0, quote: ADDED }] : [],
    questions: [{ title: 'Open issue', question: 'Which examples are still unresolved?', blocks: [] }],
    notes: [{ title: 'Reference finding', summary: 'The reference supports this finding.', confidence: 'medium', blocks }],
    synthesis: { title: 'Overall finding', summary: 'The reference supports the overall finding.', confidence: 'high',
      basis: 'interpretive', notes: [0], questions: [0], answer: [paragraph('The findings answer the question.', [])],
      evidence: [], recommendation: [] },
  };
}

async function fixture(t, { now = NOW, quote = QUOTE, noClaims = false, noStored = false, multiple = false, question = QUESTION_TEXT } = {}) {
  const root = realpathSync(tmpVault('rv-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  put(vault, 'source', SOURCE, { source_url: SOURCE_URL, source_type: 'article', domain: ['security', 'software-engineering'],
    topics: ['http', 'tls', 'alpha-topic', 'beta-topic', 'gamma-topic'] },
  noStored ? '' : `# Stored source\n\n${quote}\n\n${ADDED}\n\n${clutter}\n`);
  if (multiple) put(vault, 'source', OTHER, {
    source_url: OTHER_URL, source_type: 'article', domain: ['systems-infrastructure', 'security'],
    topics: ['tls', 'delta-topic', 'epsilon-topic', 'zeta-topic', 'eta-topic'],
  }, `# Other stored source\n\n${QUOTE}\n\n${clutter}\n`);
  const issued = createRun(vault, { question, slots: 1, storeText: false, liveCheck: true }, now, Buffer.from('abcdef012345', 'hex'), { version: 1 });
  const claims = noClaims ? [] : [hit(quote)];
  const pages = [page(SOURCE_URL, 'First guide', claims)];
  if (multiple) {
    pages.push(page(OTHER_URL, 'Another guide', [hit(QUOTE)]), page(MIRROR_URL, 'Mirror guide', [hit(quote)]));
    claims.push(hit(QUOTE), hit(quote));
    // The first page owns its own list, independent of the run-wide claim list.
    pages[0].claims = [hit(quote)];
  }
  const asked = [];
  const transport = {
    lookup: async address => { asked.push(address); throw new Error('unexpected lookup'); },
    request: address => { asked.push(address); throw new Error('unexpected request'); },
  };
  const options = { flag: vault, now, transport, monotonicNow: () => 0, lockWaitMs: 0 };
  const folder = join(vault, '.research-tasks', issued.runKey);
  const fx = { ...issued, root, vault, options, folder, claims, noClaims, asked,
    lock: join(vault, '.capture-operations', 'writer.lock') };
  assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages } }), ACCEPTED);
  const finished = await ask(fx);
  assert.equal(finished.status, 'complete');
  assert.deepEqual(finished.plan, plan('none', { proposal: 0 }));
  return fx;
}

async function handIn(fx, result = proposal(fx)) {
  assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.judge, result }), ACCEPTED);
  return result;
}

function snapshot(root, times = false, relative = '') {
  return readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      const key = join(relative, entry.name);
      const path = join(root, key);
      if (entry.isDirectory()) return [[key], ...snapshot(root, times, key)];
      return [[key, readFileSync(path), ...(times ? [statSync(path, { bigint: true }).mtimeNs] : [])]];
    });
}

const entryFolders = fx => readdirSync(fx.vault)
  .filter(name => ['notes', 'questions', 'sources', 'synthesis', 'snippets', 'experiments'].includes(name)).sort();
const entries = fx => entryFolders(fx).flatMap(folder => [[folder], ...snapshot(join(fx.vault, folder))]);

function quiet(answer) {
  assert.doesNotMatch(typeof answer === 'string' ? answer : JSON.stringify(answer),
    /privateResearchMarker|\d{4}-\d{2}-\d{2}-[a-z0-9]|run-abcdef012345|\/tmp\//);
}

function planFiles(fx) {
  return snapshot(fx.folder).filter(([name]) => /^plan-/.test(name));
}

async function refusal(fx, expected, { resultFiles = [RESULT], options } = {}) {
  const before = entries(fx);
  const beforeVault = snapshot(fx.vault).filter(([name]) => !name.startsWith('.research-tasks'));
  const beforeRun = snapshot(fx.folder);
  const answer = await ask(fx, options);
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.plan, expected);
  quiet(answer);
  assert.deepEqual(entries(fx), before);
  assert.deepEqual(snapshot(fx.vault).filter(([name]) => !name.startsWith('.research-tasks')), beforeVault);
  const newFiles = [...resultFiles, 'step-lease-1.json', 'step-release-1.json'];
  assert.deepEqual(files(fx), [...beforeRun.map(([name]) => name), ...newFiles].sort());
  assert.deepEqual(snapshot(fx.folder).filter(([name]) => !newFiles.includes(name)), beforeRun);
  return answer;
}

test('the plan captures two notes and a question before the synthesis with exact frontmatter and bodies', async t => {
  const fx = await fixture(t, { multiple: true });
  const result = proposal(fx);
  result.questions[0].blocks = [paragraph('What about the mirror?', ['c2'])];
  result.notes[0].blocks = [paragraph('Two sources agree.', ['c0', 'c2', 'c1']), { quote: 'c0' }];
  result.notes.push({ title: 'Further detail', summary: 'The second source adds detail.', confidence: 'low',
    blocks: [{ list: [paragraph('The second source also agrees.', ['c1'])] }] });
  Object.assign(result.synthesis, { notes: [1, 0], answer: [paragraph('The sources agree.', ['c0', 'c1'])],
    evidence: [{ quote: 'c2' }], recommendation: [paragraph('Use the documented case.', [])] });
  await handIn(fx, result);
  const response = await ask(fx);
  assert.deepEqual(response.plan, plan('complete', { created: 4 }));
  quiet(response);
  assert.equal(saved(fx, 'page-2.json').status, 'same-document');
  assert.deepEqual(saved(fx, PLAN).map(spec => spec.type), ['question', 'note', 'note', 'synthesis']);
  const { hashes, contributing, ...storedResult } = saved(fx, RESULT);
  assert.deepEqual(hashes, [['question', QUESTION, 'questions'], ['note', NOTE, 'notes'], ['note', SECOND, 'notes'],
    ['synthesis', SYNTHESIS, 'synthesis']].map(([kind, id, folder]) =>
    ({ kind, id, sha256: createHash('sha256').update(readFileSync(join(fx.vault, folder, id + '.md'))).digest('hex'), created: true })));
  assert.deepEqual(contributing, [SECOND, NOTE, QUESTION, SOURCE, OTHER]);
  assert.deepEqual(storedResult, { status: 'complete', created: [QUESTION, NOTE, SECOND, SYNTHESIS], reused: [],
    entries: { questions: [QUESTION], notes: [NOTE, SECOND], synthesis: SYNTHESIS }, items: [], lint: [] });
  const primaryTopics = ['http', 'tls', 'alpha-topic', 'beta-topic', 'gamma-topic'];
  const secondaryTopics = ['tls', 'delta-topic', 'epsilon-topic', 'zeta-topic', 'eta-topic'];
  const topics = ['http', 'tls', 'alpha-topic', 'beta-topic', 'gamma-topic', 'delta-topic', 'epsilon-topic', 'zeta-topic'];
  const domains = ['security', 'software-engineering', 'systems-infrastructure'];
  const cases = [
    ['questions', QUESTION, { type: 'question', title: 'Open issue', question: 'Which examples are still unresolved?',
      state: 'open', related: [SOURCE], domain: ['security', 'software-engineering'], topics: primaryTopics },
    '# Open issue\n\nWhat about the mirror\\? (sources: 2025-12-01-first-source)\n', [SOURCE]],
    ['notes', NOTE, { type: 'note', title: 'Reference finding', summary: 'The reference supports this finding.',
      confidence: 'medium', sources: [SOURCE, OTHER], domain: domains, topics },
    '# Reference finding\n\nTwo sources agree\\. (sources: 2025-12-01-first-source, 2025-12-01-second-source)\n\n'
      + '```text\nThe stored page says privateResearchMarker applies to the first example.\n```\nSource: 2025-12-01-first-source\n', [SOURCE, OTHER]],
    ['notes', SECOND, { type: 'note', title: 'Further detail', summary: 'The second source adds detail.', confidence: 'low',
      sources: [OTHER], domain: ['systems-infrastructure', 'security'], topics: secondaryTopics },
    '# Further detail\n\n- The second source also agrees\\. (sources: 2025-12-01-second-source)\n', [OTHER]],
    ['synthesis', SYNTHESIS, { type: 'synthesis', title: 'Overall finding', summary: 'The reference supports the overall finding.',
      confidence: 'high', synthesis_basis: 'interpretive', question: QUESTION_TEXT,
      contributing_ids: [SECOND, NOTE, QUESTION, SOURCE, OTHER], domain: domains, topics },
    '# Overall finding\n\n## Answer\n\nThe sources agree\\. (sources: 2025-12-01-first-source, 2025-12-01-second-source)\n\n'
      + '## What the pages say\n\n```text\nThe stored page says privateResearchMarker applies to the first example.\n```\nSource: 2025-12-01-first-source\n\n'
      + '## Recommendation\n\nUse the documented case\\.\n\n## Entries of this run\n\n- 2026-01-02-further-detail\n- 2026-01-02-reference-finding\n- 2026-01-02-open-issue\n',
    [SOURCE, OTHER, SECOND, NOTE, QUESTION]],
  ];
  for (const [folder, id, fields, body, cited] of cases) {
    const entry = read(fx, folder, id);
    const expected = { related: [], ...fields, created: DAY, verifications: [CAPTURED] };
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, entry.data[key]])), expected, id);
    assert.equal(entry.body, body, id);
    assert.deepEqual(extractCitations(entry.body).map(row => row.value), cited, id);
  }
});

for (const [name, input, escaped] of [
  ['asterisks', '*bold*', '\\*bold\\*'],
  ['underscores', '_x_', '\\_x\\_'],
  ['a heading marker', 'Text # h', 'Text \\# h'],
  ['a bullet marker', 'Text - x', 'Text \\- x'],
  ['an ordered-list marker', 'Text 1. x', 'Text 1\\. x'],
  ['a blockquote marker', 'Text > x', 'Text \\> x'],
  ['brackets and parentheses', '[a] (b)', '\\[a\\] \\(b\\)'],
  ['a colon', 'Key: value', 'Key\\: value'],
  ['a trailing backslash', 'Text \\', 'Text \\\\'],
  ['four leading spaces', '    Indented words', 'Indented words'],
]) {
  test(`paragraphs, list items and cut wording keep ${name} literal`, async t => {
    const fx = await fixture(t);
    const result = proposal(fx);
    result.claims[0] = { n: 0, verdict: 'cut', claim: input, reason: 'says-more' };
    result.notes[0].blocks = [paragraph(input), { list: [paragraph(input, [])] }, { quote: 'c0' }];
    await handIn(fx, result);
    assert.equal((await ask(fx)).plan.status, 'complete');
    const { body } = read(fx, 'notes', NOTE);
    assert.equal(body, '# Reference finding\n\n' + escaped + ' (sources: 2025-12-01-first-source)\n\n- ' + escaped
      + '\n\n' + escaped + '\n\n```text\nThe stored page says privateResearchMarker applies to the first example.\n```\nSource: 2025-12-01-first-source\n');
  });
}

test('a paragraph trims trailing spaces before appending its source references', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.notes[0].blocks = [paragraph('A cited paragraph   ')];
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(read(fx, 'notes', NOTE).body,
    '# Reference finding\n\nA cited paragraph (sources: 2025-12-01-first-source)\n');
});

test('a fenced stored quote and code use longer fences and leave following prose outside', async t => {
  const quote = 'A stored privateResearchMarker example contains ```, ````, and ``````` together.';
  const fx = await fixture(t, { quote });
  const result = proposal(fx);
  result.notes[0].blocks.push({ language: 'js', code: '~~~\u2028```\r``\nMore code\u2029next line' }, paragraph('Outside the fence.'));
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(saved(fx, 'quotes-0.json')[0].quote, quote);
  assert.equal(read(fx, 'notes', NOTE).body,
    '# Reference finding\n\n````````text\nA stored privateResearchMarker example contains ```, ````, and ``````` together.\n````````\n'
    + 'Source: 2025-12-01-first-source\n\n``````js\n~~~\n`````\nMore code\nnext line\n``````\n\nOutside the fence\\. (sources: 2025-12-01-first-source)\n');
});

test('a question with no blocks stores just its title heading', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(read(fx, 'questions', QUESTION).body, '# Open issue\n');
});

test('a question with no source stores an empty domain list', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.deepEqual(read(fx, 'questions', QUESTION).data.domain, []);
});

function setSavedQuote(fx, quote) {
  const evidence = saved(fx, 'quotes-0.json');
  evidence[0].quote = quote;
  writeFileSync(join(fx.folder, 'quotes-0.json'), JSON.stringify(evidence) + '\n');
}

test('a c0 quotation uses the saved quote when the reader claim quote differs', async t => {
  const fx = await fixture(t);
  const quote = 'The quote evidence has different wording from the reader hand-in.';
  setSavedQuote(fx, quote);
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(read(fx, 'notes', NOTE).body,
    '# Reference finding\n\n```text\nThe quote evidence has different wording from the reader hand-in.\n```\nSource: 2025-12-01-first-source\n');
});

test('a saved quote with a split fence closer keeps the source citation outside its fence', async t => {
  const fx = await fixture(t);
  setSavedQuote(fx, 'The opening words\u2028```\r``\nThe remaining words.');
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(read(fx, 'notes', NOTE).body,
    '# Reference finding\n\n``````text\nThe opening words\n`````\nThe remaining words.\n``````\nSource: 2025-12-01-first-source\n');
});

const swallowedQuote = 'The privateResearchMarker quote ends in <code';
const swallowingBlock = { code: '>\n</code>', language: 'text' };
for (const [name, quote, following = []] of [
  ['an ID inside the quoted text', 'The privateResearchMarker quote mentions 2025-01-01-unplanned-id in passing.'],
  ['a lone HTML code tag inside the quoted text', 'The privateResearchMarker quote contains an opening <code> tag.'],
  ['an HTML pre tag closed in a later fence', 'The privateResearchMarker quote contains an opening <pre> tag.',
    [{ code: 'The later fenced text closes it.</pre>', language: 'text' }, paragraph('An additional source citation.')]],
]) {
  test(`the plan accepts ${name} when the citation sets agree`, async t => {
    const fx = await fixture(t, { quote });
    const result = proposal(fx);
    result.notes[0].blocks.push(...following);
    await handIn(fx, result);
    assert.equal((await ask(fx)).plan.status, 'complete');
    const { body } = read(fx, 'notes', NOTE);
    assert.ok(body.includes(quote));
    assert.deepEqual(extractCitations(body).map(row => row.value), [SOURCE]);
  });
}

test('the plan refuses when the scanner reads the only written source citation nowhere', async t => {
  const fx = await fixture(t, { quote: swallowedQuote });
  const result = proposal(fx);
  result.notes[0].blocks.push(swallowingBlock);
  await handIn(fx, result);
  await refusal(fx, plan('refused', { items: [item('note', 0, 'citation-mismatch')] }));
});

test('the plan refuses when the scanner reads an extra ID as well as the written source citation', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  const extra = '2025-01-01-unplanned-id';
  // The HTML span removes the short fence's closer and the long fence's opener.
  const opening = '<code>';
  const closing = '</code>\n```\n' + extra + '\n````';
  result.notes[0].blocks.push({ code: opening, language: 'text' }, { code: closing, language: 'text' });
  const body = '# Reference finding\n\n```text\n' + QUOTE + '\n```\nSource: ' + SOURCE
    + '\n\n```text\n' + opening + '\n```\n\n`````text\n' + closing + '\n`````\n';
  assert.deepEqual(extractCitations(body).map(row => row.value), [SOURCE, extra]);
  await handIn(fx, result);
  await refusal(fx, plan('refused', { items: [item('note', 0, 'citation-mismatch')] }));
});

test('the plan refuses a scanned URL for an existing source when HTML tags straddle a paragraph', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.notes[0].blocks.push({ code: '<code>', language: 'text' }, paragraph('A separate paragraph.', []),
    { code: '</code>\n```\n' + OTHER_URL + '\n````', language: 'text' });
  // The URL already identifies a source, but the plan should cite only the explicit reference.
  put(fx.vault, 'source', OTHER, { source_url: OTHER_URL, source_type: 'article' });
  await handIn(fx, result);
  await refusal(fx, plan('refused', { items: [item('note', 0, 'citation-mismatch')] }));
});

test('the plan writes python as the code fence language', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.notes[0].blocks.push({ code: 'print("example")', language: 'python' });
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.ok(read(fx, 'notes', NOTE).body.includes('\n```python\nprint("example")\n```\n'));
});

for (const kind of ['quote', 'code block']) {
  test(`the plan refuses the run key in a fenced ${kind} before capture`, async t => {
    const fx = await fixture(t, kind === 'quote' ? { quote: 'The stored quote mentions run-abcdef012345 in passing.' } : {});
    const result = proposal(fx);
    if (kind === 'code block') result.notes[0].blocks.push({ code: fx.runKey, language: 'text' });
    await handIn(fx, result);
    await refusal(fx, plan('refused', { items: [item('note', 0, 'citation-mismatch')] }));
  });
}

for (const [field, setPath] of [
  ['question title', (p, path) => { p.questions[0].title = path; }],
  ['question text', (p, path) => { p.questions[0].question = path; }],
  ['note title', (p, path) => { p.notes[0].title = path; }],
  ['note summary', (p, path) => { p.notes[0].summary = path; }],
  ['synthesis title', (p, path) => { p.synthesis.title = path; }],
  ['synthesis summary', (p, path) => { p.synthesis.summary = path; }],
  ['cut wording', (p, path) => { p.claims[0] = { n: 0, verdict: 'cut', claim: path, reason: 'says-more' }; }],
  ['added quote', (p, path) => { p.added = [{ page: 0, quote: path }]; p.notes[0].blocks.push({ quote: 'a0' }); }],
  ['question paragraph', (p, path) => { p.questions[0].blocks.push(paragraph(path)); }],
  ['note paragraph', (p, path) => { p.notes[0].blocks.push(paragraph(path)); }],
  ['list item paragraph', (p, path) => { p.notes[0].blocks.push({ list: [paragraph(path)] }); }],
  ['code text', (p, path) => { p.notes[0].blocks.push({ code: path, language: 'text' }); }],
  ...['answer', 'evidence', 'recommendation'].map(section =>
    [section + ' paragraph', (p, path) => { p.synthesis[section] = [paragraph(path)]; }]),
]) {
  for (const [absolute, inside] of [[true, false], [false, false], [true, true], [false, true]]) {
    const location = inside ? 'inside' : 'outside';
    test(`an ${absolute ? 'absolute' : 'explicitly relative'} path as the whole ${field} opens no marker file ${location} the vault`, async t => {
      const markerBytes = 'private bytes that must never appear in an entry';
      const fx = await fixture(t);
      const marker = join(inside ? fx.vault : fx.root, location + ' marker file name.txt');
      const value = absolute ? marker : relative(process.cwd(), marker);
      writeFileSync(marker, markerBytes);
      const result = proposal(fx);
      if (field === 'added quote') {
        const source = read(fx, 'sources', SOURCE);
        put(fx.vault, 'source', SOURCE, source.data, source.body + '\n' + value + '\n');
      }
      setPath(result, value);
      let answer;
      const opened = await watchFileOpens(t, async () => {
        await handIn(fx, result);
        answer = await ask(fx);
      });
      assert.equal(answer.plan.status, 'complete');
      for (const spec of saved(fx, PLAN)) {
        for (const key of ['url', 'contentFile', 'storeBody', 'content', 'contentBytes', 'contentHash', 'force', 'scaffold'])
          assert.equal(Object.hasOwn(spec, key), false, key);
      }
      assert.deepEqual(opened.filter(([, path]) => path === value || resolve(path) === marker || resolve(fx.vault, path) === marker), []);
      for (const [, bytes] of entries(fx)) if (bytes) assert.doesNotMatch(bytes.toString(), /private bytes that must never appear/);
      assert.equal(readFileSync(marker, 'utf8'), markerBytes);
    });
  }
}

async function withoutNetwork(t, step) {
  const calls = [];
  const mocks = [
    [dns, 'lookup', 'dns.lookup'], [dns.promises, 'lookup', 'dns.promises.lookup'],
    [net.Socket.prototype, 'connect', 'net.Socket.prototype.connect'], [https, 'request', 'https.request'],
  ].map(([api, method, name]) => t.mock.method(api, method, () => {
    calls.push(name);
    throw new Error('network call blocked by the test');
  }));
  syncBuiltinESMExports();
  try { return await step(); }
  finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(calls, []);
  }
}

test('an added quote found in stored text is recorded for the run and used verbatim without transport', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.added.push({ page: 0, quote: ADDED });
  result.notes[0].blocks = [{ quote: 'a0' }];
  await handIn(fx, result);
  assert.equal((await withoutNetwork(t, () => ask(fx))).plan.status, 'complete');
  assert.equal(read(fx, 'notes', NOTE).body, '# Reference finding\n\n```text\nAnother privateResearchMarker sentence can be verified using stored text.\n```\nSource: 2025-12-01-first-source\n');
  const rows = read(fx, 'sources', SOURCE).data.verifications.filter(row => row.method === 'quote-matched');
  assert.equal(rows.length, 2);
  assert.ok(rows[0].notes.endsWith(QUOTE));
  const row = rows[1];
  assert.deepEqual({ ...row, notes: undefined }, { date: DAY, by_type: 'agent', by_id: 'research-orchestrate',
    method: 'quote-matched', result: 'inconclusive', notes: undefined });
  assert.match(row.notes, /run-abcdef012345: Another privateResearchMarker sentence/);
  assert.deepEqual(fx.asked, []);
});

for (const [name, options] of [['an absent quote', { noClaims: true }], ['a source without stored text', { noClaims: true, noStored: true }]]) {
  test(`added claims refuse ${name} without transport or capture`, async t => {
    const fx = await fixture(t, options);
    const result = proposal(fx);
    if (!options.noStored) result.added[0].quote = MISS;
    await handIn(fx, result);
    await withoutNetwork(t, () => refusal(fx, plan('refused', { items: [item('added', 0, 'quote-not-found')] })));
    assert.deepEqual(fx.asked, []);
  });
}

test('an added quote cannot omit U+FFFE from stored text', async t => {
  const fx = await fixture(t, { noClaims: true, noStored: true });
  const pageText = ADDED.replace('privateResearchMarker', 'private\uFFFEResearchMarker');
  const source = read(fx, 'sources', SOURCE);
  put(fx.vault, 'source', SOURCE, source.data, `# Stored source\n\n${pageText}\n\n${clutter}\n`);
  const path = join(fx.vault, 'sources', SOURCE + '.md');
  const before = readFileSync(path);
  assert.ok(before.includes(Buffer.from(pageText)));
  await handIn(fx);
  await refusal(fx, plan('refused', { items: [item('added', 0, 'quote-not-found')] }));
  assert.deepEqual(readFileSync(path), before);
});

test('an added quote already recorded by another run is usable without adding a row', async t => {
  const fx = await fixture(t);
  const beforeSource = read(fx, 'sources', SOURCE);
  const quoteHash = createHash('sha256').update(ADDED).digest('hex').slice(0, 8);
  put(fx.vault, 'source', SOURCE, { ...beforeSource.data, verifications: [...beforeSource.data.verifications, {
    date: DAY, by_type: 'agent', by_id: 'research-orchestrate', method: 'quote-matched', result: 'inconclusive',
    notes: quoteHash + ' L5@01234567 run-0123456789ab: ' + ADDED,
  }] }, beforeSource.body);
  const prior = readFileSync(join(fx.vault, 'sources', SOURCE + '.md'));
  const result = proposal(fx);
  result.added = [{ page: 0, quote: ADDED }];
  result.notes[0].blocks = [{ quote: 'a0' }];
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(read(fx, 'notes', NOTE).body,
    '# Reference finding\n\n```text\nAnother privateResearchMarker sentence can be verified using stored text.\n```\nSource: 2025-12-01-first-source\n');
  assert.deepEqual(readFileSync(join(fx.vault, 'sources', SOURCE + '.md')), prior);
});

test('a found added quote stays recorded when a later added quote refuses the plan', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.added = [{ page: 0, quote: ADDED }, { page: 0, quote: MISS }];
  await handIn(fx, result);
  const before = snapshot(fx.vault);
  const answer = await ask(fx);
  assert.deepEqual(answer.plan, plan('refused', { items: [item('added', 1, 'quote-not-found')] }));
  const newWrites = new Set([join('sources', SOURCE + '.md'), '.vault-manifest.json', join('_index', 'manifest-stamp.json'),
    ...[RESULT, 'step-lease-1.json', 'step-release-1.json'].map(name => join('.research-tasks', fx.runKey, name))]);
  const after = snapshot(fx.vault);
  if (!before.some(([name]) => name === '_index')) {
    assert.deepEqual(after.filter(([name]) => name.startsWith('_index' + sep)).map(([name]) => name),
      [join('_index', 'manifest-stamp.json')]);
    newWrites.add('_index');
  }
  const unchanged = state => state.filter(([name]) => !newWrites.has(name));
  assert.deepEqual(unchanged(after), unchanged(before));
  assert.match(read(fx, 'sources', SOURCE).data.verifications.at(-1).notes, /run-abcdef012345: Another privateResearchMarker sentence/);
});

const sourcePath = (fx, id) => join(fx.vault, 'sources', id + '.md');
const matchNotes = (fx, id) => (read(fx, 'sources', id).data.verifications || [])
  .filter(row => row.method === 'quote-matched').map(row => row.notes);

function setQuoteBody(fx, id, ...quotes) {
  const { data } = read(fx, 'sources', id);
  put(fx.vault, 'source', id, data, quotes.length ? `# Stored source\n\n${quotes.join('\n\n')}\n\n${clutter}\n` : '');
}

function unnamedPath(fx) {
  put(fx.vault, 'note', UNNAMED);
  return join(fx.vault, 'notes', UNNAMED + '.md');
}

async function addedRefusal(t, fx, added, missing, changedSources, methods = []) {
  const result = { ...proposal(fx), added };
  await handIn(fx, result);
  const before = snapshot(fx.root);
  const allowed = new Set([
    join('vault', MANIFEST), join('vault', '_index', 'manifest-stamp.json'),
    ...changedSources.map(id => relative(fx.root, sourcePath(fx, id))),
    ...[RESULT, 'step-lease-1.json', 'step-release-1.json'].map(name => relative(fx.root, join(fx.folder, name))),
  ]);
  if (!before.some(([name]) => name === join('vault', '_index'))) allowed.add(join('vault', '_index'));
  const access = await watchFs(t, methods, async () => {
    const answer = await withoutNetwork(t, () => ask(fx));
    assert.equal(answer.status, 'complete');
    assert.deepEqual(answer.plan, plan('refused', { items: missing.map(index => item('added', index, 'quote-not-found')) }));
    quiet(answer);
  });
  const unchanged = state => state.filter(([name]) => !allowed.has(name));
  assert.deepEqual(unchanged(snapshot(fx.root)), unchanged(before));
  assert.deepEqual(fx.asked, []);
  return access;
}

const addedAcrossSources = [{ page: 0, quote: ADDED }, { page: 1, quote: EXTRA }, { page: 0, quote: MISS }];

test('three added quotes on two sources scan the vault twice', async t => {
  const fx = await fixture(t, { multiple: true });
  setQuoteBody(fx, OTHER, QUOTE, EXTRA);
  const unnamed = unnamedPath(fx);
  const access = await addedRefusal(t, fx, addedAcrossSources, [2], [SOURCE, OTHER], ['readFileSync']);
  assert.equal(access.filter(([, path]) => path === unnamed).length, 2);
});

test('added quotes on two sources publish one manifest', async t => {
  const fx = await fixture(t, { multiple: true });
  setQuoteBody(fx, OTHER, QUOTE, EXTRA);
  const access = await addedRefusal(t, fx, addedAcrossSources, [2], [SOURCE, OTHER], ['renameSync']);
  assert.equal(access.filter(([, , dest]) => dest === join(fx.vault, MANIFEST)).length, 1);
});

test('added quotes keep their places when they are checked by source', async t => {
  const fx = await fixture(t, { multiple: true });
  setQuoteBody(fx, OTHER, QUOTE, EXTRA);
  await addedRefusal(t, fx, [...addedAcrossSources, { page: 1, quote: MISS }], [2, 3], [SOURCE, OTHER]);
});

test("a source without stored text leaves the other source's quote found", async t => {
  const fx = await fixture(t, { multiple: true });
  setQuoteBody(fx, SOURCE);
  setQuoteBody(fx, OTHER, QUOTE, EXTRA);
  await addedRefusal(t, fx, [{ page: 0, quote: ADDED }, { page: 1, quote: EXTRA }], [0], [OTHER]);
  assert.equal(matchNotes(fx, OTHER).filter(note => note.endsWith(EXTRA)).length, 1);
});

test('two added quotes on one source leave their rows in the order of the proposal', async t => {
  const fx = await fixture(t);
  setQuoteBody(fx, SOURCE, QUOTE, ADDED, EXTRA);
  await handIn(fx, { ...proposal(fx), added: [{ page: 0, quote: EXTRA }, { page: 0, quote: ADDED }] });
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.deepEqual(matchNotes(fx, SOURCE).slice(1).map(note => note.split(': ').at(-1)), [EXTRA, ADDED]);
});

function interleavedQuoteCheck(fx, beforeSecondSource) {
  setQuoteBody(fx, SOURCE, QUOTE, ADDED, EXTRA);
  setQuoteBody(fx, OTHER, QUOTE, ADDED, EXTRA);
  const result = { ...proposal(fx), added: [
    { page: 0, quote: ADDED }, { page: 1, quote: ADDED }, { page: 0, quote: EXTRA }, { page: 1, quote: EXTRA },
  ] };
  const finished = { finishedRows: [SOURCE, OTHER].map(sourceId => ({ status: 'reused', sourceId })) };
  let claims = 0;
  const ctx = { assertClaim() { if (++claims === 2) beforeSecondSource(); }, runKey: fx.runKey, now: DAY };
  return () => writeToVault(fx.vault, 'added-quotes-test', held => checkAddedQuotes(ctx, held, result, finished));
}

test('added quotes keep the source error when manifest publication also fails', async t => {
  const fx = await fixture(t, { multiple: true });
  let unreadable = false;
  const check = interleavedQuoteCheck(fx, () => { unreadable = true; });
  const unchanged = () => snapshot(fx.root).filter(([name]) => name !== relative(fx.root, sourcePath(fx, SOURCE)));
  const before = unchanged();
  const sourceError = Object.assign(new Error('source read refused'), { code: 'EACCES' });
  const originalRead = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (unreadable && path === sourcePath(fx, OTHER)) throw sourceError;
    return originalRead(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(check, error => {
      assert.equal(error.code, 'EACCES');
      assert.equal(error.cause, sourceError);
      assert.equal(error.message.split('\n')[0], `${sourcePath(fx, OTHER)}: source read refused`);
      assert.match(error.message, /\nthe change is saved, but the manifest is not: .*source read refused\. Run research-vault manifest --rebuild; do not repeat the command$/);
      return true;
    });
  } finally {
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(unchanged(), before);
});

test('added quote rows from an earlier source stay after a later source fails', async t => {
  const fx = await fixture(t, { multiple: true });
  const check = interleavedQuoteCheck(fx, () => { throw new Error('claim lost'); });
  const later = sourcePath(fx, OTHER);
  const before = readFileSync(later);
  await assert.rejects(check, { message: 'claim lost' });
  assert.deepEqual(matchNotes(fx, SOURCE).slice(1).map(note => note.split(': ').at(-1)), [ADDED, EXTRA]);
  assert.deepEqual(readFileSync(later), before);
});

test('failed manifest publication leaves a shared claim error unchanged', async t => {
  const claimError = new Error('claim lost');
  for (const _ of [1, 2]) {
    const fx = await fixture(t, { multiple: true });
    const check = interleavedQuoteCheck(fx, () => {
      const path = join(fx.vault, MANIFEST);
      rmSync(path, { force: true });
      mkdirSync(path);
      throw claimError;
    });
    await assert.rejects(check, error => error === claimError);
  }
  assert.equal(claimError.message, 'claim lost');
});

test('added quotes whose rows are there publish no manifest', async t => {
  const fx = await fixture(t);
  setQuoteBody(fx, SOURCE, QUOTE, ADDED, EXTRA);
  const unnamed = unnamedPath(fx);
  const result = { ...proposal(fx), added: [{ page: 0, quote: ADDED }, { page: 0, quote: EXTRA }] };
  const finished = { finishedRows: [{ status: 'reused', sourceId: SOURCE }] };
  const check = async () => {
    const { result: answers, refused } = await writeToVault(fx.vault, 'added-quotes-test', held =>
      checkAddedQuotes({ assertClaim() {}, runKey: fx.runKey, now: DAY }, held, result, finished));
    assert.equal(refused, undefined);
    assert.deepEqual(answers.map(({ found }) => found), [true, true]);
  };
  await check();
  const before = snapshot(fx.root);
  const access = await watchFs(t, ['readFileSync', 'renameSync'], check);
  assert.deepEqual(snapshot(fx.root), before);
  assert.equal(access.filter(([op, path]) => op === 'readFileSync' && path === unnamed).length, 1);
  assert.equal(access.filter(([op, , dest]) => op === 'renameSync' && dest === join(fx.vault, MANIFEST)).length, 0);
});

test('a plan crossing UTC midnight uses the run day for entry IDs and created dates', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  assert.deepEqual((await ask(fx, { now: NEXT })).plan, plan('complete', { created: 3 }));
  for (const [folder, id] of [['questions', QUESTION], ['notes', NOTE], ['synthesis', SYNTHESIS]]) {
    const entry = read(fx, folder, id);
    assert.equal(entry.id, id);
    assert.equal(entry.data.created, DAY);
  }
});

test('a writer lock held during capture returns pending lock-busy and the next call completes', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  const warnings = [];
  let held;
  const answer = await ask(fx, {
    lockWarning: line => warnings.push(line),
    lockWaitMs: 1, lockPollMs: 0,
    captureEvent(point) {
      if (point !== 'before-lock') return;
      mkdirSync(fx.lock);
      writeFileSync(join(fx.lock, 'owner.json'), JSON.stringify({
        operationId: 'other', pid: process.pid, vault: fx.vault, started: '2026-01-01T00:00:00Z',
      }));
      held = snapshot(fx.lock);
    },
    event(point) {
      if (point !== 'waiting-for-writer-lock') return;
      assert.deepEqual(snapshot(fx.lock), held);
      rmSync(fx.lock, { recursive: true });
    },
  });
  assert.equal(answer.status, 'lock-busy');
  assert.deepEqual(answer.plan, plan('pending'));
  quiet(answer);
  assert.match(warnings[0], /--ack-no-writers/);
  assert.equal(existsSync(join(fx.folder, RESULT)), false);
  assert.equal(existsSync(receipt(fx)), false);
  assert.deepEqual(entries(fx), before);
  assert.deepEqual((await ask(fx)).plan, plan('complete', { created: 3 }));
});

const blockArtifact = point => {
  if (point === 'artifact') throw Object.assign(new Error(MARKER), { code: 'EEXIST' });
};

test('a receipt interrupted during publication retries the same operation and completes', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  const first = await ask(fx, { captureEvent: blockArtifact });
  assert.equal(first.status, 'more');
  assert.deepEqual(first.plan, plan('pending'));
  quiet(first);
  assert.equal(saved(fx, PROGRESS), true);
  assert.equal(existsSync(join(fx.folder, RESULT)), false);
  assert.deepEqual(entries(fx), before);
  const interruptedPlan = readFileSync(join(fx.folder, PLAN));
  const original = JSON.parse(readFileSync(receipt(fx)));
  assert.equal(original.phase, 'needs-repair');
  assert.deepEqual((await ask(fx)).plan, plan('complete', { created: 3 }));
  assert.deepEqual(readFileSync(join(fx.folder, PLAN)), interruptedPlan);
  const finished = JSON.parse(readFileSync(receipt(fx)));
  assert.equal(finished.operationId, original.operationId);
  assert.equal(finished.inputDigest, original.inputDigest);
  assert.equal(finished.phase, 'complete');
});

test('a receipt still incomplete after the one retry needs repair', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  const options = { captureEvent: blockArtifact };
  assert.equal((await ask(fx, options)).status, 'more');
  const answer = await ask(fx, options);
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'incomplete')] }));
  quiet(answer);
  assert.deepEqual(entries(fx), before);
  assert.deepEqual(await ask(fx), answer);
});

function takeNoteId(fx) {
  put(fx.vault, 'note', NOTE, { sources: [SOURCE], confidence: 'high', summary: MARKER }, '# Existing note\n');
}

test('a taken note id refuses the whole plan and the next proposal uses the next plan and operation IDs', async t => {
  const fx = await fixture(t);
  takeNoteId(fx);
  const result = proposal(fx);
  result.synthesis.notes = [];
  result.synthesis.answer[0].refs = ['c0'];
  result.synthesis.basis = 'primary-rollup';
  await handIn(fx, result);
  await refusal(fx, plan('refused', { items: [item('note', 0, 'id-taken')] }), { resultFiles: [PLAN, RESULT] });
  result.notes[0].title = 'Further detail';
  await handIn(fx, result);
  assert.deepEqual((await ask(fx)).plan, plan('complete', { proposal: 2, created: 3 }));
  assert.equal(saved(fx, 'plan-2.json')[1].title, 'Further detail');
  assert.equal(JSON.parse(readFileSync(receipt(fx, 2))).operationId, 'run-abcdef012345-plan-2');
  assert.equal(existsSync(receipt(fx)), false);
});

test('a broken reference anywhere in the vault gives manifest-io after publication', async t => {
  const fx = await fixture(t);
  put(fx.vault, 'note', '2025-11-01-broken', { sources: ['2025-11-01-missing'], confidence: 'medium', summary: MARKER });
  await handIn(fx);
  const manifest = readFileSync(join(fx.vault, '.vault-manifest.json'));
  const answer = await ask(fx);
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'manifest-io')] }));
  quiet(answer);
  assert.equal(read(fx, 'notes', NOTE).id, NOTE);
  assert.deepEqual(readFileSync(join(fx.vault, '.vault-manifest.json')), manifest);
});

test('a pre-existing plan with noncanonical bytes gives input-changed', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  await assert.rejects(ask(fx, { event(point) { if (point === 'after-plan-file') throw new Error('stop'); } }), /stop/);
  const file = join(fx.folder, PLAN);
  const changed = readFileSync(file, 'utf8') + ' ';
  writeFileSync(file, changed);
  const before = entries(fx);
  const answer = await ask(fx);
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'input-changed')] }));
  assert.equal(readFileSync(file, 'utf8'), changed);
  assert.equal(existsSync(receipt(fx)), false);
  assert.deepEqual(entries(fx), before);
});

test('a saved plan cannot add a file input before capture', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  await assert.rejects(ask(fx, { event(point) { if (point === 'after-plan-file') throw new Error('stop'); } }), /stop/);
  const marker = join(fx.vault, 'inside marker file name.txt');
  writeFileSync(marker, MARKER);
  const specs = saved(fx, PLAN);
  specs[0].contentFile = marker;
  writeFileSync(join(fx.folder, PLAN), JSON.stringify(specs) + '\n');
  const before = entries(fx);
  let answer;
  const opened = await watchFileOpens(t, async () => { answer = await ask(fx); });
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'input-changed')] }));
  assert.deepEqual(opened.filter(([, path]) => path === marker), []);
  assert.equal(existsSync(receipt(fx)), false);
  assert.deepEqual(entries(fx), before);
  assert.equal(readFileSync(marker, 'utf8'), MARKER);
});

test('a prohibited question in the run record stops the plan before it creates any entry', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  writeFileSync(join(fx.folder, 'run.json'), JSON.stringify({ ...saved(fx, 'run.json'), question: 'off' }) + '\n');
  await refusal(fx, plan('needs-repair', { items: [item('plan', 0, 'invalid-value')] }));
});

for (const partial of [false, true]) {
  test(`a source removed after ${partial ? 'an interrupted capture' : 'the plan file is written'} needs input repair`, async t => {
    const fx = await fixture(t);
    const proposal = await handIn(fx);
    if (partial) assert.equal((await ask(fx, { captureEvent: blockArtifact })).status, 'more');
    else await assert.rejects(ask(fx, { event(point) { if (point === 'after-plan-file') throw new Error('stop'); } }), /stop/);
    rmSync(join(fx.vault, 'sources', SOURCE + '.md'));
    const before = entries(fx);
    const answer = await ask(fx);
    assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'input-changed')] }));
    assert.deepEqual(entries(fx), before);
    assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.judge, result: proposal }),
      { content: [{ type: 'text', text: 'refused: slot-closed' }], isError: true });
    assert.equal(existsSync(join(fx.folder, 'proposal-2.json')), false);
  });
}

for (const [name, change] of [
  ['deleted', path => rmSync(path)],
  ['made unparseable', path => writeFileSync(path, '---\n' + MARKER + '\n')],
  ['made ambiguous', (_path, fx) => put(fx.vault, 'question', SOURCE, { question: QUESTION_TEXT, state: 'open' })],
]) {
  test(`a cited source ${name} after writing the plan in the same call needs input repair`, async t => {
    const fx = await fixture(t);
    const result = await handIn(fx);
    let beforeCapture;
    const answer = await ask(fx, { event(point) {
      if (point === 'after-plan-file') {
        change(join(fx.vault, 'sources', SOURCE + '.md'), fx);
        beforeCapture = entries(fx);
      }
    } });
    assert.equal(answer.status, 'complete');
    const items = [item('plan', 0, 'input-changed')];
    assert.deepEqual(answer.plan, plan('needs-repair', { items }));
    assert.deepEqual(saved(fx, RESULT).items, items);
    assert.deepEqual(entries(fx), beforeCapture);
    assert.equal(existsSync(receipt(fx)), false);
    const beforeHandIn = snapshot(fx.folder);
    assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.judge, result }),
      { content: [{ type: 'text', text: 'refused: slot-closed' }], isError: true });
    assert.deepEqual(snapshot(fx.folder), beforeHandIn);
  });
}

test('a source with damaged frontmatter after an interrupted capture needs input repair', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  assert.equal((await ask(fx, { captureEvent: blockArtifact })).status, 'more');
  assert.equal(JSON.parse(readFileSync(receipt(fx))).phase, 'needs-repair');
  writeFileSync(join(fx.vault, 'sources', SOURCE + '.md'), '---\n' + MARKER + '\n');
  const before = entries(fx);
  const answer = await ask(fx);
  assert.equal(answer.status, 'complete');
  const items = [item('plan', 0, 'input-changed')];
  assert.deepEqual(answer.plan, plan('needs-repair', { items }));
  assert.deepEqual(saved(fx, RESULT).items, items);
  assert.deepEqual(entries(fx), before);
  assert.deepEqual(await ask(fx), answer);
});

for (const [name, change] of [
  ['removed', path => rmSync(path)],
  ['damaged', path => writeFileSync(path, '---\n' + MARKER + '\n')],
]) {
  test(`a cited source ${name} before the plan is built needs input repair`, async t => {
    const fx = await fixture(t);
    await handIn(fx);
    change(join(fx.vault, 'sources', SOURCE + '.md'));
    assert.equal(existsSync(join(fx.folder, PLAN)), false);
    const answer = await refusal(fx, plan('needs-repair', { items: [item('plan', 0, 'input-changed')] }));
    assert.deepEqual(await ask(fx), answer);
  });
}

test('changed capture inputs in the receipt give input-changed without a retry', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  assert.equal((await ask(fx, { captureEvent: blockArtifact })).status, 'more');
  const prior = JSON.parse(readFileSync(receipt(fx)));
  const changed = JSON.stringify({ ...prior, inputDigest: 'sha256:' + '0'.repeat(64) });
  writeFileSync(receipt(fx), changed);
  const answer = await ask(fx);
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'input-changed')] }));
  assert.equal(readFileSync(receipt(fx), 'utf8'), changed);
  assert.deepEqual(entries(fx), before);
});

test('an unreadable operation receipt gives receipt-io before any entry is captured', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  writeFileSync(receipt(fx), '{' + MARKER);
  await refusal(fx, plan('needs-repair', { items: [item('plan', 0, 'receipt-io')] }), { resultFiles: [PLAN, RESULT] });
});

test('an artifact write failure takes precedence over an incomplete receipt', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  const answer = await ask(fx, {
    captureEvent(point) { if (point === 'artifact') throw Object.assign(new Error(MARKER), { code: 'EACCES' }); },
  });
  assert.deepEqual(answer.plan, plan('needs-repair', { items: [item('plan', 0, 'artifact-io')] }));
  quiet(answer);
  assert.equal(existsSync(join(fx.folder, PROGRESS)), false);
  assert.equal(JSON.parse(readFileSync(receipt(fx))).phase, 'needs-repair');
  assert.deepEqual(entries(fx), before);
});

test('the plan reports an invalid controlled source value only by its item code', async t => {
  const fx = await fixture(t);
  const source = read(fx, 'sources', SOURCE);
  put(fx.vault, 'source', SOURCE, { ...source.data, domain: [MARKER] }, source.body);
  const result = proposal(fx);
  result.synthesis.notes = [];
  result.synthesis.answer[0].refs = ['c0'];
  await handIn(fx, result);
  await refusal(fx, plan('refused', { items: [item('note', 0, 'invalid-value'), item('synthesis', 0, 'invalid-value')] }),
    { resultFiles: [PLAN, RESULT] });
});

test('an accepted proposal is checked again even when the edited envelope hash is valid', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const envelope = saved(fx, PROPOSAL);
  envelope.result.notes[0].blocks = [paragraph('This note has no reference.', [])];
  envelope.resultSha256 = createHash('sha256').update(JSON.stringify(envelope.result)).digest('hex');
  writeFileSync(join(fx.folder, PROPOSAL), JSON.stringify(envelope));
  await refusal(fx, plan('needs-repair', { items: [item('plan', 0, 'bad-proposal-file')] }));
});

test('malformed proposal JSON receives a plan result without creating entries', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  writeFileSync(join(fx.folder, PROPOSAL), '{"privateResearchMarker":');
  await refusal(fx, plan('needs-repair', { items: [item('plan', 0, 'bad-proposal-file')] }));
});

for (const point of ['after-plan-file', 'after-plan-capture', 'after-plan-result']) {
  test(`stopping at ${point} and asking again produces the uninterrupted plan, entries and answer`, async t => {
    const baseline = await fixture(t);
    await handIn(baseline);
    const want = await ask(baseline);
    const fx = await fixture(t);
    await handIn(fx);
    let stopped = false;
    await assert.rejects(ask(fx, { event(name) {
      if (name === point) {
        stopped = true;
        throw new Error('stop');
      }
    } }), /stop/);
    assert.equal(stopped, true);
    assert.equal(existsSync(join(fx.folder, PLAN)), true);
    assert.equal(existsSync(receipt(fx)), point !== 'after-plan-file');
    assert.equal(existsSync(join(fx.folder, RESULT)), point === 'after-plan-result');
    assert.deepEqual(await ask(fx), want);
    assert.deepEqual(planFiles(fx), planFiles(baseline));
    assert.deepEqual(entries(fx), entries(baseline));
    assert.deepEqual(readdirSync(join(fx.vault, '.capture-operations')), ['run-abcdef012345-plan-1.json']);
  });
}

for (const point of ['after-plan-capture', 'after-plan-file']) {
  test(`discarding stored evidence after ${point} still completes the saved plan and closes hand-in`, async t => {
    const fx = await fixture(t, { noClaims: true, noStored: true });
    const contentFile = join(fx.root, 'evidence.txt');
    writeFileSync(contentFile, ADDED + '\n\n' + clutter);
    assert.equal((await fillSource(fx.vault, SOURCE, { contentFile, ackDataEgress: true, now: DAY })).result, 'filled');
    const result = await handIn(fx);
    await assert.rejects(ask(fx, { event(event) { if (event === point) throw new Error('stop'); } }), /stop/);
    const published = point === 'after-plan-capture';
    const entryState = () => entries(fx).filter(([name]) => name !== 'sources' && name !== SOURCE + '.md');
    const before = entryState();
    const planPath = join(fx.folder, PLAN);
    const planBytes = readFileSync(planPath);
    assert.equal(existsSync(receipt(fx)), published);
    assert.equal(existsSync(join(fx.folder, RESULT)), false);
    assert.deepEqual(await fillSource(fx.vault, SOURCE, { discard: true, now: DAY }), { id: SOURCE, result: 'discarded' });
    const sourcePath = join(fx.vault, 'sources', SOURCE + '.md');
    const sourceBytes = readFileSync(sourcePath);
    const answer = await ask(fx);
    assert.deepEqual(answer.plan, plan('complete', { created: 3 }));
    if (published) assert.deepEqual(entryState(), before);
    else assert.equal(read(fx, 'notes', NOTE).body,
      '# Reference finding\n\n```text\n' + ADDED + '\n```\nSource: ' + SOURCE + '\n');
    assert.deepEqual(readFileSync(sourcePath), sourceBytes);
    assert.deepEqual(readFileSync(planPath), planBytes);
    assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.judge, result }),
      { content: [{ type: 'text', text: 'refused: slot-closed' }], isError: true });
    assert.equal(existsSync(join(fx.folder, 'proposal-2.json')), false);
  });
}

test('a comma topic is omitted before the plan takes eight topics from a source', async t => {
  const fx = await fixture(t);
  const source = read(fx, 'sources', SOURCE);
  const topics = ['http', 'tls', 'alpha-topic', 'beta-topic', 'gamma-topic', 'delta-topic', 'epsilon-topic', 'zeta-topic'];
  put(fx.vault, 'source', SOURCE, { ...source.data, topics: ['comma, topic', ...topics] }, source.body);
  await handIn(fx);
  assert.deepEqual((await ask(fx)).plan, plan('complete', { created: 3 }));
  assert.deepEqual(read(fx, 'notes', NOTE).data.topics, topics);
});

test('a captured note emits only safe topics from an older source entry', async t => {
  const fx = await fixture(t);
  const sourcePath = join(fx.vault, 'sources', SOURCE + '.md');
  writeFileSync(sourcePath, readFileSync(sourcePath, 'utf8').replace(/^topics:.*$/m,
    'topics: ["release]", "a,b", ok-one, "true", "0xFF", "2025-12-04", ok two]'));
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  const bytes = readFileSync(join(fx.vault, 'notes', NOTE + '.md'));
  const start = bytes.indexOf('\ntopics: ');
  assert.ok(start >= 0);
  assert.deepEqual(bytes.subarray(start + 1, bytes.indexOf('\n', start + 1) + 1), Buffer.from('topics: [ok-one, ok two]\n'));
  assert.deepEqual(read(fx, 'notes', NOTE).data.topics, ['ok-one', 'ok two']);
});

test('a captured note omits a source topic that capture would trim to a number', async t => {
  const fx = await fixture(t);
  const sourcePath = join(fx.vault, 'sources', SOURCE + '.md');
  writeFileSync(sourcePath, readFileSync(sourcePath, 'utf8').replace(/^topics:.*$/m, 'topics: ["1.5 ", ok-one]'));
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.deepEqual(read(fx, 'notes', NOTE).data.topics, ['ok-one']);
});

test('a captured note omits unsafe domains from an older source entry', async t => {
  const fx = await fixture(t);
  const sourcePath = join(fx.vault, 'sources', SOURCE + '.md');
  writeFileSync(sourcePath, readFileSync(sourcePath, 'utf8').replace(/^domain:.*$/m, 'domain: ["release]", security]'));
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.deepEqual(read(fx, 'notes', NOTE).data.domain, ['security']);
});

test('a retry uses the saved entry tags after the source tags change', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  await assert.rejects(ask(fx, { event(point) { if (point === 'after-plan-file') throw new Error('stop'); } }), /stop/);
  const source = read(fx, 'sources', SOURCE);
  put(fx.vault, 'source', SOURCE, { ...source.data, domain: ['learning'], topics: [] }, source.body);
  assert.deepEqual((await ask(fx)).plan, plan('complete', { created: 3 }));
  const note = read(fx, 'notes', NOTE);
  assert.deepEqual(note.data.domain, ['security', 'software-engineering']);
  assert.deepEqual(note.data.topics, ['http', 'tls', 'alpha-topic', 'beta-topic', 'gamma-topic']);
});

test('retrying a plan with equal bytes preserves its modification time', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  await assert.rejects(ask(fx, { event(point) {
    if (point === 'after-plan-file') throw new Error('stop before capture');
  } }), /stop before capture/);
  const path = join(fx.folder, PLAN);
  const old = new Date('2000-01-01T00:00:00Z');
  utimesSync(path, old, old);
  assert.equal((await ask(fx)).plan.status, 'complete');
  assert.equal(statSync(path).mtimeMs, old.getTime());
});

test('a claim lost after the plan file is written returns more without starting capture', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  let elapsed = 0;
  const answer = await ask(fx, { monotonicNow: () => elapsed, event(point) {
    if (point === 'after-plan-file') elapsed = CLAIM_MS;
  } });
  assert.equal(answer.status, 'more');
  assert.deepEqual(answer.plan, plan('pending'));
  assert.ok(existsSync(join(fx.folder, PLAN)));
  for (const path of [receipt(fx), join(fx.folder, RESULT), join(fx.folder, PROGRESS)]) assert.equal(existsSync(path), false);
  assert.deepEqual(entries(fx), before);
});

for (const [name, interrupted] of [['complete capture', false], ['capture needing a retry', true]]) {
  test(`a claim that expires during ${name} writes neither plan result nor progress`, async t => {
    const fx = await fixture(t);
    await handIn(fx);
    let elapsed = 0;
    const answer = await ask(fx, { monotonicNow: () => elapsed, captureEvent(point) {
      if (point !== 'artifact') return;
      elapsed = CLAIM_MS;
      if (interrupted) blockArtifact(point);
    } });
    assert.equal(answer.status, 'more');
    assert.deepEqual(answer.plan, plan('pending'));
    assert.equal(JSON.parse(readFileSync(receipt(fx))).phase, interrupted ? 'needs-repair' : 'complete');
    for (const file of [RESULT, PROGRESS]) assert.equal(existsSync(join(fx.folder, file)), false, file);
  });
}

test('asking a finished plan again reads no leases or writer lock and changes no vault file', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const answer = await ask(fx);
  const before = snapshot(fx.vault, true);
  let repeated;
  const access = await watchFs(t, ['lstatSync', 'statSync', 'existsSync', 'openSync', 'readFileSync'], async () => {
    repeated = await ask(fx);
  });
  assert.deepEqual(repeated, answer);
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(access.filter(([, path]) => /(?:writer\.lock|step-lease-|step-release-)/.test(String(path))), []);
});

test('two simultaneous plan steps use one claim and one capture', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  let second;
  const first = await ask(fx, { event(point) { if (point === 'after-plan-file') second = ask(fx, { leaseWaitMs: 0 }); } });
  assert.deepEqual(first.plan, plan('complete', { created: 3 }));
  const losing = await second;
  assert.equal(losing.status, 'lock-busy');
  assert.deepEqual(losing.plan, plan('pending'));
  quiet(losing);
  assert.deepEqual(files(fx).filter(name => name.startsWith('step-lease-')), ['step-lease-0.json', 'step-lease-1.json']);
  assert.deepEqual(readdirSync(join(fx.vault, '.capture-operations')), ['run-abcdef012345-plan-1.json']);
  assert.equal(saved(fx, RESULT).created.length, 3);
});

test('lint reports sorted rule counts only on entries created by the plan', async t => {
  const fx = await fixture(t);
  put(fx.vault, 'note', '2025-11-01-unrelated', { sources: [SOURCE], confidence: 'medium' });
  const result = proposal(fx);
  result.notes = [];
  result.synthesis.notes = [];
  result.synthesis.answer = Array.from({ length: 8 }, () => paragraph('Separate words document a result here. '.repeat(48)));
  await handIn(fx, result);
  const answer = await ask(fx);
  const lint = [{ code: 'WARN_SYNTHESIS_MONOLITHIC', count: 1 }, { code: 'WARN_SYNTHESIS_NO_NOTE_COVERAGE', count: 1 }];
  assert.deepEqual(answer.plan.lint, lint);
  assert.deepEqual(saved(fx, RESULT).lint, lint);
});

test('lint counts the same rule on two entries created by the plan', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.questions[0].blocks = [paragraph()];
  await handIn(fx, result);
  const answer = await ask(fx, { event(point) {
    if (point === 'after-plan-capture') writeFileSync(join(fx.root, '.research-vault.json'),
      JSON.stringify({ vault: 'vault', taxonomy_extensions: { topic_aliases: { 'alpha-topic': 'canonical-topic' } } }));
  } });
  const lint = [{ code: 'WARN_TOPIC_ALIAS', count: 2 }];
  assert.deepEqual(answer.plan, plan('complete', { created: 3, lint }));
  assert.deepEqual(saved(fx, RESULT).lint, lint);
});

test('lint accepts a new rule ID at the length limit', () => {
  const code = 'R_2_' + 'A'.repeat(60);
  assert.deepEqual(planLintCounts([code]), [{ code, count: 1 }]);
});

test('a saved plan replays a new lint rule ID', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  assert.equal((await ask(fx)).plan.status, 'complete');
  const prior = saved(fx, RESULT);
  const lint = [{ code: 'FUTURE_RULE_2', count: 1 }];
  writeFileSync(join(fx.folder, RESULT), JSON.stringify({ ...prior, lint }) + '\n');
  assert.deepEqual((await ask(fx)).plan.lint, lint);
});

for (const [name, code] of [
  ['a lowercase letter', 'RULE_x'], ['an unexpected symbol', 'RULE-X'], ['a leading digit', '2_RULE'],
  ['a line feed', 'RULE\n'], ['an overlong code', 'R'.repeat(65)],
]) {
  test(`a lint code with ${name} gives only lint-failed`, () => {
    assert.deepEqual(planLintCounts(['KNOWN_RULE', code]), [{ code: 'lint-failed', count: 1 }]);
  });
}

test('checking lint preserves names, bytes and modification times including the manifest', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  let afterCapture;
  const answer = await ask(fx, { event(point) {
    if (point === 'after-plan-capture') afterCapture = snapshot(fx.vault, true);
  } });
  assert.equal(answer.plan.status, 'complete');
  const outsideRun = state => state.filter(([name]) => !name.startsWith('.research-tasks'));
  assert.deepEqual(outsideRun(snapshot(fx.vault, true)), outsideRun(afterCapture));
});

test('a throwing lint leaves capture complete and reports only lint-failed', async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const manifest = join(fx.vault, '.vault-manifest.json');
  let previous;
  const answer = await ask(fx, { event(point) {
    if (point !== 'after-plan-capture') return;
    previous = readFileSync(manifest);
    rmSync(manifest);
    mkdirSync(manifest);
  } });
  assert.deepEqual(answer.plan, plan('complete', { created: 3, lint: [{ code: 'lint-failed', count: 1 }] }));
  assert.equal(statSync(manifest).isDirectory(), true);
  rmSync(manifest, { recursive: true });
  writeFileSync(manifest, previous);
});

test('capture reuses a byte-identical entry and lint filters it out', async t => {
  const baseline = await fixture(t);
  const configure = fx => {
    const result = proposal(fx);
    result.notes = [];
    result.synthesis.notes = [];
    result.synthesis.answer = [paragraph()];
    return result;
  };
  await handIn(baseline, configure(baseline));
  const expected = await ask(baseline);
  assert.deepEqual(expected.plan.lint, [{ code: 'WARN_SYNTHESIS_NO_NOTE_COVERAGE', count: 1 }]);
  const fx = await fixture(t);
  await handIn(fx, configure(fx));
  const id = SYNTHESIS + '.md';
  const previous = readFileSync(join(baseline.vault, 'synthesis', id));
  mkdirSync(join(fx.vault, 'synthesis'));
  writeFileSync(join(fx.vault, 'synthesis', id), previous);
  const answer = await ask(fx);
  assert.deepEqual(answer.plan, plan('complete', { created: 1, reused: 1 }));
  assert.deepEqual(saved(fx, RESULT).reused, [SYNTHESIS]);
  assert.deepEqual(readFileSync(join(fx.vault, 'synthesis', id)), previous);
});

function marked(fx) {
  const result = proposal(fx);
  result.claims = result.claims.map((claim, n) => ({ ...claim, n, verdict: 'cut', reason: 'says-more', claim: MARKER + ' cut wording' }));
  result.questions[0].question = MARKER + ' question wording';
  result.questions[0].blocks = [paragraph(MARKER + ' open question prose', [])];
  result.notes[0].blocks.push({ list: [paragraph(MARKER + ' list item', [])] }, { code: MARKER + ' code text', language: 'text' });
  for (const entry of [result.synthesis, ...result.notes, ...result.questions]) {
    entry.title += ' ' + MARKER;
    if (entry.summary) entry.summary += ' ' + MARKER;
  }
  for (const section of ['answer', 'evidence', 'recommendation']) result.synthesis[section] = [paragraph(MARKER + ' synthesis prose', [])];
  return result;
}

// The child fails publication at the same point as the Desk fixture, after the receipt exists.
const failPublication = (code = 'EEXIST') => `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (to.endsWith('-open-issue-privateresearchmarker.md')) {
    throw Object.assign(new Error('privateResearchMarker'), { code: '${code}' });
  }
  return link(from, to);
};
syncBuiltinESMExports();
`;

function cliStep(fx, nodeArgs = []) {
  const process = spawnSync(globalThis.process.execPath, [...nodeArgs, join(REPO_ROOT, 'bin', 'research-vault.mjs'),
    'research', 'step', fx.runKey, '--vault', fx.vault], { cwd: fx.root, input: fx.tickets.step + '\n', encoding: 'utf8',
    env: testEnv({ RESEARCH_VAULT_PATH: fx.vault }), timeout: 9000 });
  assert.ifError(process.error);
  return { status: process.status, stdout: process.stdout, stderr: process.stderr };
}

async function outputFixture(t, setup, prepare) {
  const fx = await fixture(t, { ...setup, now: new Date() });
  const result = marked(fx);
  prepare?.(fx, result);
  await handIn(fx, result);
  return fx;
}

for (const [name, setup, expected, prepare] of [
  ['complete', {}, plan('complete', { created: 3 })],
  ['citation-mismatch', { quote: swallowedQuote }, plan('refused', { items: [item('note', 0, 'citation-mismatch')] }),
    (_fx, result) => { result.notes[0].blocks.push(swallowingBlock); }],
  ['quote-not-found', { noClaims: true }, plan('refused', { items: [item('added', 0, 'quote-not-found')] }),
    (_fx, result) => { result.added[0].quote = MISS; }],
  ['no stored text', { noClaims: true, noStored: true }, plan('refused', { items: [item('added', 0, 'quote-not-found')] })],
  ['id-taken', {}, plan('refused', { items: [item('note', 0, 'id-taken')] }), fx => {
    const day = fx.options.now.toISOString().slice(0, 10);
    put(fx.vault, 'note', day + '-reference-finding-privateresearchmarker', { sources: [SOURCE], confidence: 'high' });
  }],
  ['manifest-io', {}, plan('needs-repair', { items: [item('plan', 0, 'manifest-io')] }), fx => {
    put(fx.vault, 'note', '2025-11-01-broken', { sources: ['2025-11-01-missing'], confidence: 'medium' });
  }],
  ['incomplete', {}, plan('needs-repair', { items: [item('plan', 0, 'incomplete')] })],
  ['lock-busy', {}, plan('pending')],
]) {
  const status = name === 'lock-busy' ? 'lock-busy' : 'complete';
  test(`Desk prints only fixed plan data on first handling of ${name}`, { timeout: 15000 }, async t => {
    const fx = await outputFixture(t, setup, prepare);
    if (name === 'lock-busy') mkdirSync(fx.lock);
    const args = { ticket: fx.tickets.step };
    const step = async () => {
      const { content } = await tool(fx, 'run_step', args);
      assert.deepEqual(content.map(row => row.type), ['text']);
      quiet(content[0].text);
      return JSON.parse(content[0].text);
    };
    if (name === 'incomplete') {
      fx.options.captureEvent = blockArtifact;
      assert.equal((await step()).status, 'more');
    }
    assert.equal(existsSync(join(fx.folder, RESULT)), false);
    const answer = await step();
    assert.equal(answer.status, status);
    const next = { complete: 'review', refused: 'judge', 'needs-repair': 'stop', pending: 'step' }[expected.status];
    assert.deepEqual(answer, { status, next, stage: next === 'review' ? 'review' : 'plan',
      handIns: 1, items: expected.items, slots: ['handed-in'] });
  });

  test(`research step prints only fixed plan data on first handling of ${name}`, { timeout: 20000 }, async t => {
    const fx = await outputFixture(t, setup, prepare);
    if (name === 'lock-busy') mkdirSync(fx.lock);
    const nodeArgs = name === 'incomplete' ? ['--import', 'data:text/javascript,' + encodeURIComponent(failPublication())] : [];
    const step = (exit, stepStatus) => {
      const before = stepStatus === 'lock-busy' ? snapshot(fx.vault) : undefined;
      const { status, stderr, stdout } = cliStep(fx, nodeArgs);
      assert.equal(status, exit, stderr);
      if (before) {
        assert.deepEqual(snapshot(fx.vault), before);
        assert.match(stderr, /writer lock.*--remove-writer-lock.*--ack-no-writers/);
      } else assert.equal(stderr, '');
      quiet(stdout);
      const answer = JSON.parse(stdout);
      assert.equal(answer.status, stepStatus);
      return answer;
    };
    if (name === 'incomplete') assert.deepEqual(step(1, 'more').plan, plan('pending'));
    assert.equal(existsSync(join(fx.folder, RESULT)), false);
    assert.deepEqual(step(expected.status === 'pending' ? 1 : 0, status).plan, expected);
  });
}

for (const [code, prepare, nodeArgs = []] of [
  ['receipt-io', fx => { writeFileSync(receipt(fx), '{' + MARKER); }],
  ['input-changed', async fx => {
    assert.equal((await ask(fx, { captureEvent: blockArtifact })).status, 'more');
    const prior = JSON.parse(readFileSync(receipt(fx)));
    writeFileSync(receipt(fx), JSON.stringify({ ...prior, inputDigest: 'sha256:' + '0'.repeat(64) }));
  }],
  ['artifact-io', () => {}, ['--import', 'data:text/javascript,' + encodeURIComponent(failPublication('EACCES'))]],
]) {
  for (const surface of ['Desk', 'research step']) {
    test(`${surface} prints only fixed plan data on first handling of ${code}`, { timeout: 15000 }, async t => {
      const fx = await outputFixture(t, {});
      await prepare(fx);
      assert.equal(existsSync(join(fx.folder, RESULT)), false);
      // A failed link can leave an empty entry folder. Compare the files the operation could publish.
      const entryFiles = () => entryFolders(fx).flatMap(folder => snapshot(fx.vault, false, folder))
        .filter(([, bytes]) => bytes !== undefined);
      const before = entryFiles();
      let answer;
      if (surface === 'Desk') {
        const request = { jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'run_step', arguments: { ticket: fx.tickets.step } } };
        const child = spawnSync(process.execPath, [...nodeArgs, join(REPO_ROOT, 'mcp', 'desk.mjs')], {
          cwd: fx.root, input: JSON.stringify(request) + '\n', encoding: 'utf8',
          env: testEnv({ RESEARCH_VAULT_PATH: fx.vault }), timeout: 9000,
        });
        assert.ifError(child.error);
        assert.equal(child.status, 0);
        assert.equal(child.stderr, '');
        quiet(child.stdout);
        const response = JSON.parse(child.stdout);
        const text = response.result?.content?.[0]?.text;
        assert.deepEqual(response, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
        answer = JSON.parse(text);
      } else {
        const { status, stdout, stderr } = cliStep(fx, nodeArgs);
        assert.equal(status, 0);
        assert.equal(stderr, '');
        quiet(stdout);
        answer = JSON.parse(stdout);
      }
      const compact = { status: 'complete', next: 'stop', stage: 'plan', handIns: 1,
        items: [item('plan', 0, code)], slots: ['handed-in'] };
      assert.deepEqual(answer, surface === 'Desk' ? compact : {
        status: 'complete', pages: [{ i: 0, status: 'reused', fill: 'not-stored', quotesChecked: 1, quotesFound: 1 }],
        counts: { pages: 1, captured: 0, reused: 1, sameDocument: 0, failed: 0, filled: 0, quotesChecked: 1, quotesFound: 1 },
        plan: plan('needs-repair', { items: [item('plan', 0, code)] }),
        review: { status: 'none', findings: [] },
      });
      assert.deepEqual(entryFiles(), before);
    });
  }
}

async function damagedResultFixture(t) {
  const fx = await outputFixture(t, {});
  writeFileSync(join(fx.folder, RESULT), '{"' + MARKER + '":');
  return fx;
}

test('Desk returns only the fixed JSON-RPC error for a damaged plan result', async t => {
  const fx = await damagedResultFixture(t);
  const before = snapshot(fx.vault, true);
  const answer = await deskCall(fx, 'run_step', { ticket: fx.tickets.step });
  assert.deepEqual(answer, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step prints only the fixed error line for a damaged plan result', { timeout: 15000 }, async t => {
  const fx = await damagedResultFixture(t);
  const before = snapshot(fx.vault, true);
  assert.deepEqual(cliStep(fx), { status: 2, stdout: '', stderr: 'internal error\n' });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

// The accepted plain scalars below are string forms in both YAML 1.1 and 1.2.
// A colon separated from its value or a comment opener must be emitted inside quotes.
for (const [value, scalar] of [
  ['react@18.3.1', 'react@18.3.1'], ['lodash@4.17.21', 'lodash@4.17.21'], ['pkg@1.0', 'pkg@1.0'],
  ['user@host', 'user@host'], ['pkg@1.ab2', 'pkg@1.ab2'], ['pkg@1.ab.2', 'pkg@1.ab.2'],
  ['user@b².org', 'user@b².org'], ['ww.x', 'ww.x'], ['wwww', 'wwww'], ['w.w.w.', 'w.w.w.'],
  ['Key: value', '"Key: value"'], ['Text # comment', '"Text # comment"'],
  ['  Leading words', '"  Leading words"'], ['Text with "quotes"', '"Text with \\"quotes\\""'],
]) {
  test(`captured title, summary and questions round-trip YAML string ${JSON.stringify(value)}`, async t => {
    const fx = await fixture(t, { question: value });
    const result = proposal(fx);
    result.notes[0].title = value;
    result.notes[0].summary = value;
    result.questions[0].question = value;
    await handIn(fx, result);
    assert.equal((await ask(fx)).plan.status, 'complete');
    const names = readdirSync(join(fx.vault, 'notes'));
    assert.equal(names.length, 1);
    const file = join(fx.vault, 'notes', names[0]);
    const { data } = readEntry(file);
    assert.deepEqual([data.title, data.summary], [value, value]);
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const key of ['title', 'summary']) assert.ok(lines.includes(`${key}: ${scalar}`), key);
    for (const [folder, id, expected] of [['questions', QUESTION, value], ['synthesis', SYNTHESIS, value.trim()]]) {
      assert.equal(read(fx, folder, id).data.question, expected, folder);
      const questionScalar = expected === value ? scalar : 'Leading words';
      assert.ok(readFileSync(join(fx.vault, folder, id + '.md'), 'utf8').split('\n').includes('question: ' + questionScalar), folder);
    }
  });
}

test('two refused plans leave the third proposal available and success closes hand-in', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  result.added = [{ page: 0, quote: MISS }];
  await handIn(fx, result);
  assert.deepEqual((await ask(fx)).plan, plan('refused', { items: [item('added', 0, 'quote-not-found')] }));
  await handIn(fx, result);
  assert.deepEqual((await ask(fx)).plan, plan('refused', { proposal: 2, items: [item('added', 0, 'quote-not-found')] }));
  const accepted = await handIn(fx);
  assert.deepEqual((await ask(fx)).plan, plan('complete', { proposal: 3, created: 3 }));
  assert.equal(saved(fx, 'plan-3.json')[1].title, 'Reference finding');
  assert.equal(JSON.parse(readFileSync(receipt(fx, 3))).operationId, 'run-abcdef012345-plan-3');
  const before = snapshot(fx.vault, true);
  assert.deepEqual(await tool(fx, 'hand_in', { ticket: fx.tickets.judge, result: accepted }),
    { content: [{ type: 'text', text: 'refused: slot-closed' }], isError: true });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

// Hand-in limits in code points are title 200 and summary 300.
test('the accepted title and summary limits round-trip as plain YAML strings', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  const title = 'x' + '😀'.repeat(199);
  const summary = 'x' + '😀'.repeat(299);
  result.notes[0].title = title;
  result.notes[0].summary = summary;
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  const file = join(fx.vault, 'notes', '2026-01-02-x.md');
  const { data } = readEntry(file);
  assert.deepEqual([data.title, data.summary], [title, summary]);
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.ok(lines.includes('title: ' + title));
  assert.ok(lines.includes('summary: ' + summary));
});

test('a title cleaned at its length limit round-trips through capture', async t => {
  const fx = await fixture(t);
  const result = proposal(fx);
  const title = 'r'.repeat(200);
  result.notes[0].title = 'r\u202e' + 'r'.repeat(199);
  await handIn(fx, result);
  assert.equal((await ask(fx)).plan.status, 'complete');
  const file = join(fx.vault, 'notes', '2026-01-02-' + title + '.md');
  assert.equal(readEntry(file).data.title, title);
  assert.ok(readFileSync(file, 'utf8').split('\n').includes('title: ' + title));
});

test('a plan whose claim ran out while it waited writes no entry', { timeout: 5000 }, async t => {
  const fx = await fixture(t);
  await handIn(fx);
  const before = entries(fx);
  const now = new Date(NOW);
  const answer = await ask(fx, { now, lockWaitMs: 2000, lockPollMs: 1, captureEvent(point) {
    if (point !== 'before-lock') return;
    const lock = takeWriterLock(fx.vault, 'other-writer', now);
    assert.equal(lock.stage, undefined);
    nextTurn(() => {
      now.setTime(NOW.getTime() + CLAIM_MS + 1);
      lock.release();
    });
  } });
  assert.deepEqual(entries(fx), before);
  assert.equal(existsSync(receipt(fx)), false);
  assert.equal(existsSync(join(fx.folder, RESULT)), false);
  assert.equal(answer.status, 'more');
});

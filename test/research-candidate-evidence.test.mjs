// Spec 58 part one, plan step 5: what the reviewer of a version-2 run reads. The draft is the candidate file, the
// page view lists the judge's added quotes, sources and run files are read through the candidate's binding, and a
// numbered draft read leaves a coverage record. The fixture is the one of test/research-candidate.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { readEvidence } from '../bin/lib/research-evidence.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { put, tmpVault } from './helpers.mjs';

const NOW = new Date('2026-01-02T23:59:00Z');
const DAY = '2026-01-02';
const RUN_KEY = 'run-abcdef012345';
const QUOTE = 'The stored page says privateResearchMarker applies to the first example.';
const ADDED = 'Another privateResearchMarker sentence can be verified using stored text.';
const CLUTTER = 'Additional details are available in the stored text. '.repeat(6);
const FIRST = '2025-12-01-first-source';
const SECOND = '2025-12-01-second-source';
const FIRST_URL = 'https://docs.example.org/guide.html';
const SECOND_URL = 'https://docs.example.org/another.html';
const FIRST_BODY = `# Stored source\n\n${QUOTE}\n\n${ADDED}\n\n${CLUTTER}\n`;
const SECOND_BODY = '# Second source\n';
const QUESTION = '2026-01-02-open-issue';
const NOTE = '2026-01-02-reference-finding';
const OTHER_NOTE = '2026-01-02-further-detail';
const SYNTHESIS = '2026-01-02-overall-finding';
const ACCEPTED = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const STOP = new Error('clean stop');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const VERIFICATION = `verifications:
  - date: 2026-01-02
    by_type: agent
    by_id: research-orchestrate
    method: captured
    result: confirmed
    notes: ""
`;
const head = (title, type, tags, stage) => `---
title: ${title}
type: ${type}
created: 2026-01-02
domain: ${tags ? '[security]' : '[]'}
stage: ${stage}
topics: ${tags ? '[http, tls]' : '[]'}
status: active
related: []
volatility: slow
${VERIFICATION}`;
const page = (url, title, claims = []) => ({ url, title, claims, domain: 'learning', topics: 'http', summary: 'The reader summary.',
  authorityTier: 'primary', authorityBasis: 'official-docs' });
const proposal = () => ({
  claims: [{ n: 0, verdict: 'verified' }],
  added: [{ page: 0, quote: ADDED }],
  questions: [{ title: 'Open issue', question: 'Which examples are still unresolved?', blocks: [] }],
  notes: [
    { title: 'Reference finding', summary: 'The reference supports this finding.', confidence: 'medium', blocks: [{ quote: 'c0' }, { quote: 'a0' }] },
    { title: 'Further detail', summary: 'The page adds detail.', confidence: 'low', blocks: [{ p: 'The page adds a detail.', refs: ['c0'] }] },
  ],
  synthesis: { title: 'Overall finding', summary: 'The reference supports the overall finding.', confidence: 'high', basis: 'interpretive',
    notes: [0, 1], questions: [0], answer: [{ p: 'The findings answer the question.', refs: [] }], evidence: [], recommendation: [] },
});

const deskCall = (fx, name, args) =>
  handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, fx.options);
const step = (fx, options) => runResearchStep(fx.tickets.step, [], { ...fx.options, ...options });
// A clean stop: the event callback throws at the named point (its nth firing), after the write the point names.
async function stopAt(fx, point, nth = 1) {
  let seen = 0;
  await assert.rejects(step(fx, { event: fired => { if (fired === point && ++seen === nth) throw STOP; } }), error => error === STOP);
}
const file = (fx, name) => join(fx.folder, name);
const saved = (fx, name) => JSON.parse(readFileSync(file(fx, name), 'utf8'));
const store = (fx, name, value) => writeFileSync(file(fx, name), JSON.stringify(value) + '\n');
const rewrite = (fx, name, change) => { const value = saved(fx, name); store(fx, name, change(value) ?? value); };
const names = fx => readdirSync(fx.folder).sort();
const leases = fx => names(fx).filter(name => name.startsWith('step-lease-'));
const sourcePath = (fx, id) => join(fx.vault, 'sources', `${id}.md`);
const editSource = (fx, id, from, to) => {
  const text = readFileSync(sourcePath(fx, id), 'utf8');
  assert.ok(text.includes(from), `the source holds ${from}`);
  writeFileSync(sourcePath(fx, id), text.replace(from, to));
};
// An entry that is cut from another: what a version-2 run does not take as a page's source.
const makeExcerpt = (fx, id) => editSource(fx, id, 'type: source\n', 'type: source\nexcerpt_of: 2025-11-30-a-longer-document\n');
function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
    return stat.isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}
const entryFolders = fx => readdirSync(fx.vault).filter(name => ['questions', 'notes', 'synthesis'].includes(name));
const receipts = fx => readdirSync(join(fx.vault, '.capture-operations')).filter(name => name.endsWith('.json') && name !== 'owner.json');
const planOf = (status, items = [], proposalNumber = 1) => ({ status, proposal: proposalNumber, created: 0, reused: 0, items, lint: [] });
const repairPlan = code => planOf('needs-repair', [{ kind: 'plan', index: 0, code }]);

// A version-2 run whose one reader handed in two pages: the first with a claim on a source that holds text, the
// second with no claim on a source that holds none. The sources are finished; no proposal is handed in yet.
async function fixture(t, { recorded = true, firstBody = FIRST_BODY, pages, extra } = {}) {
  const root = realpathSync(tmpVault('rv-candidate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  put(vault, 'source', FIRST, { source_url: FIRST_URL, source_type: 'article', domain: ['security'], topics: ['http', 'tls'] }, firstBody);
  put(vault, 'source', SECOND, { source_url: SECOND_URL, source_type: 'article', domain: ['systems-infrastructure'], topics: ['dns'] }, SECOND_BODY);
  extra?.(vault);
  // The added quote is already recorded on its source, so the plan stage changes no file of the vault.
  if (recorded) await checkQuotes(vault, FIRST, [{ n: 1, quote: ADDED }], { byId: 'research-orchestrate', runKey: RUN_KEY, now: DAY });
  const issued = createRun(vault, { question: 'What do these sources establish?', slots: 1, storeText: false, liveCheck: true }, NOW,
    Buffer.from('abcdef012345', 'hex'), { version: 2 });
  const transport = { lookup: async () => { throw new Error('unexpected lookup'); }, request: () => { throw new Error('unexpected request'); } };
  const fx = { ...issued, root, vault, folder: join(vault, '.research-tasks', issued.runKey),
    options: { flag: vault, now: NOW, transport, monotonicNow: () => 0, lockWaitMs: 0 } };
  const handedIn = pages ?? [page(FIRST_URL, 'First guide', [{ claim: 'The reference supports this example.', quote: QUOTE }]), page(SECOND_URL, 'Another guide')];
  assert.deepEqual((await deskCall(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages: handedIn } })).result, ACCEPTED);
  return fx;
}
async function withSources(t, options) {
  const fx = await fixture(t, options);
  const finished = await step(fx);
  assert.deepEqual(finished.plan, planOf('none', [], 0));
  return fx;
}
async function handIn(fx, result = proposal()) {
  assert.deepEqual((await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge, result })).result, ACCEPTED);
}
// A run stopped cleanly at a point of the plan stage.
async function stoppedAt(t, point, options) {
  const fx = await withSources(t, options);
  await handIn(fx);
  await stopAt(fx, point);
  return fx;
}
async function complete(t, options) {
  const fx = await withSources(t, options);
  await handIn(fx);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  return fx;
}


const view = (fx, args, ticket = fx.tickets.reviewer) => {
  const answer = readEvidence(ticket, args, fx.options);
  return answer.text === undefined ? answer : JSON.parse(answer.text);
};
const coverage = fx => names(fx).filter(name => name.startsWith('coverage-')).map(name => saved(fx, name));
const candidateHash = fx => sha256(readFileSync(file(fx, 'candidate-1.json')));

test('a reviewer is answered not-ready until the candidate has its plan result, and the judge reads as before', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  assert.deepEqual(view(fx, { view: 'draft' }), { refusal: 'not-ready' });
  assert.deepEqual(view(fx, { view: 'list' }), { refusal: 'not-ready' });
  const judged = view(fx, { view: 'list' }, fx.tickets.judge);
  assert.equal(judged.total, 2);
  assert.deepEqual(judged.pages.map(listed => Object.hasOwn(listed, 'sourceId')), [false, false], 'the judge is given no source id');
  await step(fx);
  assert.equal(view(fx, { view: 'draft' }).entries.length, 4);
});

test('the draft is the candidate: its listing gives the hash and each planned id, with no entry file in the vault', async t => {
  const fx = await complete(t);
  assert.deepEqual(view(fx, { view: 'draft' }), { view: 'draft', candidate: candidateHash(fx), entries: [
    { kind: 'question', index: 1, id: QUESTION, title: 'Open issue', lines: 21 },
    { kind: 'note', index: 1, id: NOTE, title: 'Reference finding', lines: 32 },
    { kind: 'note', index: 2, id: OTHER_NOTE, title: 'Further detail', lines: 24 },
    { kind: 'synthesis', index: 1, id: SYNTHESIS, title: 'Overall finding', lines: 34 },
  ] });
  assert.deepEqual(readdirSync(fx.vault).filter(name => ['questions', 'notes', 'synthesis'].includes(name)), []);
  assert.deepEqual(coverage(fx), [], 'a listing covers no line');
});

test('a numbered draft read gives the candidate\'s lines with whole-file numbers and leaves one coverage record naming them', async t => {
  const fx = await complete(t);
  const lines = saved(fx, 'candidate-1.json').entries[2].text.split('\n').slice(0, -1);
  const answer = view(fx, { view: 'draft', kind: 'note', index: 2, from: 20, lines: 3 });
  assert.deepEqual(answer, { view: 'draft', kind: 'note', index: 2, candidate: candidateHash(fx), from: 20,
    lines: [20, 21, 22].map(n => ({ n, text: lines[n - 1] })), total: 24, next: 23 });
  assert.equal(answer.lines[2].text, '# Further detail');
  assert.deepEqual(coverage(fx), [{ candidate: candidateHash(fx), kind: 'note', index: 2, lines: [20, 21, 22],
    ticket: createHash('sha256').update(fx.tickets.reviewer).digest('hex') }]);
});

test('two reads leave two coverage records, and a refused read leaves none', async t => {
  const fx = await complete(t);
  view(fx, { view: 'draft', kind: 'question', index: 1 });
  view(fx, { view: 'draft', kind: 'question', index: 1, from: 10, lines: 5 });
  assert.deepEqual(view(fx, { view: 'draft', kind: 'note', index: 3 }), { refusal: 'bad-arguments' });
  assert.deepEqual(coverage(fx).map(record => record.lines.length).sort((a, b) => a - b), [5, 21]);
});

test('the page view lists the judge\'s added quotes after the reader\'s claims, with their text and match', async t => {
  const fx = await complete(t);
  const answer = view(fx, { view: 'page', page: 0 });
  assert.equal(answer.total, 2);
  assert.deepEqual([answer.claims[0].n, answer.claims[0].quote, answer.claims[0].found], [0, QUOTE, true]);
  assert.deepEqual(answer.claims[1], { added: 0, quote: ADDED, found: true, foundIn: 'body', lines: [5], occurrences: 1,
    context: `${QUOTE} / ${ADDED} / ${CLUTTER.trim()}` });
  assert.deepEqual(view(fx, { view: 'page', page: 1 }), { view: 'page', i: 1, claims: [], total: 0 });
});

test('sixteen added quotes are prepared, and the reviewer\'s page view lists the sixteenth', async t => {
  const quotes = Array.from({ length: 16 }, (_, i) => `Stored sentence number ${i + 1} supports a separate detail.`);
  const fx = await withSources(t, { firstBody: FIRST_BODY + quotes.map(quote => `\n${quote}\n`).join('') });
  const result = proposal();
  result.added = quotes.map(quote => ({ page: 0, quote }));
  result.notes[0].blocks = [{ quote: 'a15' }];
  await handIn(fx, result);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  const { claims, total } = view(fx, { view: 'page', page: 0 });
  assert.equal(total, 17);
  assert.deepEqual([claims[16].added, claims[16].quote, claims[16].found], [15, quotes[15], true]);
});

test('the reviewer\'s list gives each source entry\'s authorityBasis as it is now, and unknown for an entry with none', async t => {
  const fx = await complete(t);
  editSource(fx, FIRST, 'type: source\n', 'type: source\nauthority_basis: community-report\n');
  assert.deepEqual(view(fx, { view: 'list' }).pages.map(listed => listed.authorityBasis), ['community-report', 'unknown']);
});

test('a candidate id and a run source are left out of the vault view, and another entry is found', async t => {
  const fx = await complete(t);
  put(fx.vault, 'snippet', '2025-11-01-privateresearchmarker-notes', {}, '# Notes\n\nA line about privateResearchMarker elsewhere.\n');
  mkdirSync(join(fx.vault, 'notes'));
  writeFileSync(join(fx.vault, 'notes', `${NOTE}.md`), saved(fx, 'candidate-1.json').entries[1].text);
  const { hits } = view(fx, { view: 'vault', words: ['privateResearchMarker'] });
  assert.deepEqual(hits.map(hit => hit.type), ['snippet']);
});

test('a bound source whose body changed refuses the text, list, search and page views with changed, and they answer again once it is put back', async t => {
  const fx = await complete(t);
  const before = readFileSync(sourcePath(fx, FIRST));
  editSource(fx, FIRST, CLUTTER, CLUTTER + 'One more sentence. ');
  for (const args of [{ view: 'text', page: 0 }, { view: 'list' }, { view: 'search', words: ['stored'] }, { view: 'page', page: 0 }]) {
    assert.deepEqual(view(fx, args), { refusal: 'changed' }, args.view);
  }
  // The page of the other source is not refused for it.
  assert.equal(view(fx, { view: 'page', page: 1 }).total, 0);
  writeFileSync(sourcePath(fx, FIRST), before);
  assert.equal(view(fx, { view: 'text', page: 0 }).lines[2].text, QUOTE);
  assert.equal(view(fx, { view: 'list' }).pages[0].sourceId, FIRST);
  assert.equal(view(fx, { view: 'search', words: ['stored'] }).hits.length > 0, true);
  assert.equal(view(fx, { view: 'page', page: 0 }).total, 2);
});

test('an excerpt in place of a bound source refuses the reviewer\'s text view with changed', async t => {
  const fx = await complete(t);
  makeExcerpt(fx, FIRST);
  assert.deepEqual(view(fx, { view: 'text', page: 0 }), { refusal: 'changed' });
});

test('a bound quotes file that changed refuses every reviewer view with changed, the draft included', async t => {
  const fx = await complete(t);
  rewrite(fx, 'quotes-0.json', quotes => { quotes[0].context = 'Another context.'; });
  const before = snapshot(fx.folder);
  for (const args of [{ view: 'page', page: 0 }, { view: 'draft' }, { view: 'draft', kind: 'note', index: 1 }, { view: 'list' },
    { view: 'text', page: 0 }, { view: 'search', words: ['stored'] }, { view: 'vault', words: ['stored'] }]) {
    assert.deepEqual(view(fx, args), { refusal: 'changed' }, JSON.stringify(args));
  }
  assert.deepEqual(snapshot(fx.folder), before, 'a refused call writes nothing');
});

import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { put, tmpVault } from './helpers.mjs';

const NOW = new Date('2026-01-02T12:00:00Z');
const SOURCE = '2025-12-01-first-source';
const URL = 'https://docs.example.org/guide.html';
const QUOTE = 'The stored page describes an example of the process.';
const MISSING = 'The privateQuoteMarker sentence appears nowhere in the stored page.';
const NOTE_ID = '2026-01-02-privatetitlemarker-reference-finding';
const QUESTION_ID = '2026-01-02-open-issue';
const ACCEPTED = 'accepted: hand_in';

const proposal = (quote = QUOTE) => ({
  claims: [], added: [{ page: 0, quote }],
  questions: [{ title: 'Open issue', question: 'Which examples are unresolved?', blocks: [] }],
  notes: [{ title: 'privateTitleMarker reference finding', summary: 'The reference supports this finding.',
    confidence: 'medium', blocks: [{ p: 'The reference describes the example.', refs: ['a0'] }] }],
  synthesis: { title: 'Overall finding', summary: 'The reference supports the overall finding.', confidence: 'high',
    basis: 'interpretive', notes: [0], questions: [0], answer: [{ p: 'The findings answer the question.', refs: [] }],
    evidence: [], recommendation: [] },
});

async function call(fixture, name, args) {
  const response = await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, fixture.options);
  return response.result.content[0].text;
}

const handIn = (fixture, result, ticket = fixture.tickets.judge) => call(fixture, 'hand_in', { ticket, result });
const step = fixture => runResearchStep(fixture.tickets.step, [], fixture.options);
const item = (kind, index, code) => ({ kind, index, code });
const takeNote = ({ vault }) => put(vault, 'note', NOTE_ID, { sources: [SOURCE], confidence: 'high' });
const stored = ({ folder }, name) => JSON.parse(readFileSync(join(folder, name), 'utf8'));

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}

async function sources(t, claims = []) {
  const vault = realpathSync(tmpVault('rv-preflight-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', SOURCE, { source_url: URL, source_type: 'article' },
    `# Stored source\n\n${QUOTE}\n\n${'More details are available in the stored text. '.repeat(8)}\n`);
  const issued = createRun(vault, { question: 'What does the source establish?', slots: 1, storeText: false, liveCheck: true }, NOW,
    undefined, { version: 5 });
  const transport = { lookup: async () => { throw new Error('unexpected lookup'); }, request: () => { throw new Error('unexpected request'); } };
  const fixture = { ...issued, vault, source: join(vault, 'sources', SOURCE + '.md'), folder: join(vault, '.research-tasks', issued.runKey),
    options: { flag: vault, now: NOW, transport, monotonicNow: () => 0, lockWaitMs: 0 } };
  const pages = [{ url: URL, title: 'First guide', claims, domain: 'security', topics: 'http',
    summary: 'The reader summary.', authorityTier: 'primary', authorityBasis: 'official-docs' }];
  assert.equal(await handIn(fixture, { pages }, issued.tickets.readers[0]), ACCEPTED);
  assert.equal((await step(fixture)).plan.status, 'none');
  return fixture;
}

function refusedItems(answer, expected) {
  const [first, ...explanations] = answer.split('\n');
  assert.equal(first, 'refused: bad-proposal items ' + JSON.stringify(expected));
  assert.deepEqual(explanations.map(line => line.split(' means ')[0]), [...new Set(expected.map(({ code }) => code))]);
}

async function refusedWithoutWriting(fixture, result, expected, ticket) {
  const before = snapshot(fixture.vault);
  const answer = await handIn(fixture, result, ticket);
  refusedItems(answer, expected);
  assert.deepEqual(snapshot(fixture.vault), before);
  return answer;
}

test('hand_in lists a taken note id and a taken question id in one refusal, stores nothing, and takes the corrected proposal in slot 1', async t => {
  const fixture = await sources(t);
  takeNote(fixture);
  put(fixture.vault, 'question', QUESTION_ID, { question: 'An existing question?', state: 'open' });
  const result = proposal();
  await refusedWithoutWriting(fixture, result, [item('question', 0, 'id-taken'), item('note', 0, 'id-taken')]);
  result.questions[0].title = 'Another open issue';
  result.notes[0].title = 'Another reference finding';
  assert.equal(await handIn(fixture, result), ACCEPTED);
  assert.equal(stored(fixture, 'proposal-1.json').result.notes[0].title, 'Another reference finding');
});

test('hand_in lists an added quote that is not in the stored text together with a taken id, and records no quote row', async t => {
  const fixture = await sources(t);
  takeNote(fixture);
  const result = proposal();
  result.added.push({ page: 0, quote: MISSING });
  await refusedWithoutWriting(fixture, result, [item('added', 1, 'quote-not-found'), item('note', 0, 'id-taken')]);
});

test('a proposal whose source is gone is stored, and the plan stage answers it', async t => {
  const fixture = await sources(t);
  rmSync(fixture.source);
  assert.equal(await handIn(fixture, proposal()), ACCEPTED);
  assert.deepEqual((await step(fixture)).plan.items, [item('plan', 0, 'input-changed')]);
});

test('the same proposal handed in again while it waits for its plan is accepted without a preflight', async t => {
  const fixture = await sources(t);
  const result = proposal();
  assert.equal(await handIn(fixture, result), ACCEPTED);
  takeNote(fixture);
  const before = snapshot(fixture.vault);
  assert.equal(await handIn(fixture, result), ACCEPTED);
  assert.deepEqual(snapshot(fixture.vault), before);
});

test('an id taken between the hand-in and the step is refused by the plan stage', async t => {
  const fixture = await sources(t);
  assert.equal(await handIn(fixture, proposal()), ACCEPTED);
  takeNote(fixture);
  const answer = await step(fixture);
  assert.equal(answer.plan.status, 'refused');
  assert.deepEqual(answer.plan.items, [item('note', 0, 'id-taken')]);
});

async function firstVerdict(t) {
  const fixture = await sources(t);
  assert.equal(await handIn(fixture, proposal()), ACCEPTED);
  assert.equal((await step(fixture)).plan.status, 'complete');
  const ticket = fixture.tickets.reviewer;
  const { candidate, entries } = JSON.parse(await call(fixture, 'read_evidence', { ticket, view: 'draft' }));
  for (const { kind, index } of entries) await call(fixture, 'read_evidence', { ticket, view: 'draft', kind, index, lines: 200 });
  assert.equal(await handIn(fixture, { candidate,
    decisions: entries.map(({ kind, index }) => ({ kind, index, decision: { note: 'flagged', question: 'supported', synthesis: 'supported-except' }[kind] })),
    findings: [{ kind: 'note', index: 1, line: 24, code: 'exceeds-evidence', reason: 'wider-scope' }] }, ticket), ACCEPTED);
  return fixture;
}

function correction(note) {
  const { questions, synthesis } = proposal();
  return { added: [], questions, notes: [note], synthesis };
}

test('a correction that keeps a flagged entry is refused at hand_in and leaves both correction slots free', async t => {
  const fixture = await firstVerdict(t);
  await refusedWithoutWriting(fixture, correction({ keep: { kind: 'note', index: 1 } }),
    [item('note', 0, 'bad-keep')], fixture.tickets.judge2);
  assert.equal(readdirSync(fixture.folder).some(name => /^proposal-[45]\.json$/.test(name)), false);
});

test('a corrected entry with the bytes of a flagged one is refused at hand_in as unchanged', async t => {
  const fixture = await firstVerdict(t);
  await refusedWithoutWriting(fixture, correction({ ...proposal().notes[0], replaces: { kind: 'note', index: 1 } }),
    [item('note', 0, 'unchanged')], fixture.tickets.judge2);
});

test('a refusal by the preflight carries no title, quote or entry id', async t => {
  const fixture = await sources(t);
  takeNote(fixture);
  const result = proposal(MISSING);
  const answer = await refusedWithoutWriting(fixture, result, [item('added', 0, 'quote-not-found'), item('note', 0, 'id-taken')]);
  for (const marker of ['privateTitleMarker', 'privateQuoteMarker', NOTE_ID]) assert.ok(!answer.includes(marker), marker);
});

test('preflight leaves disagreeing saved quotes to the plan stage', async t => {
  const fixture = await sources(t, [{ claim: 'The page describes the process.', quote: QUOTE }]);
  const saved = stored(fixture, 'quotes-0.json');
  saved[0].quote = MISSING;
  writeFileSync(join(fixture.folder, 'quotes-0.json'), JSON.stringify(saved));
  const result = proposal(MISSING);
  result.claims = [{ n: 0, verdict: 'verified' }];
  assert.equal(await handIn(fixture, result), ACCEPTED);
  assert.deepEqual((await step(fixture)).plan.items, [item('plan', 0, 'input-changed')]);
});

test('preflight leaves preparation that needs repair to the plan stage', async t => {
  const fixture = await sources(t);
  // A stored source is still readable at its original path, but its id is ambiguous to capture preparation.
  put(fixture.vault, 'note', SOURCE, { sources: [SOURCE], confidence: 'high' });
  const result = proposal();
  result.added.push({ page: 0, quote: MISSING });
  assert.equal(await handIn(fixture, result), ACCEPTED);
  assert.deepEqual((await step(fixture)).plan.items, [item('added', 1, 'quote-not-found')]);
});

test('preflight discards repeats of the same kind, index and item code', async () => {
  const { distinctItems } = await import('../bin/lib/research-preflight.ts');
  const note = item('note', 0, 'id-taken');
  const otherIndex = item('note', 1, 'id-taken');
  const otherKind = item('question', 0, 'id-taken');
  const otherCode = item('note', 0, 'error');
  assert.deepEqual(distinctItems([note, otherIndex, otherKind, otherCode, { ...note }]), [note, otherIndex, otherKind, otherCode]);
});

test('preflight prints no explanation line for an item code whose text is null', async () => {
  const { preflightRefusal } = await import('../bin/lib/research-preflight.ts');
  assert.equal(preflightRefusal([item('plan', 0, 'input-changed')]),
    'bad-proposal items [{"kind":"plan","index":0,"code":"input-changed"}]');
});

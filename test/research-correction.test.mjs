// Spec 59 stage 3, step 2: when a correction round is due, the correction a second judge hands in, its preparation in
// slots 4 and 5, and the view that judge reads. Every run folder is built by the calls that build a real one.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { withheldText } from '../bin/lib/research-withheld.ts';
import { put, tmpVault } from './helpers.mjs';

const recover = async fx => (await import('../bin/lib/research-publication.ts')).recoverPublication(fx.runKey, fx.options);

const NOW = new Date('2026-01-02T12:00:00Z');
const minutesIn = minutes => new Date(NOW.getTime() + minutes * 60_000);
const QUOTE = 'The stored page says privateResearchMarker applies to the first example.';
const ADDED = 'Another privateResearchMarker sentence can be verified using stored text.';
const LATER = 'A third sentence of the stored page limits the detail to one case.';
const FIRST = '2025-12-01-first-source';
const FIRST_URL = 'https://docs.example.org/guide.html';
const NOTE_MARK = 'zqprivatenote says the detail reaches too far';
const DETAIL_LINE = 24; // where the second note's one paragraph stands in its file
const ACCEPTED = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const refusal = reason => ({ content: [{ type: 'text', text: 'refused: ' + reason }], isError: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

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
// Keeps the first note, replaces the flagged second one with a narrower one on a new quote, and drops the question.
const correction = () => ({
  added: [{ page: 0, quote: LATER }],
  questions: [],
  notes: [
    { keep: { kind: 'note', index: 1 } },
    { title: 'Further detail', summary: 'The page adds detail for one case.', confidence: 'low', blocks: [{ p: 'The page adds a detail for one case.', refs: ['c0', 'a1'] }],
      replaces: { kind: 'note', index: 2 } },
  ],
  synthesis: { ...proposal().synthesis, notes: [0, 1], questions: [] },
});

const deskCall = async (fx, name, args, options) =>
  (await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { ...fx.options, ...options })).result;
const step = (fx, options) => runResearchStep(fx.tickets.step, [], { ...fx.options, ...options });
const report = (fx, options) => researchReport(fx.runKey, { ...fx.options, ...options });
const view = async (fx, ticket, args) => {
  const { content: [{ text }], isError } = await deskCall(fx, 'read_evidence', { ticket, ...args });
  return isError ? { refusal: text } : JSON.parse(text);
};
const correct = (fx, result = correction(), options) => deskCall(fx, 'hand_in', { ticket: fx.tickets.judge2, result }, options);
const file = (fx, name) => join(fx.folder, name);
const saved = (fx, name) => JSON.parse(readFileSync(file(fx, name), 'utf8'));
const has = (fx, name) => existsSync(file(fx, name));
const snapshot = root => readdirSync(root, { recursive: true }).sort().map(name => {
  const path = join(root, name);
  return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
});
const editBody = fx => {
  const path = join(fx.vault, 'sources', `${FIRST}.md`);
  writeFileSync(path, readFileSync(path, 'utf8') + 'One more sentence.\n');
};

// A run whose one reader handed in one page, with its candidate made from the last of `proposals`.
async function candidate(t, { version = 4, proposals = [proposal()] } = {}) {
  const root = realpathSync(tmpVault('rv-correction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  put(vault, 'source', FIRST, { source_url: FIRST_URL, source_type: 'article', domain: ['security'], topics: ['http', 'tls'] },
    `# Stored source\n\n${QUOTE}\n\n${ADDED}\n\n${LATER}\n\n${'Additional details are available in the stored text. '.repeat(6)}\n`);
  const issued = createRun(vault, { question: 'What does this source establish?', slots: 1, storeText: false, liveCheck: true }, NOW, undefined, { version });
  const transport = { lookup: async () => { throw new Error('unexpected lookup'); }, request: () => { throw new Error('unexpected request'); } };
  const fx = { ...issued, root, vault, folder: join(vault, '.research-tasks', issued.runKey), options: { flag: vault, now: NOW, transport, monotonicNow: () => 0, lockWaitMs: 0 } };
  const pages = [{ url: FIRST_URL, title: 'First guide', claims: [{ claim: 'The reference supports this example.', quote: QUOTE }], domain: 'security', topics: 'http',
    summary: 'The reader summary.', authorityTier: 'primary', authorityBasis: 'official-docs' }];
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages } }), ACCEPTED);
  await step(fx);
  for (const result of proposals) {
    assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge, result }), ACCEPTED);
    await step(fx);
  }
  assert.equal((await step(fx)).plan.status, 'complete');
  return fx;
}
const flagNote = (result, fields) => {
  result.decisions.find(row => row.kind === 'note' && row.index === 2).decision = 'flagged';
  result.findings.push({ kind: 'note', index: 2, line: DETAIL_LINE, code: 'exceeds-evidence', reason: 'wider-scope', ...fields });
};
// The run with its first verdict stored: every entry read whole and supported, except the second note, which the
// synthesis names. The step has not run since.
async function decide(fx, change = result => flagNote(result, { note: NOTE_MARK })) {
  const ticket = fx.tickets.reviewer;
  const { candidate: hash, entries } = await view(fx, ticket, { view: 'draft' });
  for (const { kind, index } of entries) await view(fx, ticket, { view: 'draft', kind, index, lines: 200 });
  const result = { candidate: hash, decisions: entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' })), findings: [] };
  change(result);
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket, result }), ACCEPTED);
  return fx;
}
const due = async (t, options) => decide(await candidate(t, options));

// A correction handed in and refused by its preparation: the item codes, and no second candidate or plan.
async function refusedPlan(fx, result, items, slot = 4) {
  assert.deepEqual(await correct(fx, result), ACCEPTED);
  const answer = await step(fx);
  assert.deepEqual([answer.plan.status, answer.plan.proposal, answer.plan.items], ['refused', slot, items]);
  assert.deepEqual(saved(fx, `plan-result-${slot}.json`), { status: 'refused', items });
  assert.equal(has(fx, `candidate-${slot}.json`), false);
  assert.equal(has(fx, 'publication.json'), false);
  return answer;
}

test('correction round: a verdict whose selection holds the synthesis starts none, and the step makes the record at once', async t => {
  const fx = await decide(await candidate(t), () => {});
  const answer = await step(fx);
  assert.deepEqual([answer.correction, answer.publication.status, answer.outcome], ['none', 'complete', 'answered']);
  assert.equal(saved(fx, 'publication.json').correction, 'none');
});

test('correction round: a first selection with no synthesis and no flagged entry starts none', async t => {
  const fx = await decide(await candidate(t), result => { result.decisions.find(row => row.kind === 'synthesis').decision = 'not-reviewed'; });
  const answer = await step(fx);
  assert.deepEqual([answer.correction, answer.publication.status, answer.outcome], ['none', 'complete', 'notes']);
});

test('correction round: with fewer than 120 minutes left none starts, the first selection is published and the report says skipped-late', async t => {
  const fx = await due(t);
  const late = { now: minutesIn(241) };
  const answer = await step(fx, late);
  assert.deepEqual([answer.correction, answer.publication.status, answer.outcome], ['skipped-late', 'complete', 'notes']);
  const shown = await report(fx, { now: minutesIn(400) });
  assert.deepEqual([shown.correction, shown.outcome], ['skipped-late', 'notes']);
});

test('correction round: with 120 minutes left it is due, and the step makes no record and has no work', async t => {
  const fx = await due(t);
  const before = snapshot(fx.vault);
  const last = { now: minutesIn(240) };
  const answer = await step(fx, last);
  assert.deepEqual([answer.correction, answer.status, answer.publication.status], ['due', 'complete', 'unselected']);
  assert.deepEqual([(await report(fx, last)).correction, (await step(fx, last)).correction], ['due', 'due']);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a correction is prepared in slot 4: the kept note has its first bytes, and the candidate says what each entry is and what it was prepared against', async t => {
  const fx = await due(t);
  assert.deepEqual(await correct(fx), ACCEPTED);
  assert.equal((await report(fx)).correction, 'pending');
  const answer = await step(fx);
  assert.deepEqual([answer.correction, answer.status, answer.plan.status, answer.plan.proposal], ['candidate', 'complete', 'complete', 4]);
  assert.equal(has(fx, 'publication.json'), false);
  const first = saved(fx, 'candidate-1.json');
  const second = saved(fx, 'candidate-4.json');
  assert.deepEqual(second.correction, { first: sha256(readFileSync(file(fx, 'candidate-1.json'))), origins: [
    { kind: 'note', index: 1, origin: 'kept', from: { kind: 'note', index: 1 } },
    { kind: 'note', index: 2, origin: 'corrected', from: { kind: 'note', index: 2 } },
    { kind: 'synthesis', index: 1, origin: 'corrected', from: { kind: 'synthesis', index: 1 } },
  ] });
  assert.deepEqual(second.entries[0], first.entries[1]);
  assert.ok(second.entries[1].text.includes('The page adds a detail for one case'));
  assert.deepEqual(second.binding.sources, first.binding.sources);
  assert.deepEqual(saved(fx, 'inputs-4.json').added.map(row => [row.quote, row.found]), [[ADDED, true], [LATER, true]]);
  assert.equal((await step(fx)).correction, 'candidate');
});

test('a correction\'s own added quote that is not in the page refuses its plan by its place in the correction', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.added[0].quote = 'This whole sentence stands nowhere in the stored page.';
  assert.equal((await refusedPlan(fx, wrong, [{ kind: 'added', index: 0, code: 'quote-not-found' }])).correction, 'refused');
});

test('a correction may add quotes up to the limit of 16 over both rounds', async t => {
  const fx = await due(t);
  const over = correction();
  over.added = Array.from({ length: 16 }, () => ({ page: 0, quote: LATER }));
  assert.deepEqual(await correct(fx, over), refusal('bad-proposal too-many'));
  assert.equal(has(fx, 'proposal-4.json'), false);
  over.added.pop();
  assert.deepEqual(await correct(fx, over), ACCEPTED);
});

test('a kept entry whose bytes would differ from the first candidate\'s is refused with bad-keep', async t => {
  const fx = await due(t);
  // An alias added to the vault's taxonomy during the round renders the kept note's topics another way.
  writeFileSync(join(fx.root, '.research-vault.json'), JSON.stringify({ vault: 'vault', taxonomy_extensions: { topic_aliases: { tls: 'transport-security' } } }));
  await refusedPlan(fx, correction(), [{ kind: 'note', index: 0, code: 'bad-keep' }]);
});

test('keeping an entry the first reviewer flagged is refused with bad-keep', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.notes[1] = { keep: { kind: 'note', index: 2 } };
  await refusedPlan(fx, wrong, [{ kind: 'note', index: 1, code: 'bad-keep' }]);
});

test('keeping the synthesis in the place of a note, or a note that does not exist, is refused with bad-keep', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.notes[0] = { keep: { kind: 'synthesis', index: 1 } };
  wrong.notes[1] = { keep: { kind: 'note', index: 9 } };
  await refusedPlan(fx, wrong, [{ kind: 'note', index: 0, code: 'bad-keep' }, { kind: 'note', index: 1, code: 'bad-keep' }]);
});

test('two entries that replace one, and an entry that replaces one that does not exist, are refused with bad-replaces', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.notes.push({ ...wrong.notes[1], title: 'Another detail' }, { ...wrong.notes[1], title: 'Third detail', replaces: { kind: 'question', index: 7 } });
  await refusedPlan(fx, wrong, [{ kind: 'note', index: 2, code: 'bad-replaces' }, { kind: 'note', index: 3, code: 'bad-replaces' }]);
});

test('a correction that repeats a flagged entry\'s bytes is refused with unchanged', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.notes[1] = { ...proposal().notes[1], replaces: { kind: 'note', index: 2 } };
  await refusedPlan(fx, wrong, [{ kind: 'note', index: 1, code: 'unchanged' }]);
});

test('a source\'s body edited between the rounds refuses the correction with changed', async t => {
  const fx = await due(t);
  editBody(fx);
  await refusedPlan(fx, correction(), [{ kind: 'plan', index: 0, code: 'changed' }]);
});

test('a source\'s body edited while a correction\'s preparation was stopped refuses it with changed', async t => {
  const fx = await due(t);
  assert.deepEqual(await correct(fx), ACCEPTED);
  const stop = new Error('clean stop');
  await assert.rejects(step(fx, { event: point => { if (point === 'after-plan-file') throw stop; } }), error => error === stop);
  editBody(fx);
  assert.deepEqual((await step(fx, { now: minutesIn(15) })).plan.items, [{ kind: 'plan', index: 0, code: 'changed' }]);
  assert.equal(has(fx, 'candidate-4.json'), false);
});

test('a refused correction allows one more in slot 5, and a second refusal gives stopped', async t => {
  const fx = await due(t);
  const wrong = correction();
  wrong.notes[1] = { keep: { kind: 'note', index: 2 } };
  const items = [{ kind: 'note', index: 1, code: 'bad-keep' }];
  assert.equal((await refusedPlan(fx, wrong, items)).correction, 'refused');
  assert.equal((await refusedPlan(fx, wrong, items, 5)).correction, 'stopped');
  const before = snapshot(fx.vault);
  assert.deepEqual(await correct(fx), refusal('not-ready'));
  assert.deepEqual([(await step(fx)).correction, (await step(fx)).status], ['stopped', 'complete']);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('the same correction again is accepted and another is already-used while it waits for its plan', async t => {
  const fx = await due(t);
  assert.deepEqual(await correct(fx), ACCEPTED);
  const before = snapshot(fx.folder);
  assert.deepEqual(await correct(fx), ACCEPTED);
  const other = correction();
  other.synthesis.summary = 'Another summary of the finding.';
  assert.deepEqual(await correct(fx, other), refusal('already-used'));
  assert.deepEqual(snapshot(fx.folder), before);
});

test('a correction after three first-round proposals is prepared, and the first candidate is still what the first round\'s readers read', async t => {
  const unfound = proposal();
  unfound.added[0].quote = 'This whole sentence stands nowhere in the stored page.';
  const other = structuredClone(unfound);
  other.notes[0].summary = 'Another summary of the finding.';
  const fx = await due(t, { proposals: [unfound, other, proposal()] });
  assert.equal(has(fx, 'candidate-3.json'), true);
  assert.deepEqual(await correct(fx), ACCEPTED);
  assert.equal((await step(fx)).correction, 'candidate');
  assert.equal(saved(fx, 'candidate-4.json').correction.first, sha256(readFileSync(file(fx, 'candidate-3.json'))));
  const draft = await view(fx, fx.tickets.reviewer, { view: 'draft' });
  assert.equal(draft.candidate, sha256(readFileSync(file(fx, 'candidate-3.json'))));
  assert.equal(draft.entries.length, 4);
  const { text } = withheldText(fx.runKey, { flag: fx.vault, isTTY: true });
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('== ')), ['== note 2: flagged ==', '== synthesis 1: supported, held back for what it names ==']);
});

test('a correction handed in before a round is due is refused not-ready and stores nothing', async t => {
  const fx = await candidate(t);
  const before = snapshot(fx.vault);
  assert.deepEqual(await correct(fx), refusal('not-ready'));
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a correction handed in after recovery made the publication record is refused closed and stores nothing', async t => {
  const fx = await due(t);
  assert.equal((await recover(fx)).publication.status, 'complete');
  const before = snapshot(fx.vault);
  assert.deepEqual(await correct(fx), refusal('closed'));
  assert.deepEqual(snapshot(fx.vault), before);
  assert.equal((await report(fx)).correction, 'due');
});

test('the correction view gives the first round\'s entries, decisions, findings with their note, and what a correction inherits', async t => {
  const fx = await candidate(t);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  const { hits: [{ handle, n }] } = await view(fx, fx.tickets.reviewer, { view: 'vault', words: ['unrelatedMarker'] });
  await decide(fx, result => {
    flagNote(result, { note: NOTE_MARK, against: { page: 0, line: 3 }, group: 2 });
    flagNote(result, { code: 'contradicted-vault', reason: 'says-otherwise', against: { entry: handle, line: n } });
  });
  const listing = await view(fx, fx.tickets.judge2, { view: 'correction' });
  assert.deepEqual(listing.items.filter(row => row.item === 'entry').map(row => [row.kind, row.index, row.decision, row.title]), [
    ['question', 1, 'supported', 'Open issue'], ['note', 1, 'supported', 'Reference finding'],
    ['note', 2, 'flagged', 'Further detail'], ['synthesis', 1, 'supported', 'Overall finding']]);
  assert.deepEqual(listing.items.filter(row => row.item === 'finding'), [
    { item: 'finding', kind: 'note', index: 2, line: DETAIL_LINE, code: 'exceeds-evidence', reason: 'wider-scope', group: 2, against: { page: 0, line: 3 }, note: NOTE_MARK },
    { item: 'finding', kind: 'note', index: 2, line: DETAIL_LINE, code: 'contradicted-vault', reason: 'says-otherwise', against: 'vault-entry' }]);
  assert.deepEqual(listing.items.at(-1), { item: 'added', ref: 'a0', page: 0, quote: ADDED });
  const entry = await view(fx, fx.tickets.judge2, { view: 'correction', kind: 'note', index: 2, from: DETAIL_LINE });
  assert.deepEqual([entry.decision, entry.lines], ['flagged', [{ n: DETAIL_LINE, text: `The page adds a detail\\. (sources: ${FIRST})` }]]);
});

test('only the correcting judge is given the correction view', async t => {
  const fx = await due(t);
  assert.equal((await view(fx, fx.tickets.judge2, { view: 'correction' })).view, 'correction');
  for (const ticket of [fx.tickets.judge, fx.tickets.reviewer]) {
    assert.deepEqual(await view(fx, ticket, { view: 'correction' }), { refusal: 'refused: bad-arguments' });
  }
});

test('the correcting judge reads the judge\'s views on a call count of its own', async t => {
  const fx = await due(t);
  const { judge, judge2 } = fx.tickets;
  const views = [{ view: 'list' }, { view: 'page', page: 0 }, { view: 'text', page: 0 }, { view: 'search', words: ['privateResearchMarker'] }];
  for (const args of views) assert.deepEqual(await view(fx, judge2, args), await view(fx, judge, args));
  await view(fx, judge2, { view: 'correction' });
  assert.deepEqual([saved(fx, 'correction-evidence-count.json'), saved(fx, 'evidence-count.json')], [5, 4]);
});

test('the first reviewer\'s note is in the correction view and in no step answer, report or recovery answer', async t => {
  const fx = await due(t);
  assert.ok(JSON.stringify(await view(fx, fx.tickets.judge2, { view: 'correction' })).includes(NOTE_MARK));
  const said = [await step(fx), await report(fx)];
  assert.deepEqual(await correct(fx), ACCEPTED);
  said.push(await report(fx), await step(fx), await report(fx), await recover(fx), await report(fx));
  assert.ok(!JSON.stringify(said).includes(NOTE_MARK));
});

for (const [what, name] of [['proposal', 'proposal-4.json'], ['candidate', 'candidate-4.json'], ['plan result', 'plan-result-4.json']]) {
  test(`a half-written ${what} of slot 4 stops the correction and no reader of the first round`, async t => {
    const fx = await due(t);
    assert.deepEqual(await correct(fx), ACCEPTED);
    if (name !== 'proposal-4.json') await step(fx);
    writeFileSync(file(fx, name), '{"kind":"prop');
    assert.equal((await step(fx)).correction, 'stopped');
    assert.equal((await view(fx, fx.tickets.reviewer, { view: 'draft' })).entries.length, 4);
    assert.ok(withheldText(fx.runKey, { flag: fx.vault, isTTY: true }).text.includes('== note 2: flagged =='));
    assert.equal((await recover(fx)).outcome, 'notes');
  });
}

test('a version-3 run with a flagged note and a withheld synthesis publishes at once, and nothing of it names a correction', async t => {
  const fx = await due(t, { version: 3 });
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, 'correction' in answer], ['complete', 'notes', false]);
  assert.deepEqual(Object.keys(saved(fx, 'publication.json')), ['operationId', 'candidate', 'verdict', 'rows']);
  assert.equal('correction' in await report(fx), false);
});

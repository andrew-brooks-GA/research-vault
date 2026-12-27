// Spec 59 stage 3, step 2: when a correction round is due, the correction a second judge hands in, its preparation in
// slots 4 and 5, and the view that judge reads. Step 3: what the second reviewer reads and the verdict it hands in.
// Step 4: publication after the round, recovery, the report and `research withheld`. Every run folder is built by the calls that build a real one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { withheldText } from '../bin/lib/research-withheld.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const recover = async (fx, options) => (await import('../bin/lib/research-publication.ts')).recoverPublication(fx.runKey, { ...fx.options, ...options });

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
// Store an older client's hand-in so the plan stage checks it independently of Desk's preflight.
const storeProposal = (fx, slot, result) =>
  writeFileSync(file(fx, `proposal-${slot}.json`), JSON.stringify({ kind: 'proposal', resultSha256: sha256(JSON.stringify(result)), result }) + '\n');
const snapshot = root => readdirSync(root, { recursive: true }).sort().map(name => {
  const path = join(root, name);
  return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
});
const editBody = fx => {
  const path = join(fx.vault, 'sources', `${FIRST}.md`);
  writeFileSync(path, readFileSync(path, 'utf8') + 'One more sentence.\n');
};

// A run whose one reader handed in one page, with its candidate made from the last of `proposals`.
async function candidate(t, { version = 4, proposals = [proposal()], config } = {}) {
  const root = realpathSync(tmpVault('rv-correction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  if (config) writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault', ...config }));
  put(vault, 'source', FIRST, { source_url: FIRST_URL, source_type: 'article', domain: ['security'], topics: ['http', 'tls'] },
    `# Stored source\n\n${QUOTE}\n\n${ADDED}\n\n${LATER}\n\n${'Additional details are available in the stored text. '.repeat(6)}\n`);
  const issued = createRun(vault, { question: 'What does this source establish?', slots: 1, storeText: false, liveCheck: true }, NOW, undefined, { version });
  const transport = { lookup: async () => { throw new Error('unexpected lookup'); }, request: () => { throw new Error('unexpected request'); } };
  const fx = { ...issued, root, vault, folder: join(vault, '.research-tasks', issued.runKey), options: { flag: vault, now: NOW, transport, monotonicNow: () => 0, lockWaitMs: 0 } };
  const pages = [{ url: FIRST_URL, title: 'First guide', claims: [{ claim: 'The reference supports this example.', quote: QUOTE }], domain: 'security', topics: 'http',
    summary: 'The reader summary.', authorityTier: 'primary', authorityBasis: 'official-docs' }];
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages } }), ACCEPTED);
  await step(fx);
  for (const [index, result] of proposals.entries()) {
    if (index + 1 < proposals.length) storeProposal(fx, index + 1, result);
    else assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge, result }), ACCEPTED);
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
  storeProposal(fx, slot, result);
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
  assert.deepEqual([answer.publication.status, answer.outcome, 'correction' in answer, 'rounds' in answer], ['complete', 'notes', false, false]);
  assert.deepEqual(Object.keys(saved(fx, 'publication.json')), ['operationId', 'candidate', 'verdict', 'rows']);
  assert.equal('correction' in await report(fx), false);
});

// The second reviewer (spec 59 stage 3, step 3). The second candidate holds the kept note 1, the corrected note 2, which
// has the id the first one had, and the new synthesis.
async function prepared(fx) {
  assert.deepEqual(await correct(fx), ACCEPTED);
  assert.equal((await step(fx)).correction, 'candidate');
  return fx;
}
const second = async t => prepared(await due(t));
const SECOND_DECISIONS = [{ kind: 'note', index: 2, decision: 'supported' }, { kind: 'synthesis', index: 1, decision: 'supported' }];
const readWhole = async (fx, entries) => {
  for (const { kind, index } of entries) assert.equal((await view(fx, fx.tickets.reviewer2, { view: 'draft', kind, index, lines: 200 })).next, undefined);
};
const secondVerdict = fx => ({ candidate: sha256(readFileSync(file(fx, 'candidate-4.json'))), decisions: structuredClone(SECOND_DECISIONS), findings: [] });
const reviewAgain = (fx, result = secondVerdict(fx), options) => deskCall(fx, 'hand_in', { ticket: fx.tickets.reviewer2, result }, options);
// A second verdict that is refused leaves the first one as it was, and none of its own.
async function refusedVerdict(fx, result, reason, options) {
  const before = readFileSync(file(fx, 'verdict.json'));
  assert.deepEqual(await reviewAgain(fx, result, options), refusal(reason));
  assert.equal(has(fx, 'verdict-2.json'), false);
  assert.deepEqual(readFileSync(file(fx, 'verdict.json')), before);
}

test('the second reviewer\'s draft listing marks the kept entries, which can be read, and the first reviewer\'s is still the first candidate\'s', async t => {
  const fx = await second(t);
  const { candidate: hash, entries } = await view(fx, fx.tickets.reviewer2, { view: 'draft' });
  assert.equal(hash, sha256(readFileSync(file(fx, 'candidate-4.json'))));
  assert.deepEqual(entries.map(row => [row.kind, row.index, row.kept]), [['note', 1, true], ['note', 2, undefined], ['synthesis', 1, undefined]]);
  const kept = await view(fx, fx.tickets.reviewer2, { view: 'draft', kind: 'note', index: 1, lines: 200 });
  assert.deepEqual([kept.candidate, kept.total, kept.lines[0]], [hash, entries[0].lines, { n: 1, text: '---' }]);
  const first = await view(fx, fx.tickets.reviewer, { view: 'draft' });
  assert.equal(first.candidate, sha256(readFileSync(file(fx, 'candidate-1.json'))));
  assert.deepEqual(first.entries.map(row => [row.kind, row.index, 'kept' in row]), [['question', 1, false], ['note', 1, false], ['note', 2, false], ['synthesis', 1, false]]);
});

test('the second reviewer\'s page view shows the added quotes of both rounds', async t => {
  const fx = await second(t);
  const { claims } = await view(fx, fx.tickets.reviewer2, { view: 'page', page: 0 });
  assert.deepEqual(claims.slice(1).map(row => [row.added, row.quote, row.found]), [[0, ADDED, true], [1, LATER, true]]);
});

test('a second reviewer reads nothing until a second candidate is ready', async t => {
  const fx = await due(t);
  const ask = () => view(fx, fx.tickets.reviewer2, { view: 'draft' });
  assert.deepEqual(await ask(), { refusal: 'refused: not-ready' });
  await prepared(fx);
  assert.equal((await ask()).view, 'draft');
});

test('the second reviewer\'s calls are counted apart from the first reviewer\'s', async t => {
  const fx = await second(t);
  const before = readFileSync(file(fx, 'review-evidence-count.json'));
  await view(fx, fx.tickets.reviewer2, { view: 'draft' });
  assert.equal((await view(fx, fx.tickets.reviewer2, { view: 'list' })).view, 'list');
  assert.equal(saved(fx, 'review-evidence-count-2.json'), 2);
  assert.deepEqual(readFileSync(file(fx, 'review-evidence-count.json')), before);
  assert.deepEqual((await deskCall(fx, 'read_evidence', { ticket: fx.tickets.reviewer2, view: 'list' }, { evidenceCallLimit: 2 })), refusal('call-limit'));
});

test('no view gives the second reviewer the first verdict\'s findings or note', async t => {
  const fx = await candidate(t);
  await decide(fx, result => flagNote(result, { note: NOTE_MARK }));
  await prepared(fx);
  const ticket = fx.tickets.reviewer2;
  const { entries } = await view(fx, ticket, { view: 'draft' });
  const asked = [{ view: 'draft' }, ...entries.map(({ kind, index }) => ({ view: 'draft', kind, index, lines: 200 })), { view: 'list' },
    { view: 'page', page: 0 }, { view: 'text', page: 0 }, { view: 'search', words: ['privateResearchMarker'] }, { view: 'vault', words: ['privateResearchMarker'] }];
  const said = [];
  for (const args of asked) {
    const answer = await view(fx, ticket, args);
    assert.equal(answer.view, args.view);
    said.push(JSON.stringify(answer));
  }
  for (const secret of [NOTE_MARK, 'exceeds-evidence', 'wider-scope', 'flagged', '"findings"']) assert.ok(!said.join('\n').includes(secret), secret);
  assert.deepEqual(await view(fx, ticket, { view: 'correction' }), { refusal: 'refused: bad-arguments' });
});

test('a second verdict is stored as verdict-2.json, the round is decided, and the first verdict keeps its bytes', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS);
  const before = readFileSync(file(fx, 'verdict.json'));
  const result = secondVerdict(fx);
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  const { reviewer, resultSha256, ...rest } = saved(fx, 'verdict-2.json');
  assert.deepEqual(rest, { candidate: result.candidate, instructions: 4, result, entries: [] });
  assert.equal(reviewer, saved(fx, 'verdict.json').reviewer);
  assert.equal(resultSha256, sha256(JSON.stringify(result)));
  assert.deepEqual(readFileSync(file(fx, 'verdict.json')), before);
  assert.equal((await report(fx)).correction, 'decided');
});

test('the same second verdict again is accepted and another is already-used', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS);
  assert.deepEqual(await reviewAgain(fx), ACCEPTED);
  const before = snapshot(fx.folder);
  assert.deepEqual(await reviewAgain(fx), ACCEPTED);
  const other = secondVerdict(fx);
  other.decisions[1].decision = 'not-reviewed';
  assert.deepEqual(await reviewAgain(fx, other), refusal('already-used'));
  assert.deepEqual(snapshot(fx.folder), before);
});

test('a decision, or a finding, of the second reviewer on a kept entry is refused with kept-entry', async t => {
  const fx = await second(t);
  await readWhole(fx, [{ kind: 'note', index: 1 }, ...SECOND_DECISIONS]);
  const decided = secondVerdict(fx);
  decided.decisions.unshift({ kind: 'note', index: 1, decision: 'supported' });
  await refusedVerdict(fx, decided, 'bad-verdict kept-entry');
  const found = secondVerdict(fx);
  found.findings.push({ kind: 'note', index: 1, line: 1, code: 'exceeds-evidence', reason: 'wider-scope' });
  await refusedVerdict(fx, found, 'bad-verdict kept-entry');
});

test('supported for a corrected entry the second reviewer did not read whole is refused, though the first reviewer read every line', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS.slice(1));
  await refusedVerdict(fx, secondVerdict(fx), 'bad-verdict not-covered');
});

test('a replacement with its first id and another body, and the synthesis that names it, are the second reviewer\'s to decide', async t => {
  const fx = await second(t);
  const [before, after] = ['candidate-1.json', 'candidate-4.json'].map(name => saved(fx, name).entries.find(row => row.kind === 'note' && row.index === 2));
  assert.equal(after.id, before.id);
  assert.notEqual(after.text, before.text);
  await readWhole(fx, SECOND_DECISIONS);
  for (const left of [0, 1]) {
    const short = secondVerdict(fx);
    short.decisions.splice(left, 1);
    await refusedVerdict(fx, short, 'bad-verdict bad-decision');
  }
  assert.deepEqual(await reviewAgain(fx), ACCEPTED);
});

test('a handle given to the first reviewer is refused for the second, whose own handle is taken', async t => {
  const fx = await candidate(t);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  const search = ticket => view(fx, ticket, { view: 'vault', words: ['unrelatedMarker'] });
  const { hits: [{ handle, n }] } = await search(fx.tickets.reviewer);
  await prepared(await decide(fx));
  await readWhole(fx, SECOND_DECISIONS);
  const result = secondVerdict(fx);
  flagNote(result, { code: 'contradicted-vault', reason: 'says-otherwise', against: { entry: handle, line: n } });
  assert.deepEqual(await view(fx, fx.tickets.reviewer2, { view: 'entry', handle }), { refusal: 'refused: bad-arguments' });
  await refusedVerdict(fx, result, 'bad-verdict bad-against');
  assert.equal((await search(fx.tickets.reviewer2)).hits[0].handle, handle);
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  assert.deepEqual(saved(fx, 'verdict-2.json').entries.map(row => [row.handle, row.name]), [[handle, '2025-11-01-elsewhere.md']]);
});

test('a second verdict handed in after recovery made the publication record is refused closed and stores nothing', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS);
  assert.equal((await recover(fx)).publication.status, 'complete');
  const before = snapshot(fx.vault);
  await refusedVerdict(fx, secondVerdict(fx), 'closed');
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a second verdict is refused not-ready before a second candidate is ready, and taken after', async t => {
  const fx = await due(t);
  const early = { candidate: sha256(readFileSync(file(fx, 'candidate-1.json'))), decisions: structuredClone(SECOND_DECISIONS), findings: [] };
  await refusedVerdict(fx, early, 'not-ready');
  assert.deepEqual(await correct(fx), ACCEPTED);
  await refusedVerdict(fx, early, 'not-ready');
  await step(fx);
  await readWhole(fx, SECOND_DECISIONS);
  assert.deepEqual(await reviewAgain(fx), ACCEPTED);
});

test('a second verdict is refused not-ready when the first one was edited, and taken when it is put back', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS);
  const first = readFileSync(file(fx, 'verdict.json'), 'utf8');
  writeFileSync(file(fx, 'verdict.json'), first.replace('"flagged"', '"supported"'));
  await refusedVerdict(fx, secondVerdict(fx), 'not-ready');
  writeFileSync(file(fx, 'verdict.json'), first);
  assert.deepEqual(await reviewAgain(fx), ACCEPTED);
});

test('a cancel that arrives while a second verdict waits for the writer lock refuses it', async t => {
  const fx = await second(t);
  await readWhole(fx, SECOND_DECISIONS);
  const lock = join(fx.vault, '.capture-operations', 'writer.lock');
  mkdirSync(lock);
  let waited = 0;
  // The marker is made after the first ticket check, and the lock let go.
  await refusedVerdict(fx, secondVerdict(fx), 'cancelled', { lockWaitMs: 5000, lockPollMs: 10, monotonicNow: undefined, event: point => {
    if (point !== 'waiting-for-writer-lock' || waited++) return;
    writeFileSync(file(fx, 'cancelled'), '');
    rmdirSync(lock);
  } });
  assert.ok(waited > 0);
});

test('the stored second verdict is read back with its decisions, and is invalid with one for a kept entry or for another candidate', async t => {
  const { storedVerdict } = await import('../bin/lib/research-publication.ts');
  const fx = await second(t);
  const candidate = saved(fx, 'candidate-4.json');
  const result = secondVerdict(fx);
  const read = () => storedVerdict(fx.folder, candidate, result.candidate, 2);
  assert.equal(read(), undefined);
  await readWhole(fx, SECOND_DECISIONS);
  flagNote(result, { note: NOTE_MARK });
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  const stored = saved(fx, 'verdict-2.json');
  assert.deepEqual(read(), { decisions: result.decisions, entries: [], sha256: sha256(readFileSync(file(fx, 'verdict-2.json'))), reviewer: stored.reviewer, instructions: 4,
    findings: [{ kind: 'note', index: 2, line: DETAIL_LINE, code: 'exceeds-evidence', reason: 'wider-scope' }] });
  assert.equal(storedVerdict(fx.folder, candidate, sha256(readFileSync(file(fx, 'candidate-1.json'))), 2), 'invalid');
  const edited = { ...result, decisions: [{ kind: 'note', index: 1, decision: 'supported' }, ...result.decisions] };
  writeFileSync(file(fx, 'verdict-2.json'), JSON.stringify({ ...stored, resultSha256: sha256(JSON.stringify(edited)), result: edited }));
  assert.equal(read(), 'invalid');
});

// Publication after a round (spec 59 stage 3, step 4).
const STOP = new Error('clean stop');
const SECOND_MARK = 'zqsecondnote says the detail still reaches too far';
const KEPT = 'notes/2026-01-02-reference-finding.md';
const CORRECTED = 'notes/2026-01-02-further-detail.md';
const SYNTHESIS = 'synthesis/2026-01-02-overall-finding.md';
const QUESTION = 'questions/2026-01-02-open-issue.md';
const LEDGER = '.research-vault-ledger.jsonl';
const ledger = fx => existsSync(join(fx.vault, LEDGER)) ? readFileSync(join(fx.vault, LEDGER), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const entryFiles = fx => ['notes', 'questions', 'synthesis'].flatMap(folder => existsSync(join(fx.vault, folder)) ? readdirSync(join(fx.vault, folder)).map(name => `${folder}/${name}`) : []).sort();
const bytesOf = (fx, path) => readFileSync(join(fx.vault, path), 'utf8');
const textIn = (fx, name, path) => saved(fx, name).entries.find(entry => entry.path === path).text;
const stopAt = (fx, point) => assert.rejects(step(fx, { event: fired => { if (fired === point) throw STOP; } }), error => error === STOP);
// The run with its second verdict stored: every entry that was not kept is read whole and supported, unless changed.
async function decideAgain(fx, change = () => {}) {
  await readWhole(fx, SECOND_DECISIONS);
  const result = secondVerdict(fx);
  change(result);
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  return fx;
}
const twice = async (t, change) => decideAgain(await second(t), change);
const flagAll = result => {
  flagNote(result, { note: SECOND_MARK });
  result.decisions[1].decision = 'flagged';
  result.findings.push({ kind: 'synthesis', index: 1, line: 1, code: 'other', reason: 'other' });
};
const outcomeOf = answer => [answer.publication.status, answer.outcome, answer.rounds, answer.correction];
const roundOne = fx => {
  const { round, firstVerdict, candidate: hash } = saved(fx, 'publication.json');
  assert.deepEqual([round, firstVerdict, hash], [1, undefined, sha256(readFileSync(file(fx, 'candidate-1.json')))]);
};

test('the round delivers: the kept note has its first bytes, the corrected note and the synthesis the second candidate\'s, and the one PASS row the second reviewer\'s hash', async t => {
  const fx = await due(t);
  // The first verdict came from another version of the reviewer, as after an upgrade during the run.
  const first = saved(fx, 'verdict.json');
  writeFileSync(file(fx, 'verdict.json'), JSON.stringify({ ...first, reviewer: 'a'.repeat(64) }));
  await decideAgain(await prepared(fx));
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'answered', 2, 'decided']);
  assert.deepEqual(entryFiles(fx), [CORRECTED, KEPT, SYNTHESIS].sort());
  assert.equal(bytesOf(fx, KEPT), textIn(fx, 'candidate-1.json', KEPT));
  assert.equal(bytesOf(fx, CORRECTED), textIn(fx, 'candidate-4.json', CORRECTED));
  assert.notEqual(bytesOf(fx, CORRECTED), textIn(fx, 'candidate-1.json', CORRECTED));
  assert.equal(bytesOf(fx, SYNTHESIS), textIn(fx, 'candidate-4.json', SYNTHESIS));
  const { reviewer, instructions } = saved(fx, 'verdict-2.json');
  assert.deepEqual(ledger(fx).map(row => [row.verdict, row.reviewer, row.note]), [['PASS', reviewer, `research run ${fx.runKey}, review instructions ${instructions}`]]);
  const record = saved(fx, 'publication.json');
  const hashes = ['candidate-4.json', 'verdict-2.json', 'verdict.json'].map(name => sha256(readFileSync(file(fx, name))));
  assert.deepEqual([record.round, record.candidate, record.verdict, record.firstVerdict], [2, ...hashes]);
});

test('a second verdict that flags everything it decides leaves the kept note written and the outcome notes', async t => {
  const fx = await twice(t, flagAll);
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'notes', 2, 'decided']);
  assert.deepEqual([entryFiles(fx), ledger(fx)], [[KEPT], []]);
});

for (const [what, reach, correctionValue] of [
  ['only a correction\'s proposal', async fx => assert.deepEqual(await correct(fx), ACCEPTED), 'pending'],
  ['a second candidate and no second verdict', prepared, 'candidate'],
  ['a refused first correction', async fx => {
    const wrong = correction();
    wrong.notes[1] = { keep: { kind: 'note', index: 2 } };
    await refusedPlan(fx, wrong, [{ kind: 'note', index: 1, code: 'bad-keep' }]);
  }, 'refused'],
]) {
  test(`a run killed in the round with ${what}: recovery publishes the first selection, and rounds is 1`, async t => {
    const fx = await due(t);
    await reach(fx);
    const answer = await recover(fx);
    assert.deepEqual([answer.publication.status, answer.outcome, answer.rounds], ['complete', 'notes', 1]);
    assert.deepEqual(outcomeOf(await report(fx)), ['complete', 'notes', 1, correctionValue]);
    assert.deepEqual(entryFiles(fx), [KEPT, QUESTION]);
    roundOne(fx);
  });
}

test('a run killed after the second verdict and before the record: recovery publishes the second selection', async t => {
  const fx = await twice(t);
  const answer = await recover(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, answer.rounds], ['complete', 'answered', 2]);
  assert.equal(bytesOf(fx, CORRECTED), textIn(fx, 'candidate-4.json', CORRECTED));
});

test('a second verdict that was edited: the step makes no record, and recovery publishes the first selection', async t => {
  const fx = await twice(t);
  writeFileSync(file(fx, 'verdict-2.json'), '{"candidate":');
  const before = snapshot(fx.vault);
  assert.deepEqual(outcomeOf(await step(fx)), ['unselected', undefined, undefined, 'stopped']);
  assert.deepEqual(snapshot(fx.vault), before);
  assert.deepEqual([(await recover(fx)).outcome, entryFiles(fx)], ['notes', [KEPT, QUESTION]]);
  roundOne(fx);
});

for (const [what, quick] of [['recovery', 'recover'], ['the second verdict', 'verdict']]) {
  test(`a recovery and a second verdict wait for the writer lock together and ${what} is first: it decides, and the files agree with it`, async t => {
    const fx = await second(t);
    await readWhole(fx, SECOND_DECISIONS);
    const lock = join(fx.vault, '.capture-operations', 'writer.lock');
    mkdirSync(lock);
    const waiting = new Set();
    // The lock is let go once both wait. The one that looks again soon takes it.
    const options = who => ({ lockWaitMs: 20_000, lockPollMs: who === quick ? 5 : 1000, monotonicNow: undefined, event: point => {
      if (point !== 'waiting-for-writer-lock' || waiting.has(who)) return;
      waiting.add(who);
      if (waiting.size === 2) rmdirSync(lock);
    } });
    const [recovered, handedIn] = await Promise.all([recover(fx, options('recover')), reviewAgain(fx, secondVerdict(fx), options('verdict'))]);
    const verdictFirst = quick === 'verdict';
    assert.deepEqual(handedIn, verdictFirst ? ACCEPTED : refusal('closed'));
    assert.equal(has(fx, 'verdict-2.json'), verdictFirst);
    assert.deepEqual([recovered.publication.status, recovered.outcome, recovered.rounds], verdictFirst ? ['complete', 'answered', 2] : ['complete', 'notes', 1]);
    assert.equal(saved(fx, 'publication.json').round, verdictFirst ? 2 : 1);
    assert.deepEqual(entryFiles(fx), verdictFirst ? [CORRECTED, KEPT, SYNTHESIS].sort() : [KEPT, QUESTION]);
  });
}

test('a cancel during the round, before any record, publishes nothing', async t => {
  const fx = await twice(t);
  await cancelRun(fx.vault, fx.runKey);
  const before = snapshot(fx.vault);
  assert.deepEqual(await step(fx), { refusal: 'cancelled' });
  const answer = await recover(fx);
  assert.deepEqual([answer.code, answer.publication.status, answer.outcome, answer.rounds], ['cancelled', 'unselected', undefined, undefined]);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a cancel after the record of the second round does not stop the recovery', async t => {
  const fx = await twice(t);
  await stopAt(fx, 'after-record');
  await cancelRun(fx.vault, fx.runKey);
  const answer = await recover(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, answer.rounds], ['complete', 'answered', 2]);
});

test('a run that expires during the round publishes nothing, and the report shows no outcome', async t => {
  const fx = await second(t);
  const late = { now: minutesIn(361) };
  const before = snapshot(fx.vault);
  assert.equal((await recover(fx, late)).code, 'expired');
  assert.deepEqual(await reviewAgain(fx, secondVerdict(fx), late), refusal('expired'));
  assert.deepEqual(outcomeOf(await report(fx, late)), ['unselected', undefined, undefined, 'candidate']);
  assert.deepEqual(snapshot(fx.vault), before);
});

for (const [what, name, damage] of [
  ['candidate is gone', 'candidate-4.json', path => rmSync(path)],
  ['second verdict is gone', 'verdict-2.json', path => rmSync(path)],
  ['first verdict was edited', 'verdict.json', path => writeFileSync(path, readFileSync(path, 'utf8').replace('"flagged"', '"supported"'))],
  ['first verdict is another one', 'verdict.json', path => writeFileSync(path, readFileSync(path, 'utf8').replace(/"reviewer":"[a-f0-9]+"/, `"reviewer":"${'a'.repeat(64)}"`))],
]) {
  test(`a record of the second round whose ${what} needs repair, and the first selection is not published`, async t => {
    const fx = await twice(t);
    await stopAt(fx, 'after-record');
    damage(file(fx, name));
    const before = snapshot(fx.folder).filter(([path]) => !path.startsWith('step-'));
    for (const answer of [await step(fx), await recover(fx), await report(fx)]) {
      assert.deepEqual([answer.publication, answer.outcome, answer.rounds], [{ status: 'needs-repair', code: 'state-io' }, undefined, 2]);
    }
    assert.deepEqual(withheldText(fx.runKey, { flag: fx.vault, isTTY: true }), { refusal: 'state-io' });
    assert.deepEqual(entryFiles(fx), []);
    assert.deepEqual(snapshot(fx.folder).filter(([path]) => !path.startsWith('step-')), before);
  });
}

test('recovery run twice after the ledger row of a second round was appended adds no second row', async t => {
  const fx = await twice(t);
  await stopAt(fx, 'after-ledger-row');
  assert.equal(ledger(fx).length, 1);
  for (let i = 0; i < 2; i++) assert.equal((await recover(fx)).outcome, 'answered');
  assert.equal(ledger(fx).length, 1);
});

// A first verdict that flags the question and the second note; a correction that drops the one and puts the other's
// replacement first; and a second verdict that flags the replacement.
async function reordered(t) {
  const fx = await decide(await candidate(t), result => {
    flagNote(result, { note: NOTE_MARK });
    result.decisions[0].decision = 'flagged';
    result.findings.push({ kind: 'question', index: 1, line: 1, code: 'other', reason: 'other' });
  });
  const swapped = correction();
  swapped.notes.reverse();
  assert.deepEqual(await correct(fx, swapped), ACCEPTED);
  await step(fx);
  const decisions = [{ kind: 'note', index: 1, decision: 'flagged' }, { kind: 'synthesis', index: 1, decision: 'supported' }];
  await readWhole(fx, decisions);
  const result = { ...secondVerdict(fx), decisions, findings: [{ kind: 'note', index: 1, line: DETAIL_LINE, code: 'exceeds-evidence', reason: 'count', note: SECOND_MARK }] };
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  return fx;
}

test('the report after two rounds gives each first finding apart with what became of its entry, and counts only the second candidate\'s', async t => {
  const fx = await reordered(t);
  await step(fx);
  const shown = await report(fx);
  assert.deepEqual(outcomeOf(shown), ['complete', 'notes', 2, 'decided']);
  assert.deepEqual(shown.earlier, [
    { kind: 'note', index: 2, line: DETAIL_LINE, code: 'exceeds-evidence', written: false, reason: 'wider-scope', became: 'replaced', by: { kind: 'note', index: 1 } },
    { kind: 'question', index: 1, line: 1, code: 'other', written: false, reason: 'other', became: 'dropped' }]);
  assert.deepEqual(shown.findings, [{ kind: 'note', index: 1, line: DETAIL_LINE, code: 'exceeds-evidence', written: false, reason: 'count' }]);
  assert.equal(shown.statements, 1);
  assert.deepEqual(shown.decisions, { supported: 2, flagged: 1, notReviewed: 0, withheld: 1 });
  assert.deepEqual(shown.withheld, [{ kind: 'note', index: 1 }, { kind: 'synthesis', index: 1 }]);
  assert.deepEqual([shown.entries.notes, shown.entries.synthesis, shown.view.notes.map(note => note.title)], [['2026-01-02-reference-finding'], null, ['Reference finding']]);
});

test('withheld after two rounds prints the second candidate\'s unselected entries, then the first candidate\'s flagged ones with what became of each', async t => {
  const fx = await reordered(t);
  await step(fx);
  const before = snapshot(fx.vault);
  const { text } = withheldText(fx.runKey, { flag: fx.vault, isTTY: true });
  assert.deepEqual(snapshot(fx.vault), before);
  assert.deepEqual(text.split('\n').filter(line => /^(== |first round)/.test(line)), [
    '== note 1: flagged ==', '== synthesis 1: supported, held back for what it names ==',
    'first round: the entries its review flagged, and what became of each', '== question 1: flagged, dropped ==', '== note 2: flagged, replaced by note 1 ==']);
  const [published, earlier] = text.split('first round: ');
  assert.match(published, /^24 \| The page adds a detail for one case[^\n]*\n {3}> finding: exceeds-evidence, reason count\n {3}> note: zqsecondnote/m);
  assert.match(earlier, /^24 \| The page adds a detail\\\.[^\n]*\n {3}> finding: exceeds-evidence, reason wider-scope\n {3}> note: zqprivatenote/m);
  assert.ok(!published.includes(NOTE_MARK) && !earlier.includes(SECOND_MARK));
});

test('withheld of a run whose round was abandoned prints the first candidate\'s entries and no second section', async t => {
  const fx = await second(t);
  await recover(fx);
  const { text } = withheldText(fx.runKey, { flag: fx.vault, isTTY: true });
  assert.deepEqual(text.split('\n').filter(line => /^(== |first round|unpublished)/.test(line)), ['== note 2: flagged ==', '== synthesis 1: supported, held back for what it names ==']);
});

test('neither reviewer\'s note is in a step answer, a report or a recovery\'s output after two rounds', async t => {
  const fx = await twice(t, flagAll);
  assert.ok(saved(fx, 'verdict.json').result.findings[0].note === NOTE_MARK && saved(fx, 'verdict-2.json').result.findings[0].note === SECOND_MARK);
  const said = [await report(fx)];
  await stopAt(fx, 'after-record');
  said.push(await report(fx));
  // The child runs on the real clock: a record that exists is finished after the expiry.
  const child = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'research', 'recover', fx.runKey, '--vault', fx.vault],
    { encoding: 'utf8', timeout: 120_000, env: testEnv() });
  assert.deepEqual([JSON.parse(child.stdout).outcome, JSON.parse(child.stdout).rounds], ['notes', 2]);
  const answer = await step(fx);
  assert.deepEqual([answer.review.findings, 'earlier' in answer], [[], false]);
  const shown = await report(fx);
  assert.equal(shown.earlier.length, 1);
  said.push(child.stdout, child.stderr, answer, shown);
  assert.doesNotMatch(JSON.stringify(said), /zqprivatenote|zqsecondnote/);
});

test('a version-4 run with no round due records round 1, and a record without a round is still read as complete', async t => {
  const fx = await decide(await candidate(t), () => {});
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'answered', 1, 'none']);
  roundOne(fx);
  const { round, ...older } = saved(fx, 'publication.json');
  assert.equal(round, 1);
  writeFileSync(file(fx, 'publication.json'), JSON.stringify(older));
  const shown = await report(fx);
  assert.deepEqual([...outcomeOf(shown), 'earlier' in shown], ['complete', 'answered', 1, 'none', false]);
});

// Spec 60, build step 1: a version-5 run.
test('on a version-5 run the second reviewer can support a synthesis that names a kept note, which has no second decision', async t => {
  const fx = await prepared(await decide(await candidate(t, { version: 5 }), result => {
    flagNote(result);
    result.decisions.find(row => row.kind === 'synthesis').decision = 'flagged';
    result.findings.push({ kind: 'synthesis', index: 1, line: 1, code: 'exceeds-evidence', reason: 'wider-scope' });
  }));
  await readWhole(fx, SECOND_DECISIONS);
  const result = secondVerdict(fx);
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  assert.deepEqual(saved(fx, 'verdict-2.json').result, result);
});

// Spec 60, build steps 2 and 3: a synthesis published in part. Its draft names both notes and the question, and has a
// block of each kind; the one claim of the page was cut, so its quotation has a claim above it.
const DISPUTED = 'A disputed paragraph';
const PLAIN = { p: 'The findings answer the question', refs: [] };
const REMOVED = '\n## Removed by review\n\n';
const inPart = (change = {}) => ({ ...proposal(), claims: [{ n: 0, verdict: 'cut', claim: 'A narrower claim', reason: 'says-more' }], synthesis: { ...proposal().synthesis,
  answer: [PLAIN, { p: DISPUTED, refs: ['c0'] }, { list: [{ p: 'One item', refs: [] }, { p: 'Another item', refs: [] }, { p: 'A third item', refs: [] }] }],
  evidence: [{ quote: 'c0' }, { quote: 'a0' }], recommendation: [{ p: 'A closing paragraph', refs: [] }], ...change } });
const draftOf = fx => textIn(fx, 'candidate-1.json', SYNTHESIS);
// Decides the synthesis `supported-except` with one finding on each line that starts with one of `starts`.
const except = (fx, result, starts, fields = {}) => {
  result.decisions.find(row => row.kind === 'synthesis').decision = 'supported-except';
  const lines = draftOf(fx).split('\n');
  for (const start of starts) {
    const at = lines.findIndex(line => line.startsWith(start));
    assert.notEqual(at, -1, start);
    result.findings.push({ kind: 'synthesis', index: 1, line: at + 1, code: 'exceeds-evidence', reason: 'wider-scope', ...fields });
  }
};
async function disputedInPart(t, starts, { synthesis, also = () => {}, ...options } = {}) {
  const fx = await candidate(t, { version: 5, proposals: [inPart(synthesis)], ...options });
  return decide(fx, result => { except(fx, result, starts); also(result, fx); });
}
// The same run once too little of its time is left for a correction round, so that the first selection is published.
async function reviewedInPart(t, starts, change) {
  const fx = await disputedInPart(t, starts, change);
  fx.options.now = minutesIn(241);
  return fx;
}
// The draft without `text`, which stands in it once, and with the section at its end.
const without = (fx, text, section) => {
  const parts = draftOf(fx).split(text);
  assert.equal(parts.length, 2);
  return parts.join('') + REMOVED + section;
};
const ONE = '- Disputed statements taken out: 1 (wider-scope)\n';

test('a synthesis published in part is the draft without the disputed paragraph, every other byte as it was, and with the section that says so', async t => {
  const fx = await reviewedInPart(t, [DISPUTED]);
  await step(fx);
  assert.equal(bytesOf(fx, SYNTHESIS), without(fx, `${DISPUTED} (sources: ${FIRST})\n\n`, ONE));
});

test('a finding on one item of a list takes that item out and no other', async t => {
  const fx = await reviewedInPart(t, ['- Another item']);
  await step(fx);
  assert.equal(bytesOf(fx, SYNTHESIS), without(fx, '- Another item\n', ONE));
});

test('a finding on a line of a quotation\'s fenced text takes out its claim, its fence and its source line together', async t => {
  const fx = await reviewedInPart(t, [QUOTE]);
  await step(fx);
  assert.equal(bytesOf(fx, SYNTHESIS), without(fx, `A narrower claim\n\n\`\`\`text\n${QUOTE}\n\`\`\`\nSource: ${FIRST}\n\n`, ONE));
});

test('findings in one group are one statement, and each reason is named once in alphabetical order', async t => {
  const fx = await reviewedInPart(t, [], { also: (result, run) => {
    except(run, result, [DISPUTED, '- One item'], { group: 1 });
    except(run, result, ['- A third item'], { reason: 'count' });
  } });
  await step(fx);
  assert.ok(bytesOf(fx, SYNTHESIS).endsWith(REMOVED + '- Disputed statements taken out: 2 (count, wider-scope)\n'));
  assert.deepEqual((await report(fx)).removed, { statements: 2, entries: 0 });
});

// A synthesis that cannot be published in part: no file and no ledger row of it, and the run's other entries are written.
async function withheldWhole(fx) {
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, answer.removed], ['complete', 'notes', undefined]);
  assert.deepEqual(answer.decisions, { supported: 3, flagged: 0, notReviewed: 0, withheld: 1, supportedExcept: 1 });
  assert.deepEqual([entryFiles(fx), ledger(fx)], [[KEPT, CORRECTED, QUESTION].sort(), []]);
  assert.deepEqual((await report(fx)).withheld, [{ kind: 'synthesis', index: 1 }]);
}

test('findings on every block of the answer withhold the synthesis, and the supported notes are written', async t => {
  await withheldWhole(await reviewedInPart(t, ['The findings answer', DISPUTED, '- One item', '- Another item', '- A third item']));
});

test('a synthesis that names no note is withheld when its only block with a reference is taken out, and the other entries are written', async t => {
  await withheldWhole(await reviewedInPart(t, [DISPUTED], { synthesis: { notes: [], evidence: [] } }));
});

const flaggedNote = { also: result => flagNote(result) };
test('a synthesis decided supported-except with no finding is published without the flagged note it names, and the report is not degraded', async t => {
  const fx = await reviewedInPart(t, [], flaggedNote);
  await step(fx);
  const [note, flagged] = [KEPT, CORRECTED].map(path => path.slice('notes/'.length, -'.md'.length));
  const text = bytesOf(fx, SYNTHESIS);
  assert.doesNotMatch(text, new RegExp(flagged));
  assert.ok(text.includes(`\ncontributing_ids: [${note}, 2026-01-02-open-issue, ${FIRST}]\n`), text);
  assert.ok(text.endsWith(`\n## Entries of this run\n\n- ${note}\n- 2026-01-02-open-issue\n${REMOVED}- Entries of this run left out: 1\n`), text);
  const shown = await report(fx);
  assert.deepEqual([shown.outcome, shown.degraded, shown.removed], ['answered-in-part', undefined, { statements: 0, entries: 1 }]);
  assert.deepEqual(shown.decisions, { supported: 2, flagged: 1, notReviewed: 0, withheld: 0, supportedExcept: 1 });
  assert.deepEqual(shown.withheld, [{ kind: 'note', index: 2 }, { kind: 'synthesis', index: 1, part: true }]);
});

test('the list of entries is not rendered when no entry is left in it', async t => {
  const fx = await reviewedInPart(t, [], { ...flaggedNote, synthesis: { notes: [1], questions: [] } });
  await step(fx);
  assert.ok(bytesOf(fx, SYNTHESIS).endsWith(`A closing paragraph\n${REMOVED}- Entries of this run left out: 1\n`));
});

test('a synthesis published in part has the tags of the sources it still cites, by the names the vault gives them', async t => {
  const config = { taxonomy_extensions: { topic_aliases: { tls: 'transport-security' } } };
  const cited = await reviewedInPart(t, [DISPUTED], { config });
  await step(cited);
  assert.match(bytesOf(cited, SYNTHESIS), /\ndomain: \[security\]\n[\s\S]*\ntopics: \[http, transport-security\]\n/);
  const uncited = await reviewedInPart(t, [DISPUTED], { config, synthesis: { evidence: [] } });
  assert.match(draftOf(uncited), /\ntopics: \[http, transport-security\]\n/);
  await step(uncited);
  assert.match(bytesOf(uncited, SYNTHESIS), /\ndomain: \[\]\n[\s\S]*\ntopics: \[\]\n/);
});

test('a synthesis published in part gets no ledger row, and the report says answered-in-part with the counts and the text as written', async t => {
  const fx = await reviewedInPart(t, [DISPUTED]);
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, answer.degraded], ['complete', 'answered-in-part', undefined]);
  assert.deepEqual(ledger(fx), []);
  const shown = await report(fx);
  assert.deepEqual([shown.outcome, shown.removed], ['answered-in-part', { statements: 1, entries: 0 }]);
  assert.deepEqual(shown.decisions, { supported: 3, flagged: 0, notReviewed: 0, withheld: 0, supportedExcept: 1 });
  assert.deepEqual(shown.withheld, [{ kind: 'synthesis', index: 1, part: true }]);
  assert.deepEqual(shown.findings.map(finding => [finding.kind, finding.written]), [['synthesis', false]]);
  assert.equal(shown.view.synthesis.text, bytesOf(fx, SYNTHESIS).split('---\n').slice(2).join('---\n'));
});

test('the counts of what was removed stay in the report when the synthesis is deleted afterwards', async t => {
  const fx = await reviewedInPart(t, [DISPUTED]);
  await step(fx);
  rmSync(join(fx.vault, SYNTHESIS));
  const shown = await report(fx);
  assert.deepEqual([shown.outcome, shown.removed], ['notes', { statements: 1, entries: 0 }]);
});

test('recovery finishes a run stopped after its synthesis was written in part and before the result, and makes no ledger row', async t => {
  const fx = await reviewedInPart(t, [DISPUTED]);
  await stopAt(fx, 'after-capture');
  assert.equal(has(fx, 'publication-result.json'), false);
  const written = bytesOf(fx, SYNTHESIS);
  const answer = await recover(fx);
  assert.deepEqual([answer.publication, answer.outcome], [{ status: 'complete' }, 'answered-in-part']);
  assert.deepEqual([bytesOf(fx, SYNTHESIS), ledger(fx)], [written, []]);
});

for (const [what, path, text] of [
  ['another file at a note\'s destination', KEPT, () => 'Another file.\n'],
  ['the reviewed draft at the synthesis\'s destination', SYNTHESIS, draftOf],
]) {
  test(`recovery of a synthesis in part answers destination-changed for ${what}, and writes nothing`, async t => {
    const fx = await reviewedInPart(t, [DISPUTED]);
    await stopAt(fx, 'after-record');
    mkdirSync(join(fx.vault, path, '..'), { recursive: true });
    writeFileSync(join(fx.vault, path), text(fx));
    const answer = await recover(fx);
    assert.deepEqual([answer.publication, answer.outcome], [{ status: 'needs-repair', code: 'destination-changed' }, undefined]);
    assert.equal(bytesOf(fx, path), text(fx));
    assert.deepEqual([entryFiles(fx), ledger(fx)], [[path], []]);
  });
}

test('a version-4 run with supported notes and a flagged synthesis has its round due, and without one publishes the notes alone', async t => {
  const fx = await decide(await candidate(t), result => {
    result.decisions.find(row => row.kind === 'synthesis').decision = 'flagged';
    result.findings.push({ kind: 'synthesis', index: 1, line: 1, code: 'other', reason: 'other' });
  });
  assert.equal((await step(fx)).correction, 'due');
  assert.deepEqual(entryFiles(fx), []);
  const answer = await step(fx, { now: minutesIn(241) });
  assert.deepEqual([answer.publication.status, answer.outcome, answer.correction], ['complete', 'notes', 'skipped-late']);
  assert.deepEqual(answer.decisions, { supported: 3, flagged: 1, notReviewed: 0, withheld: 0 });
  assert.deepEqual([entryFiles(fx), ledger(fx)], [[KEPT, CORRECTED, QUESTION].sort(), []]);
});

test('a second round\'s synthesis is published in part from the second candidate, and still names the kept note', async t => {
  const fx = await prepared(await decide(await candidate(t, { version: 5 }), result => {
    flagNote(result);
    result.decisions.find(row => row.kind === 'synthesis').decision = 'flagged';
    result.findings.push({ kind: 'synthesis', index: 1, line: 1, code: 'other', reason: 'other' });
  }));
  await decideAgain(fx, result => {
    flagNote(result);
    result.decisions[1].decision = 'supported-except';
  });
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'answered-in-part', 2, 'decided']);
  assert.deepEqual([entryFiles(fx), ledger(fx)], [[KEPT, SYNTHESIS], []]);
  assert.ok(bytesOf(fx, SYNTHESIS).endsWith(`\n## Entries of this run\n\n- 2026-01-02-reference-finding\n${REMOVED}- Entries of this run left out: 1\n`));
});

// Spec 60, build step 4: the correction round of a version-5 run.
test('on a version-5 run a synthesis decided supported-except leaves the round due though every other entry is supported, and the step writes nothing', async t => {
  const fx = await disputedInPart(t, [DISPUTED]);
  assert.deepEqual(outcomeOf(await step(fx)), ['unselected', undefined, undefined, 'due']);
  assert.deepEqual([entryFiles(fx), has(fx, 'publication.json')], [[], false]);
});

test('on a version-5 run an entry that was not reviewed leaves the round due', async t => {
  const fx = await decide(await candidate(t, { version: 5 }), result => { result.decisions.find(row => row.kind === 'synthesis').decision = 'not-reviewed'; });
  assert.deepEqual(outcomeOf(await step(fx)), ['unselected', undefined, undefined, 'due']);
});

// A correction that keeps every note and question and gives the synthesis `answer`, or without it the blocks it had.
const rewritten = answer => ({ added: [], questions: [{ keep: { kind: 'question', index: 1 } }], notes: [1, 2].map(index => ({ keep: { kind: 'note', index } })),
  synthesis: { ...inPart().synthesis, ...(answer ? { answer } : {}) } });
// The round after a disputed paragraph, with its second verdict stored: the synthesis is supported, unless changed.
async function correctedInPart(t, change = () => {}) {
  const fx = await disputedInPart(t, [DISPUTED]);
  assert.deepEqual(await correct(fx, rewritten([{ p: 'A corrected paragraph', refs: ['c0'] }, PLAIN])), ACCEPTED);
  assert.equal((await step(fx)).correction, 'candidate');
  const decisions = [{ kind: 'synthesis', index: 1, decision: 'supported' }];
  await readWhole(fx, decisions);
  const result = { ...secondVerdict(fx), decisions };
  change(result);
  assert.deepEqual(await reviewAgain(fx, result), ACCEPTED);
  return fx;
}

test('a corrected synthesis with the bytes of one decided supported-except with a finding is refused with unchanged', async t => {
  await refusedPlan(await disputedInPart(t, [DISPUTED]), rewritten(), [{ kind: 'synthesis', index: 0, code: 'unchanged' }]);
});

test('a synthesis decided supported-except with no finding is taken again with its first bytes once the flagged note it names is corrected under its title, and is published whole', async t => {
  const fx = await decide(await candidate(t, { version: 5 }), result => {
    flagNote(result);
    result.decisions.find(row => row.kind === 'synthesis').decision = 'supported-except';
  });
  assert.deepEqual(await correct(fx, { ...correction(), questions: [{ keep: { kind: 'question', index: 1 } }], synthesis: proposal().synthesis }), ACCEPTED);
  const { correction: state, plan } = await step(fx);
  assert.deepEqual([state, plan.status, plan.items], ['candidate', 'complete', []]);
  await decideAgain(fx);
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'answered', 2, 'decided']);
  assert.equal(bytesOf(fx, SYNTHESIS), draftOf(fx));
  assert.deepEqual(ledger(fx).map(row => row.verdict), ['PASS']);
});

test('a corrected synthesis that the second reviewer supports whole gives answered and one PASS row', async t => {
  const fx = await correctedInPart(t);
  assert.deepEqual(outcomeOf(await step(fx)), ['complete', 'answered', 2, 'decided']);
  assert.equal(bytesOf(fx, SYNTHESIS), textIn(fx, 'candidate-4.json', SYNTHESIS));
  assert.deepEqual(ledger(fx).map(row => row.verdict), ['PASS']);
});

test('a decided second round is published though its synthesis is withheld and the first could be published in part', async t => {
  const fx = await correctedInPart(t, result => {
    result.decisions[0].decision = 'flagged';
    result.findings.push({ kind: 'synthesis', index: 1, line: 1, code: 'other', reason: 'other' });
  });
  const answer = await step(fx);
  assert.deepEqual([...outcomeOf(answer), answer.removed], ['complete', 'notes', 2, 'decided', undefined]);
  assert.deepEqual([entryFiles(fx), ledger(fx)], [[KEPT, CORRECTED, QUESTION].sort(), []]);
});

test('recovery of a round abandoned with a correction handed in publishes the first synthesis in part', async t => {
  const fx = await disputedInPart(t, [DISPUTED]);
  assert.deepEqual(await correct(fx, rewritten([PLAIN])), ACCEPTED);
  const answer = await recover(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, answer.rounds], ['complete', 'answered-in-part', 1]);
  assert.equal(bytesOf(fx, SYNTHESIS), without(fx, `${DISPUTED} (sources: ${FIRST})\n\n`, ONE));
  roundOne(fx);
});

// Spec 60, build step 5: what a person and the record are told of it.
test('withheld after two rounds lists a first synthesis decided supported-except with its findings and what became of it', async t => {
  const fx = await correctedInPart(t);
  await step(fx);
  const { text } = withheldText(fx.runKey, { flag: fx.vault, isTTY: true });
  assert.deepEqual(text.split('\n').filter(line => /^(== |first round|nothing)/.test(line)), ['nothing withheld',
    'first round: the entries its review flagged, and what became of each', '== synthesis 1: supported-except, replaced by synthesis 1 ==']);
  assert.match(text, /\| A disputed paragraph[^\n]*\n +> finding: exceeds-evidence, reason wider-scope\n/);
});

test('the verdicts of a version-5 run are stored with the numbers of its two reviewers\' instructions', async t => {
  const fx = await correctedInPart(t);
  assert.deepEqual(['verdict.json', 'verdict-2.json'].map(name => saved(fx, name).instructions), [5, 6]);
});

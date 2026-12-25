// Spec 58 part one, plan step 7: after the verdict. The selection, the publication record, the run's review and
// publication state in the step's answer and the report, an empty selection, and the conditional cancel.
// The fixture is the one of test/research-candidate.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { put, tmpVault } from './helpers.mjs';

const publication = () => import('../bin/lib/research-publication.ts');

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


// Every read goes through Desk, as a reviewer's does.
const view = async (fx, args, ticket = fx.tickets.reviewer) => {
  const { result } = await deskCall(fx, 'read_evidence', { ticket, ...args });
  const [{ text }] = result.content;
  return result.isError ? { refusal: text.replace(/^refused: /, '') } : JSON.parse(text);
};
const coverage = fx => names(fx).filter(name => name.startsWith('coverage-')).map(name => saved(fx, name));
const candidateHash = fx => sha256(readFileSync(file(fx, 'candidate-1.json')));


const KINDS = [['question', 1], ['note', 1], ['note', 2], ['synthesis', 1]];
const refusal = reason => ({ content: [{ type: 'text', text: 'refused: ' + reason }], isError: true });
const readWhole = (fx, kind, index) => view(fx, { view: 'draft', kind, index, lines: 200 });
// A verdict built only from what Desk returned: the candidate's hash from the draft listing, every entry read whole.
async function reviewed(fx, change = () => {}) {
  const { candidate, entries } = await view(fx, { view: 'draft' });
  for (const { kind, index } of entries) await readWhole(fx, kind, index);
  const result = { candidate, decisions: entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' })), findings: [] };
  change(result);
  return result;
}
const handInVerdict = (fx, result, options) => handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'hand_in', arguments: { ticket: fx.tickets.reviewer, result } } }, { ...fx.options, ...options }).then(answer => answer.result);
const flag = (result, at, line = 1) => { result.decisions[at].decision = 'flagged'; result.findings.push({ ...KINDS_AT(at), line, code: 'unsupported' }); };
const KINDS_AT = at => ({ kind: KINDS[at][0], index: KINDS[at][1] });


// A run with its verdict stored: every entry read whole, then decided as `decide` says (supported unless changed).
async function decided(t, change) {
  const fx = await complete(t);
  assert.deepEqual(await handInVerdict(fx, await reviewed(fx, change)), ACCEPTED);
  return fx;
}
const after = answer => ({ review: answer.review, publication: answer.publication, outcome: answer.outcome, decisions: answer.decisions });
const DECIDED = { status: 'decided', findings: [] };

// A candidate as the selection reads it: three notes, a question and a synthesis that names two of the notes, the
// question and a source.
const entry = (kind, index, id) => ({ kind, index, id, path: `${kind}s/${id}.md`, text: '', sha256: id.padEnd(64, '0'), exists: false });
const CANDIDATE = { entries: [entry('question', 1, 'q1'), entry('note', 1, 'n1'), entry('note', 2, 'n2'), entry('note', 3, 'n3'), entry('synthesis', 1, 's1')],
  contributing: ['n1', 'n2', 'q1', '2025-12-01-first-source'] };
const decide = (...decisions) => CANDIDATE.entries.map(({ kind, index }, at) => ({ kind, index, decision: decisions[at] }));
const selected = async decisions => (await publication()).selection(CANDIDATE, decisions);

test('selection: every supported entry is selected, a source in the contributing list needs no decision, and the rows keep three coordinates', async () => {
  const { rows, counts } = await selected(decide('supported', 'supported', 'supported', 'supported', 'supported'));
  assert.deepEqual(rows.map(row => [row.id, row.position, row.captureIndex]), [['q1', 0, 0], ['n1', 1, 1], ['n2', 2, 2], ['n3', 3, 3], ['s1', 4, 4]]);
  assert.deepEqual(rows[4], { position: 4, kind: 'synthesis', index: 1, captureIndex: 4, id: 's1', path: 'synthesiss/s1.md', sha256: 's1'.padEnd(64, '0') });
  assert.deepEqual(counts, { supported: 5, flagged: 0, notReviewed: 0, withheld: 0 });
});

test('selection: a supported synthesis is withheld when a note it names is flagged, and a finding on a note it does not name withholds only that note', async () => {
  const named = await selected(decide('supported', 'flagged', 'supported', 'supported', 'supported'));
  assert.deepEqual(named.rows.map(row => row.id), ['q1', 'n2', 'n3']);
  assert.deepEqual(named.counts, { supported: 4, flagged: 1, notReviewed: 0, withheld: 1 });
  const unrelated = await selected(decide('supported', 'supported', 'supported', 'flagged', 'supported'));
  assert.deepEqual(unrelated.rows.map(row => row.id), ['q1', 'n1', 'n2', 's1']);
  assert.deepEqual(unrelated.counts, { supported: 4, flagged: 1, notReviewed: 0, withheld: 0 });
});

test('selection: with the first question and the first note left out, the first selected row has capture index 0 and keeps its position and index', async () => {
  const { rows } = await selected(decide('not-reviewed', 'flagged', 'supported', 'supported', 'supported'));
  assert.deepEqual(rows.map(({ id, position, index, captureIndex }) => ({ id, position, index, captureIndex })),
    [{ id: 'n2', position: 2, index: 2, captureIndex: 0 }, { id: 'n3', position: 3, index: 3, captureIndex: 1 }]);
});

test('a version-2 run answers its review and publication state from the start, before any proposal', async t => {
  const fx = await withSources(t);
  const none = { review: { status: 'none', findings: [] }, publication: { status: 'none' }, outcome: undefined, decisions: undefined };
  assert.deepEqual(after(await step(fx)), none);
  assert.deepEqual(after(await researchReport(fx.runKey, fx.options)), none);
});

test('waiting for the reviewer costs nothing: three steps on a candidate with no verdict give one answer and leave the run folder\'s names as they were', async t => {
  const fx = await complete(t);
  const before = names(fx);
  const answers = [await step(fx), await step(fx), await step(fx)];
  assert.deepEqual(answers.map(answer => [answer.status, after(answer)]),
    Array.from({ length: 3 }, () => ['complete', { review: { status: 'pending', findings: [] }, publication: { status: 'none' }, outcome: undefined, decisions: undefined }]));
  assert.deepEqual(names(fx), before);
});

test('a stored verdict shows as unselected in the report, and the next step makes the publication record from the candidate and the verdict', async t => {
  const fx = await decided(t, verdict => flag(verdict, 2, 22));
  const counts = { supported: 3, flagged: 1, notReviewed: 0, withheld: 1 };
  const report = await researchReport(fx.runKey, fx.options);
  assert.deepEqual([report.status, after(report)], ['unfinished', { review: DECIDED, publication: { status: 'unselected' }, outcome: undefined, decisions: counts }]);
  const answer = await step(fx);
  assert.deepEqual(after(answer), { review: DECIDED, publication: { status: 'pending' }, outcome: undefined, decisions: counts });
  const { entries } = saved(fx, 'candidate-1.json');
  // The flagged second note withholds the synthesis that names it.
  assert.deepEqual(saved(fx, 'publication.json'), { operationId: `${fx.runKey}-publication`, candidate: candidateHash(fx),
    verdict: sha256(readFileSync(file(fx, 'verdict.json'))), rows: [
      { position: 0, kind: 'question', index: 1, captureIndex: 0, id: QUESTION, path: `questions/${QUESTION}.md`, sha256: entries[0].sha256 },
      { position: 1, kind: 'note', index: 1, captureIndex: 1, id: NOTE, path: `notes/${NOTE}.md`, sha256: entries[1].sha256 },
    ] });
  assert.deepEqual(readdirSync(fx.vault).filter(name => ['questions', 'notes', 'synthesis'].includes(name)), [], 'no entry is written yet');
  const folder = snapshot(fx.folder);
  await step(fx);
  assert.deepEqual(snapshot(fx.folder), folder, 'a record with rows is no work for the step yet: no lease, no write');
});

const nothingSupported = verdict => { for (const row of verdict.decisions) row.decision = 'not-reviewed'; };
test('an empty selection writes the record and the result nothing-selected, writes no entry, and a further step changes nothing', async t => {
  // A supported synthesis whose notes were not reviewed is withheld for what it names.
  const fx = await decided(t, verdict => { nothingSupported(verdict); verdict.decisions[3].decision = 'supported'; });
  const answer = await step(fx);
  assert.deepEqual([answer.status, after(answer)], ['complete', { review: DECIDED, publication: { status: 'nothing-selected' },
    outcome: 'nothing-selected', decisions: { supported: 1, flagged: 0, notReviewed: 3, withheld: 1 } }]);
  assert.deepEqual(saved(fx, 'publication.json').rows, []);
  assert.deepEqual(saved(fx, 'publication-result.json'), { publication: 'nothing-selected', lint: [] });
  assert.deepEqual(readdirSync(fx.vault).filter(name => ['questions', 'notes', 'synthesis'].includes(name)), []);
  assert.deepEqual(readdirSync(join(fx.vault, '.capture-operations')).filter(name => name.includes('publication')), [], 'the capture is not called');
  const whole = snapshot(fx.vault);
  assert.deepEqual(after(await step(fx)), after(answer));
  assert.deepEqual(snapshot(fx.vault), whole);
});

test('an empty selection stopped after its record gets its result from the next step', async t => {
  const fx = await decided(t, nothingSupported);
  await stopAt(fx, 'after-record');
  assert.deepEqual(saved(fx, 'publication.json').rows, []);
  const record = readFileSync(file(fx, 'publication.json'));
  assert.equal(existsSync(file(fx, 'publication-result.json')), false);
  assert.equal((await step(fx)).publication.status, 'nothing-selected');
  assert.deepEqual(readFileSync(file(fx, 'publication.json')), record);
});

test('an empty selection still checks: a source edited after the verdict gives input-changed, another entry at a withheld id gives destination-changed, and neither is a terminal result', async t => {
  for (const [change, code] of [
    [fx => editSource(fx, SECOND, '# Second source', '# Second source\n\nA later line.'), 'input-changed'],
    [fx => put(fx.vault, 'note', NOTE), 'destination-changed'],
  ]) {
    const fx = await decided(t, nothingSupported);
    change(fx);
    const answer = await step(fx);
    assert.deepEqual([answer.publication, answer.outcome], [{ status: 'needs-repair', code }, undefined]);
    assert.deepEqual(saved(fx, 'publication-result.json'), { publication: 'needs-repair', code, lint: [] });
  }
});

test('a cancel that is made before the step reaches the lock wins: no record is made', async t => {
  const fx = await decided(t);
  let marked = false;
  // The step's ticket check has passed when it is about to take the lock for the record; the marker is made then.
  const answer = await step(fx, { event: point => { if (point === 'before-write-lock' && !marked) { marked = true; writeFileSync(file(fx, 'cancelled'), ''); } } });
  assert.equal(marked, true);
  assert.equal(existsSync(file(fx, 'publication.json')), false);
  assert.equal(answer.publication.status, 'unselected');
});

test('the conditional cancel makes no marker when a verdict is stored and says so, and makes the marker when none is', async t => {
  const waiting = await complete(t);
  assert.equal(await cancelRun(waiting.vault, waiting.runKey, {}, { unlessVerdict: true }), undefined);
  assert.equal(existsSync(file(waiting, 'cancelled')), true);
  const fx = await decided(t);
  assert.equal(await cancelRun(fx.vault, fx.runKey, {}, { unlessVerdict: true }), 'verdict-stored');
  assert.equal(existsSync(file(fx, 'cancelled')), false);
  assert.equal(await cancelRun(fx.vault, fx.runKey), undefined);
  assert.equal(existsSync(file(fx, 'cancelled')), true, 'a plain cancel stays unconditional');
});

test('a record edited to name a withheld entry is state-io, and so is one with another operation id', async t => {
  for (const change of [
    (record, entries) => record.rows.push({ position: 2, kind: 'note', index: 2, captureIndex: 2, id: OTHER_NOTE, path: `notes/${OTHER_NOTE}.md`, sha256: entries[2].sha256 }),
    record => { record.operationId = 'run-000000000000-publication'; },
  ]) {
    const fx = await decided(t, verdict => flag(verdict, 2, 22));
    await step(fx);
    rewrite(fx, 'publication.json', record => { change(record, saved(fx, 'candidate-1.json').entries); });
    assert.deepEqual((await step(fx)).publication, { status: 'needs-repair', code: 'state-io' });
  }
});

test('a stored repair with no record is not retried by the step: two steps make no record and take no lease', async t => {
  const fx = await decided(t);
  store(fx, 'publication-result.json', { publication: 'needs-repair', code: 'destination-changed', lint: [] });
  const before = snapshot(fx.folder);
  const answers = [await step(fx), await step(fx)];
  assert.deepEqual(answers.map(answer => [answer.status, answer.publication]), Array.from({ length: 2 }, () => ['complete', { status: 'needs-repair', code: 'destination-changed' }]));
  assert.deepEqual(snapshot(fx.folder), before);
});

test('a verdict file that names another candidate shows as review needs-repair, and no record is made from it', async t => {
  const fx = await decided(t);
  rewrite(fx, 'verdict.json', verdict => { verdict.candidate = 'a'.repeat(64); });
  const before = snapshot(fx.folder);
  const answer = await step(fx);
  assert.deepEqual(after(answer), { review: { status: 'needs-repair', findings: [] }, publication: { status: 'none' }, outcome: undefined, decisions: undefined });
  assert.deepEqual(snapshot(fx.folder), before);
});

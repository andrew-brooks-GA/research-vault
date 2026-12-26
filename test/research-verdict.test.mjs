// Spec 58 part one, plan step 6: the verdict a reviewer hands in on a version-2 run, through Desk. It decides each
// entry of the candidate and is stored once, as verdict.json. "The run folder is unchanged" means names and bytes.
// The fixture is the one of test/research-candidate.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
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
async function fixture(t, { recorded = true, firstBody = FIRST_BODY, pages, extra, version = 2 } = {}) {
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
    Buffer.from('abcdef012345', 'hex'), { version });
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
  await handIn(fx, options?.judged);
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

test('a verdict built only from what Desk returned is accepted and stored once, with the candidate, the reviewer and the instruction number', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx, verdict => flag(verdict, 2, 22));
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  const stored = saved(fx, 'verdict.json');
  // The installed reviewer is the plugin's agents/run-reviewer.md; its hash is computed here from the file's bytes.
  const reviewer = sha256(readFileSync(new URL('../agents/run-reviewer.md', import.meta.url)));
  assert.deepEqual(stored, { candidate: candidateHash(fx), reviewer, instructions: 1,
    resultSha256: sha256(JSON.stringify(stored.result)), result });
});

// Spec 59 stage 3, step 1: each hand-in is one that the first judge's or the first reviewer's ticket would have stored.
test('a judge2 ticket hands in a proposal on a version-4 run that awaits one: not-ready, and no proposal is stored', async t => {
  const fx = await withSources(t, { version: 4 });
  const before = snapshot(fx.vault);
  assert.deepEqual((await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge2, result: proposal() })).result, refusal('not-ready'));
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a reviewer2 ticket hands in a verdict on a version-4 run that awaits one: not-ready, and no verdict is stored', async t => {
  const fx = await complete(t, { version: 4 });
  const result = await reviewed(fx);
  const before = snapshot(fx.vault);
  assert.deepEqual((await deskCall(fx, 'hand_in', { ticket: fx.tickets.reviewer2, result })).result, refusal('not-ready'));
  assert.deepEqual(snapshot(fx.vault), before);
});

test('an identical replay is accepted, also with its fields and decisions in another order, and a different verdict is already-used', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx);
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  const before = snapshot(fx.folder);
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  const reordered = { findings: [], decisions: result.decisions.map(({ kind, index, decision }) => ({ decision, index, kind })).reverse(), candidate: result.candidate };
  assert.deepEqual(await handInVerdict(fx, reordered), ACCEPTED);
  const other = structuredClone(result);
  flag(other, 1);
  assert.deepEqual(await handInVerdict(fx, other), refusal('already-used'));
  assert.deepEqual(snapshot(fx.folder), before);
});

for (const [what, change, reason] of [
  ['a missing decision', result => { result.decisions.pop(); }, 'bad-verdict bad-decision'],
  ['a repeated decision', result => { result.decisions[3] = { ...result.decisions[2] }; }, 'bad-verdict bad-decision'],
  ['a decision given twice beside a complete list', result => { result.decisions.push({ ...result.decisions[0] }); }, 'bad-verdict bad-decision'],
  ['a decision for an entry the candidate does not have', result => { result.decisions[2].index = 9; }, 'bad-verdict bad-entry'],
  ['a decision that is not one of the three', result => { result.decisions[0].decision = 'pass'; }, 'bad-verdict invalid-value'],
  ['a finding on a supported entry', result => { result.findings.push({ kind: 'note', index: 1, line: 1, code: 'unsupported' }); }, 'bad-verdict bad-decision'],
  ['a flagged entry without a finding', result => { result.decisions[1].decision = 'flagged'; }, 'bad-verdict bad-decision'],
  ['a finding on a line past the entry\'s end', result => flag(result, 0, 22), 'bad-verdict bad-line'],
  ['51 findings', result => { result.decisions[1].decision = 'flagged'; for (let line = 1; line <= 51; line++) result.findings.push({ kind: 'note', index: 1, line: 1, code: 'other' }); }, 'bad-verdict finding-count'],
  ['a verdict for another candidate', result => { result.candidate = 'a'.repeat(64); }, 'bad-verdict other-candidate'],
  ['a field the hand-in does not have', result => { result.verdict = 'pass'; }, 'bad-verdict unknown-field'],
]) {
  test(`a hand-in with ${what} is refused, and the run folder is unchanged`, async t => {
    const fx = await complete(t);
    const result = await reviewed(fx, change);
    const before = snapshot(fx.folder);
    assert.deepEqual(await handInVerdict(fx, result), refusal(reason));
    assert.deepEqual(snapshot(fx.folder), before);
  });
}

test('supported is refused for an entry that was never read, and for one read with a line skipped; flagged or not-reviewed needs no reading', async t => {
  const fx = await complete(t);
  const { candidate, entries } = await view(fx, { view: 'draft' });
  const decisions = entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' }));
  // Three entries read whole; the second note not at all.
  for (const [kind, index] of [KINDS[0], KINDS[1], KINDS[3]]) await readWhole(fx, kind, index);
  assert.deepEqual(await handInVerdict(fx, { candidate, decisions, findings: [] }), refusal('bad-verdict not-covered'));
  // Its lines 1 to 10 and 12 to 24: line 11 is skipped.
  await view(fx, { view: 'draft', kind: 'note', index: 2, from: 1, lines: 10 });
  await view(fx, { view: 'draft', kind: 'note', index: 2, from: 12, lines: 20 });
  assert.deepEqual(await handInVerdict(fx, { candidate, decisions, findings: [] }), refusal('bad-verdict not-covered'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
  // The same entry flagged, with a finding on one of its lines, is accepted unread.
  const unread = structuredClone(decisions);
  unread[2].decision = 'flagged';
  assert.deepEqual(await handInVerdict(fx, { candidate, decisions: unread, findings: [{ kind: 'note', index: 2, line: 11, code: 'other' }] }), ACCEPTED);
});

test('an entry that was never read can be handed in as not-reviewed', async t => {
  const fx = await complete(t);
  const { candidate, entries } = await view(fx, { view: 'draft' });
  const decisions = entries.map(({ kind, index }) => ({ kind, index, decision: 'not-reviewed' }));
  assert.deepEqual(await handInVerdict(fx, { candidate, decisions, findings: [] }), ACCEPTED);
});

test('a coverage record that does not parse, or is for another candidate, covers nothing, and a valid one beside them still counts', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx);
  const question = names(fx).filter(name => name.startsWith('coverage-')).find(name => saved(fx, name).kind === 'question');
  const whole = saved(fx, question);
  writeFileSync(file(fx, question), '{"candidate":');
  store(fx, 'coverage-00000000-0000-4000-8000-000000000000.json', { ...whole, candidate: 'b'.repeat(64) });
  assert.deepEqual(await handInVerdict(fx, result), refusal('bad-verdict not-covered'));
  // The two bad records stay where they are; a third, valid one is added beside them.
  store(fx, 'coverage-11111111-1111-4111-8111-111111111111.json', whole);
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
});

test('a source edited after the candidate was made refuses the hand-in with changed, and so does another entry at a candidate id', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx);
  const source = readFileSync(sourcePath(fx, SECOND));
  editSource(fx, SECOND, '# Second source', '# Second source\n\nA later line.');
  assert.deepEqual(await handInVerdict(fx, result), refusal('changed'));
  writeFileSync(sourcePath(fx, SECOND), source);
  put(fx.vault, 'note', NOTE);
  assert.deepEqual(await handInVerdict(fx, result), refusal('changed'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
  rmSync(join(fx.vault, 'notes'), { recursive: true });
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
});

test('a candidate with no plan result yet answers the hand-in not-ready, and the next step makes it ready', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  const result = { candidate: candidateHash(fx), decisions: KINDS.map(([kind, index]) => ({ kind, index, decision: 'not-reviewed' })), findings: [] };
  assert.deepEqual(await handInVerdict(fx, result), refusal('not-ready'));
  await step(fx);
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
});

const lock = fx => join(fx.vault, '.capture-operations', 'writer.lock');
test('a hand-in behind a writer lock that stays held is refused with lock-busy and stores nothing, and is accepted after the lock is gone', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx);
  mkdirSync(lock(fx));
  assert.deepEqual(await handInVerdict(fx, result), refusal('lock-busy'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
  rmdirSync(lock(fx));
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
});

test('a cancel that arrives while the hand-in waits for the writer lock refuses it with cancelled, and nothing is stored', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx);
  mkdirSync(lock(fx));
  let waited = 0;
  // The hand-in has passed its first ticket check when it starts to wait. The marker is made then, and the lock let go.
  const answer = await handInVerdict(fx, result, { lockWaitMs: 5000, lockPollMs: 10, monotonicNow: undefined, event: point => {
    if (point !== 'waiting-for-writer-lock' || waited++) return;
    writeFileSync(file(fx, 'cancelled'), '');
    rmdirSync(lock(fx));
  } });
  assert.equal(waited > 0, true, 'the hand-in waited for the lock');
  assert.deepEqual(answer, refusal('cancelled'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
});

// A version-3 run (spec 59 stage 1). Its reader handed in three pages: the first with a claim whose quote is found and
// one whose quote is not, the second with no stored text, and the third at an address the step refuses.
const REASONED = { version: 3,
  pages: [page(FIRST_URL, 'First guide', [{ claim: 'The reference supports this example.', quote: QUOTE },
    { claim: 'The reference covers a second example.', quote: 'This whole sentence stands nowhere in the stored page.' }]),
  page(SECOND_URL, 'Another guide'), page('https://127.0.0.1/guide.html', 'A refused address')],
  judged: { ...proposal(), claims: [{ n: 0, verdict: 'verified' }, { n: 1, verdict: 'dropped', reason: 'not-found' }] } };
// Flags the second note with one finding: a version-3 finding with these fields in place of, or beside, the usual ones.
const because = (result, fields) => {
  result.decisions[2].decision = 'flagged';
  result.findings.push({ kind: 'note', index: 2, line: 22, code: 'unsupported', reason: 'no-support', ...fields });
};

for (const [what, fields, reason] of [
  ['a reason outside the list', { reason: 'too-long' }, 'invalid-value'],
  ['group 0', { group: 0 }, 'bad-group'],
  ['group 51', { group: 51 }, 'bad-group'],
  ['a note of two lines', { note: 'The word every is disputed.\nSo is the word all.' }, 'bad-note'],
  ['a note of 301 code points', { note: 'a'.repeat(301) }, 'bad-note'],
  ['a note that holds a link', { note: 'See https://example.org for the words.' }, 'bad-note'],
  ['code contradicted-listed and no against', { code: 'contradicted-listed' }, 'missing-against'],
  ['code contradicted-listed set against a vault entry', { code: 'contradicted-listed', against: { entry: 'e1', line: 1 } }, 'missing-against'],
  ['code contradicted-vault set against a page', { code: 'contradicted-vault', against: { page: 0, line: 3 } }, 'missing-against'],
  ['an against of no known form', { against: { page: 0, line: 3, claim: 0 } }, 'bad-against'],
  ['an against on a page that failed', { against: { page: 2, line: 1 } }, 'bad-against'],
  ['an against on a page the run does not have', { against: { page: 3, line: 1 } }, 'bad-against'],
  ['an against on a line of a page with no stored text', { against: { page: 1, line: 1 } }, 'bad-against'],
  ['an against on a claim whose quote was not found', { against: { page: 0, claim: 1 } }, 'bad-against'],
  ['an against on a claim of another page', { against: { page: 1, claim: 0 } }, 'bad-against'],
  ['code contradicted-vault and a handle that no call of this reviewer was given', { code: 'contradicted-vault', against: { entry: 'e1', line: 1 } }, 'bad-against'],
]) {
  test(`a version-3 finding with ${what} is refused with ${reason}, and no verdict is stored`, async t => {
    const fx = await complete(t, REASONED);
    // An entry the vault holds and no `vault` call has returned.
    put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
    const result = await reviewed(fx, verdict => because(verdict, fields));
    const before = snapshot(fx.folder);
    assert.deepEqual(await handInVerdict(fx, result), refusal(`bad-verdict ${reason}`));
    assert.equal(existsSync(file(fx, 'verdict.json')), false);
    assert.deepEqual(snapshot(fx.folder), before);
  });
}

test('a version-3 finding without a reason is refused with missing-field, and no verdict is stored', async t => {
  const fx = await complete(t, REASONED);
  const result = await reviewed(fx, verdict => { because(verdict, {}); delete verdict.findings[0].reason; });
  assert.deepEqual(await handInVerdict(fx, result), refusal('bad-verdict missing-field'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
});

test('a version-3 finding set against a line past the stored text is refused, and one set against its last line is accepted', async t => {
  const fx = await complete(t, REASONED);
  // The last line is the one the reviewer's own text view counts.
  const { total } = await view(fx, { view: 'text', page: 0 });
  const result = await reviewed(fx, verdict => because(verdict, { against: { page: 0, line: total + 1 } }));
  assert.deepEqual(await handInVerdict(fx, result), refusal('bad-verdict bad-against'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
  result.findings[0].against.line = total;
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
});

test('a version-3 finding set against a line past the end of a vault entry is refused, and no verdict is stored', async t => {
  const fx = await complete(t, REASONED);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  const { hits: [{ handle }] } = await view(fx, { view: 'vault', words: ['unrelatedMarker'] });
  const { total } = await view(fx, { view: 'entry', handle });
  const result = await reviewed(fx, verdict => because(verdict, { code: 'contradicted-vault', against: { entry: handle, line: total + 1 } }));
  assert.deepEqual(await handInVerdict(fx, result), refusal('bad-verdict bad-against'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
});

test('a version-3 verdict stores each form of against as handed in, the note, instructions 3 and the hash of the vault entry named', async t => {
  const fx = await complete(t, REASONED);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  const { hits: [{ handle, n }] } = await view(fx, { view: 'vault', words: ['unrelatedMarker'] });
  const result = await reviewed(fx, verdict => {
    because(verdict, { code: 'contradicted-listed', reason: 'says-otherwise', against: { page: 0, line: 3 }, group: 50, note: 'The word every is disputed.' });
    because(verdict, { code: 'contradicted-listed', reason: 'wider-scope', against: { page: 0, claim: 0 } });
    because(verdict, { code: 'contradicted-vault', against: { entry: handle, line: n } });
  });
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  const stored = saved(fx, 'verdict.json');
  assert.deepEqual([stored.result, stored.instructions], [result, 3]);
  assert.deepEqual(stored.entries, [{ handle, folder: 'snippets', name: '2025-11-01-elsewhere.md',
    sha256: sha256(readFileSync(join(fx.vault, 'snippets', '2025-11-01-elsewhere.md'))) }]);
});

test('an identical version-3 hand-in is accepted twice and stored once, also when the vault entry it names changed in between', async t => {
  const fx = await complete(t, REASONED);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  const { hits: [{ handle, n }] } = await view(fx, { view: 'vault', words: ['unrelatedMarker'] });
  const result = await reviewed(fx, verdict => because(verdict, { code: 'contradicted-vault', against: { entry: handle, line: n }, note: 'The word every is disputed.' }));
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  const before = snapshot(fx.folder);
  writeFileSync(join(fx.vault, 'snippets', '2025-11-01-elsewhere.md'), 'Replaced.\n');
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  assert.deepEqual(snapshot(fx.folder), before);
});

test('on a version-2 run a finding with a reason is refused with unknown-field, and no verdict is stored', async t => {
  const fx = await complete(t);
  const result = await reviewed(fx, verdict => because(verdict, {}));
  assert.deepEqual(await handInVerdict(fx, result), refusal('bad-verdict unknown-field'));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
});

// A version-5 run (spec 60, build step 1): the synthesis can be decided `supported-except`. Its answer has a paragraph,
// a list, a code block with an empty line in it and a quotation.
const IN_PART = { version: 5, judged: { ...proposal(), synthesis: { ...proposal().synthesis, answer: [
  { p: 'The findings answer the question.', refs: ['c0'] },
  { list: [{ p: 'The first item.', refs: [] }, { p: 'The second item.', refs: [] }] },
  { code: 'first command\n\nsecond command', language: 'sh' },
  { quote: 'a0' },
] } } };
const EXCEPT = { kind: 'synthesis', index: 1, line: 1, code: 'exceeds-evidence', reason: 'wider-scope' };
// The synthesis as the reviewer's own draft view numbers it: the number of the one line that `matches` says.
async function synthesisLine(fx, matches) {
  const { lines } = await readWhole(fx, 'synthesis', 1);
  const found = lines.filter(({ text }, at) => matches(text, lines[at - 1]?.text));
  assert.equal(found.length, 1);
  return found[0].n;
}
const except = (result, ...lines) => {
  result.decisions[3].decision = 'supported-except';
  result.findings.push(...lines.map(line => ({ ...EXCEPT, line })));
};
async function refusedInPart(fx, result, reason) {
  const before = snapshot(fx.folder);
  assert.deepEqual(await handInVerdict(fx, result), refusal(`bad-verdict ${reason}`));
  assert.equal(existsSync(file(fx, 'verdict.json')), false);
  assert.deepEqual(snapshot(fx.folder), before);
}

test('on a version-5 run supported-except for a note is refused with invalid-value, and no verdict is stored', async t => {
  const fx = await complete(t, IN_PART);
  await refusedInPart(fx, await reviewed(fx, verdict => { verdict.decisions[2].decision = 'supported-except'; }), 'invalid-value');
});

test('on a version-4 run supported-except for the synthesis is refused with invalid-value, and no verdict is stored', async t => {
  const fx = await complete(t, { ...IN_PART, version: 4 });
  const line = await synthesisLine(fx, text => text.startsWith('The findings answer'));
  await refusedInPart(fx, await reviewed(fx, verdict => except(verdict, line)), 'invalid-value');
});

for (const [what, matches] of [
  ['a frontmatter line', text => text.startsWith('summary: ')],
  ['the blank line between two blocks', (text, before) => text === '' && before?.startsWith('The findings answer')],
]) {
  test(`supported-except with a finding on ${what} is refused with bad-line, and no verdict is stored`, async t => {
    const fx = await complete(t, IN_PART);
    const line = await synthesisLine(fx, matches);
    await refusedInPart(fx, await reviewed(fx, verdict => except(verdict, line)), 'bad-line');
  });
}

test('supported-except for a synthesis with a line the reviewer was not shown is refused with not-covered, and no verdict is stored', async t => {
  const fx = await complete(t, IN_PART);
  const { candidate, entries } = await view(fx, { view: 'draft' });
  for (const { kind, index } of entries.filter(row => row.kind !== 'synthesis')) await readWhole(fx, kind, index);
  // Every line but the last.
  const { lines } = entries.find(row => row.kind === 'synthesis');
  await view(fx, { view: 'draft', kind: 'synthesis', index: 1, lines: lines - 1 });
  const result = { candidate, decisions: entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' })), findings: [] };
  // The finding is on the first answer line, two lines after the section's heading.
  const body = saved(fx, 'candidate-1.json').entries[3].text.split('\n');
  except(result, body.indexOf('## Answer') + 3);
  await refusedInPart(fx, result, 'not-covered');
});

test('on a version-5 run supported for a synthesis that names a flagged note is refused with bad-decision, and no verdict is stored', async t => {
  const fx = await complete(t, IN_PART);
  await refusedInPart(fx, await reviewed(fx, verdict => because(verdict, {})), 'bad-decision');
});

test('supported-except with no finding for a synthesis that names only supported entries is refused with bad-decision, and no verdict is stored', async t => {
  const fx = await complete(t, IN_PART);
  await refusedInPart(fx, await reviewed(fx, verdict => except(verdict)), 'bad-decision');
});

test('supported-except with no finding for a synthesis that names a flagged note is stored', async t => {
  const fx = await complete(t, IN_PART);
  const result = await reviewed(fx, verdict => { because(verdict, {}); except(verdict); });
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  assert.deepEqual(saved(fx, 'verdict.json').result, result);
});

test('supported-except is stored with findings on the first and the last line of what can be removed, by the numbers of the draft view', async t => {
  const fx = await complete(t, IN_PART);
  const first = await synthesisLine(fx, text => text.startsWith('The findings answer'));
  const last = await synthesisLine(fx, text => text === `Source: ${FIRST}`);
  const result = await reviewed(fx, verdict => except(verdict, first, last));
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  assert.deepEqual(saved(fx, 'verdict.json').result, result);
});

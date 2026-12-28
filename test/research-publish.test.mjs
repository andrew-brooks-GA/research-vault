import { teachGate } from '../bin/lib/teach-gate.ts';
import { reopenClaimsFixture } from './helpers.mjs';
import { setImmediate as nextTurn } from 'node:timers';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
// Spec 58 part one: publishing a selection. The step writes the selected entries with the bytes that were reviewed,
// then the synthesis's row in the claims ledger, then the result; a withheld entry is never written. The fixture is
// the one of test/research-candidate.test.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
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


const LEDGER = '.research-vault-ledger.jsonl';
const ledger = fx => existsSync(join(fx.vault, LEDGER)) ? readFileSync(join(fx.vault, LEDGER), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const entryFiles = fx => ['questions', 'notes', 'synthesis'].flatMap(folder => existsSync(join(fx.vault, folder)) ? readdirSync(join(fx.vault, folder)).map(name => `${folder}/${name}`) : []).sort();
const reviewedText = (fx, path) => saved(fx, 'candidate-1.json').entries.find(entry => entry.path === path).text;
const PATHS = { question: `questions/${QUESTION}.md`, note: `notes/${NOTE}.md`, other: `notes/${OTHER_NOTE}.md`, synthesis: `synthesis/${SYNTHESIS}.md` };

test('the full pass: every entry is written with the reviewed bytes, the synthesis gets one PASS row, and a further step changes nothing', async t => {
  const fx = await decided(t);
  const answer = await step(fx);
  assert.deepEqual([answer.status, after(answer)], ['complete', { review: DECIDED, publication: { status: 'complete' }, outcome: 'answered',
    decisions: { supported: 4, flagged: 0, notReviewed: 0, withheld: 0 } }]);
  assert.deepEqual(entryFiles(fx), Object.values(PATHS).sort());
  for (const path of Object.values(PATHS)) assert.equal(readFileSync(join(fx.vault, path), 'utf8'), reviewedText(fx, path), path);
  const rows = ledger(fx);
  assert.deepEqual(rows.map(({ event, verdict, file, run, reviewer, note }) => ({ event, verdict, file, run, reviewer, note })), [{ event: 'claims', verdict: 'PASS',
    file: PATHS.synthesis, run: fx.runKey, reviewer: saved(fx, 'verdict.json').reviewer, note: `research run ${fx.runKey}, review instructions 1` }]);
  assert.equal(rows[0].sha256, sha256(readFileSync(join(fx.vault, PATHS.synthesis))));
  assert.equal(saved(fx, 'publication-result.json').publication, 'complete');
  const whole = snapshot(fx.vault);
  assert.deepEqual(after(await step(fx)), after(answer));
  assert.deepEqual(snapshot(fx.vault), whole);
  assert.deepEqual(after(await researchReport(fx.runKey, fx.options)), after(answer));
});

test('the guarantee: with one note flagged the supported note and question are written, the flagged note and the synthesis that names it are not, and no ledger row is made', async t => {
  const fx = await decided(t, verdict => flag(verdict, 2, 22));
  const answer = await step(fx);
  assert.deepEqual(after(answer), { review: DECIDED, publication: { status: 'complete' }, outcome: 'notes', decisions: { supported: 3, flagged: 1, notReviewed: 0, withheld: 1 } });
  assert.deepEqual(entryFiles(fx), [PATHS.note, PATHS.question].sort());
  assert.equal(readFileSync(join(fx.vault, PATHS.note), 'utf8'), reviewedText(fx, PATHS.note));
  assert.deepEqual(ledger(fx), []);
});

test('with only the question supported the outcome is questions-only', async t => {
  const fx = await decided(t, verdict => { for (const row of verdict.decisions) if (row.kind !== 'question') row.decision = 'not-reviewed'; });
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, entryFiles(fx)], ['complete', 'questions-only', [PATHS.question]]);
});

for (const [what, change, code] of [
  ['a source edited between the verdict and the publication', fx => editSource(fx, SECOND, '# Second source', '# Second source\n\nA later line.'), 'input-changed'],
  ['another entry at a withheld entry\'s id', fx => put(fx.vault, 'snippet', OTHER_NOTE), 'destination-changed'],
  ['another entry at a selected entry\'s place', fx => put(fx.vault, 'note', NOTE), 'destination-changed'],
]) {
  test(`${what} stops the publication with ${code}: no entry of the run is written, and the step does not try again`, async t => {
    const fx = await decided(t, verdict => flag(verdict, 2, 22));
    change(fx);
    const before = entryFiles(fx);
    const answer = await step(fx);
    assert.deepEqual([answer.status, answer.publication, answer.outcome], ['complete', { status: 'needs-repair', code }, undefined]);
    assert.deepEqual(entryFiles(fx), before);
    assert.deepEqual(ledger(fx), []);
    const folder = snapshot(fx.folder);
    assert.deepEqual((await step(fx)).publication, { status: 'needs-repair', code });
    assert.deepEqual(snapshot(fx.folder), folder, 'no lease and no write on the second call');
  });
}

test('a change to how an entry renders after the review stops the publication with input-changed, and nothing is written', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-record');
  // The specs the capture reads no longer render to the reviewed bytes: one summary differs.
  const specs = saved(fx, 'plan-1.json');
  specs[1].summary = 'A summary nobody reviewed.';
  store(fx, 'publication-plan.json', specs);
  const answer = await step(fx);
  assert.deepEqual(answer.publication, { status: 'needs-repair', code: 'input-changed' });
  assert.deepEqual(entryFiles(fx), []);
  assert.deepEqual(ledger(fx), []);
});

test('a step stopped after the entries are written and before the ledger row is finished by the next step: one row, the result complete', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-capture');
  assert.deepEqual(entryFiles(fx), Object.values(PATHS).sort());
  assert.deepEqual(ledger(fx), []);
  const report = await researchReport(fx.runKey, fx.options);
  assert.deepEqual([report.status, report.publication], ['unfinished', { status: 'pending' }]);
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, ledger(fx).length], ['complete', 'answered', 1]);
});

test('a step stopped after the ledger row and before the result appends no second row', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-ledger-row');
  assert.equal(ledger(fx).length, 1);
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome, ledger(fx).length], ['complete', 'answered', 1]);
});

test('a write that fails after the first entry leaves that entry written and the publication in need of repair', async t => {
  const fx = await decided(t);
  let published = 0;
  const answer = await step(fx, { captureEvent: name => { if (name === 'published' && ++published === 1) throw new Error('disk full'); } });
  assert.deepEqual(answer.publication, { status: 'needs-repair', code: 'artifact-io' });
  assert.deepEqual(entryFiles(fx), [PATHS.question]);
  assert.equal(readFileSync(join(fx.vault, PATHS.question), 'utf8'), reviewedText(fx, PATHS.question));
});

test('a selected note deleted after the entries were written and before the result is stored leaves the publication in need of repair, with or without a synthesis', async t => {
  const fx = await decided(t, verdict => flag(verdict, 2, 22));
  await stopAt(fx, 'after-capture');
  unlinkSync(join(fx.vault, PATHS.note));
  assert.deepEqual((await step(fx)).publication, { status: 'needs-repair', code: 'input-changed' });
});

test('a named note deleted between the entries and the ledger row stops the publication: no PASS row is made', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-capture');
  unlinkSync(join(fx.vault, PATHS.other));
  const answer = await step(fx);
  assert.deepEqual(answer.publication, { status: 'needs-repair', code: 'input-changed' });
  assert.deepEqual(ledger(fx), []);
});

test('a ledger that cannot be read leaves a finished run complete, with no outcome and ledger-missing', async t => {
  const fx = await decided(t);
  await step(fx);
  renameSync(join(fx.vault, LEDGER), join(fx.root, 'moved-ledger.jsonl'));
  symlinkSync(join(fx.root, 'moved-ledger.jsonl'), join(fx.vault, LEDGER));
  const report = await researchReport(fx.runKey, fx.options);
  assert.deepEqual([report.publication, report.outcome, report.degraded], [{ status: 'complete' }, undefined, 'ledger-missing']);
});

test('after a finished publication the outcome follows what is in the vault: a named note deleted, the ledger row gone, the synthesis deleted, everything deleted', async t => {
  const fx = await decided(t);
  await step(fx);
  const outcome = async () => { const answer = await step(fx); return [answer.publication.status, answer.outcome, answer.degraded]; };
  const note = readFileSync(join(fx.vault, PATHS.other));
  unlinkSync(join(fx.vault, PATHS.other));
  assert.deepEqual(await outcome(), ['complete', undefined, 'named-entry-changed']);
  // Edited, not deleted: the file is there and is not the reviewed bytes.
  writeFileSync(join(fx.vault, PATHS.other), note + 'A line added later.\n');
  assert.deepEqual(await outcome(), ['complete', undefined, 'named-entry-changed']);
  writeFileSync(join(fx.vault, PATHS.other), note);
  assert.deepEqual(await outcome(), ['complete', 'answered', undefined]);
  const rows = readFileSync(join(fx.vault, LEDGER));
  writeFileSync(join(fx.vault, LEDGER), '');
  assert.deepEqual(await outcome(), ['complete', undefined, 'ledger-missing']);
  writeFileSync(join(fx.vault, LEDGER), rows);
  unlinkSync(join(fx.vault, PATHS.synthesis));
  assert.deepEqual(await outcome(), ['complete', 'notes', undefined]);
  for (const path of [PATHS.note, PATHS.other, PATHS.question]) unlinkSync(join(fx.vault, path));
  assert.deepEqual(await outcome(), ['complete', undefined, 'no-entry-left']);
});

test('an entry that already exists with the reviewed bytes is left as it is and counts as written', async t => {
  const fx = await decided(t, verdict => flag(verdict, 2, 22));
  mkdirSync(join(fx.vault, 'notes'));
  writeFileSync(join(fx.vault, PATHS.note), reviewedText(fx, PATHS.note));
  const before = statSync(join(fx.vault, PATHS.note), { bigint: true });
  const answer = await step(fx);
  assert.deepEqual([answer.publication.status, answer.outcome], ['complete', 'notes']);
  const kept = statSync(join(fx.vault, PATHS.note), { bigint: true });
  assert.deepEqual([kept.ino, kept.mtimeNs], [before.ino, before.mtimeNs], 'the file is the one that was there');
  assert.deepEqual(entryFiles(fx), [PATHS.note, PATHS.question].sort());
});

function duringCaptureWait(fx, clock, change) {
  return point => {
    if (point !== 'before-lock') return;
    const lock = takeWriterLock(fx.vault, 'other-writer', clock);
    assert.equal(lock.stage, undefined);
    nextTurn(() => {
      try { change(); }
      finally { lock.release(); }
    });
  };
}

test('a source that changed while the publication waited stops it', { timeout: 5000 }, async t => {
  const fx = await decided(t);
  const answer = await step(fx, { lockWaitMs: 2000, lockPollMs: 1,
    captureEvent: duringCaptureWait(fx, NOW, () => editSource(fx, SECOND, '# Second source', '# Second source\n\nA later line.')) });
  assert.deepEqual(entryFiles(fx), []);
  assert.deepEqual(receipts(fx), []);
  assert.deepEqual(ledger(fx), []);
  assert.deepEqual(answer.publication, { status: 'needs-repair', code: 'input-changed' });
  assert.equal(saved(fx, 'publication-result.json').code, 'input-changed');
});

test('a publication whose claim ran out while it waited writes nothing', { timeout: 5000 }, async t => {
  const fx = await decided(t);
  const now = new Date(NOW);
  const answer = await step(fx, { now, lockWaitMs: 2000, lockPollMs: 1,
    captureEvent: duringCaptureWait(fx, now, () => now.setTime(NOW.getTime() + 10 * 60 * 1000 + 1)) });
  assert.deepEqual(entryFiles(fx), []);
  assert.deepEqual(receipts(fx), []);
  assert.deepEqual(ledger(fx), []);
  assert.equal(existsSync(file(fx, 'publication-result.json')), false);
  assert.equal(answer.status, 'more');
});

test('a published synthesis whose bytes changed gets no run row', async t => {
  const fx = await decided(t);
  const synthesis = join(fx.vault, PATHS.synthesis);
  let bytes;
  const answer = await step(fx, { event: point => {
    if (point !== 'after-capture') return;
    bytes = readFileSync(synthesis, 'utf8') + '\nA change after capture.\n';
    writeFileSync(synthesis, bytes);
  } });
  assert.ok(bytes);
  assert.deepEqual(answer.publication, { status: 'needs-repair', code: 'input-changed' });
  assert.deepEqual(ledger(fx), []);
  assert.equal(readFileSync(synthesis, 'utf8'), bytes);
});

test('a finding on a published synthesis reopens it and the run outcome stays answered', async t => {
  const fx = await decided(t);
  await step(fx);
  const synthesis = join(fx.vault, PATHS.synthesis);
  const bytes = readFileSync(synthesis);
  const [unit] = Object.keys(teachGate.draftState(fx.vault, synthesis).units);
  reopenClaimsFixture(teachGate, fx.vault, synthesis, unit);
  assert.equal(teachGate.gateStatus(fx.vault, synthesis, { vaultPath: fx.vault }).verdict, null);
  assert.equal((await researchReport(fx.runKey, fx.options)).outcome, 'answered');
  assert.deepEqual(readFileSync(synthesis), bytes);
});

// Spec 58 part one, plan step 4: the candidate. A version-2 run's plan stage writes inputs-1.json, plan-1.json,
// candidate-1.json and plan-result-1.json, and writes no question, note or synthesis. The expected entry texts
// below are written out by hand; hashes are computed here from bytes this file wrote or holds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes as checkHeldQuotes } from '../bin/lib/quotes.ts';
import { withWriterLock } from '../bin/lib/writer-lock.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { put, REPO_ROOT, testEnv, tmpVault, watchFileOpens, watchFs } from './helpers.mjs';

// Loaded inside the tests that call it directly, so the others run on a revision without the file.
const candidateModule = () => import('../bin/lib/research-candidate.ts');

const NOW = new Date('2026-01-02T23:59:00Z');
const DAY = '2026-01-02';
const checkQuotes = (vault, ...args) => withWriterLock(vault, 'fixture-quotes', { waitMs: 0 }, held => checkHeldQuotes(held, ...args));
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
// The four entries the fixture's proposal gives, as they would be written.
const EXPECTED = [
  { kind: 'question', index: 1, id: QUESTION, path: `questions/${QUESTION}.md`, text: `${head('Open issue', 'question', false, 'raw')}question: Which examples are still unresolved?
state: open
---
# Open issue
` },
  { kind: 'note', index: 1, id: NOTE, path: `notes/${NOTE}.md`, text: `${head('Reference finding', 'note', true, 'distilled')}summary: The reference supports this finding.
sources: [${FIRST}]
confidence: medium
---
# Reference finding

\`\`\`text
${QUOTE}
\`\`\`
Source: ${FIRST}

\`\`\`text
${ADDED}
\`\`\`
Source: ${FIRST}
` },
  { kind: 'note', index: 2, id: OTHER_NOTE, path: `notes/${OTHER_NOTE}.md`, text: `${head('Further detail', 'note', true, 'distilled')}summary: The page adds detail.
sources: [${FIRST}]
confidence: low
---
# Further detail

The page adds a detail\\. (sources: ${FIRST})
` },
  { kind: 'synthesis', index: 1, id: SYNTHESIS, path: `synthesis/${SYNTHESIS}.md`, text: `${head('Overall finding', 'synthesis', false, 'synthesized')}summary: The reference supports the overall finding.
contributing_ids: [${NOTE}, ${OTHER_NOTE}, ${QUESTION}]
question: What do these sources establish?
synthesis_basis: interpretive
confidence: high
---
# Overall finding

## Answer

The findings answer the question\\.

## Entries of this run

- ${NOTE}
- ${OTHER_NOTE}
- ${QUESTION}
` },
];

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

test('a candidate writes no entry: the plan stage of a version-2 run leaves the four entries in the candidate file with their written-out bytes', async t => {
  const fx = await complete(t);
  assert.deepEqual(entryFolders(fx), []);
  assert.deepEqual(receipts(fx), []);
  assert.equal(existsSync(join(fx.vault, '.research-vault-ledger.jsonl')), false);
  const candidate = saved(fx, 'candidate-1.json');
  assert.deepEqual(candidate.entries, EXPECTED.map(entry => ({ ...entry, sha256: sha256(entry.text), exists: false })));
  assert.deepEqual(candidate.contributing, [NOTE, OTHER_NOTE, QUESTION]);
  assert.deepEqual(saved(fx, 'plan-result-1.json'), { status: 'complete', candidate: sha256(readFileSync(file(fx, 'candidate-1.json'))) });
  assert.equal(candidate.plan, sha256(readFileSync(file(fx, 'plan-1.json'))));
  assert.equal(candidate.inputs, sha256(readFileSync(file(fx, 'inputs-1.json'))));
});

test('the evidence binding holds each source of a page that did not fail, an uncited one with no stored text included, by the hash of its body', async t => {
  const fx = await complete(t);
  const { binding } = saved(fx, 'candidate-1.json');
  assert.deepEqual(binding.sources, [
    { id: FIRST, sourceUrl: FIRST_URL, subjectVersion: null, bodySha256: sha256(FIRST_BODY) },
    { id: SECOND, sourceUrl: SECOND_URL, subjectVersion: null, bodySha256: sha256(SECOND_BODY) },
  ]);
  const bound = ['page-0.json', 'page-1.json', 'proposal-1.json', 'quotes-0.json', 'quotes-1.json', 'slot-1.json'];
  assert.deepEqual(binding.files, Object.fromEntries(bound.map(name => [name, sha256(readFileSync(file(fx, name)))])));
  assert.deepEqual(saved(fx, 'inputs-1.json').files, binding.files);
});

test('a newly matched added quote adds one verification row to its source, the body hash stays, and a continued stage adds no second row', async t => {
  const fx = await withSources(t, { recorded: false });
  const rows = () => readFileSync(sourcePath(fx, FIRST), 'utf8').split('method: quote-matched').length - 1;
  const before = rows();
  await handIn(fx);
  await stopAt(fx, 'after-inputs-file');
  assert.equal(rows(), before + 1);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  assert.equal(rows(), before + 1);
  assert.equal(saved(fx, 'candidate-1.json').binding.sources[0].bodySha256, sha256(FIRST_BODY));
});

for (const point of ['after-inputs-file', 'after-plan-file', 'after-candidate']) {
  test(`a stage stopped at ${point} is continued to the candidate an uninterrupted run gives, and a further step changes no file`, async t => {
    const whole = await complete(t);
    const fx = await stoppedAt(t, point);
    const vaultBefore = snapshot(join(fx.vault, 'sources'));
    assert.equal(existsSync(file(fx, 'plan-result-1.json')), false);
    assert.deepEqual((await step(fx)).plan, planOf('complete'));
    for (const name of ['inputs-1.json', 'plan-1.json', 'candidate-1.json', 'plan-result-1.json']) {
      assert.deepEqual(readFileSync(file(fx, name)), readFileSync(file(whole, name)), name);
    }
    assert.deepEqual(entryFolders(fx), []);
    assert.deepEqual(receipts(fx), []);
    assert.deepEqual(snapshot(join(fx.vault, 'sources')), vaultBefore);
    const after = snapshot(fx.vault);
    assert.deepEqual((await step(fx)).plan, planOf('complete'));
    assert.deepEqual(snapshot(fx.vault), after);
  });
}

test('a candidate with no plan result is continued: the result is written and the candidate is not prepared again', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  const candidate = readFileSync(file(fx, 'candidate-1.json'));
  // A second preparation would now refuse: another entry holds the first note's id.
  put(fx.vault, 'note', NOTE);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  assert.deepEqual(readFileSync(file(fx, 'candidate-1.json')), candidate);
  assert.deepEqual(saved(fx, 'plan-result-1.json'), { status: 'complete', candidate: sha256(candidate) });
});

test('the candidate is never rewritten: after a topic alias is added to the vault a further step leaves its bytes as they were', async t => {
  const fx = await complete(t);
  const candidate = readFileSync(file(fx, 'candidate-1.json'));
  writeFileSync(join(fx.root, '.research-vault.json'), JSON.stringify({ vault: 'vault', taxonomy_extensions: { topic_aliases: { tls: 'transport-security' } } }));
  await step(fx);
  assert.deepEqual(readFileSync(file(fx, 'candidate-1.json')), candidate);
});

test('tags changed after the inputs are saved do not change the plan: the entries carry the saved topics', async t => {
  const fx = await stoppedAt(t, 'after-inputs-file');
  editSource(fx, FIRST, 'topics: [http, tls]', 'topics: [http, tls, late-topic]');
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  assert.equal(saved(fx, 'candidate-1.json').entries[1].text, EXPECTED[1].text);
});

// Each stored as the plan result `needs-repair` with `input-changed`, with no candidate made.
async function storedChange(fx) {
  const answer = await step(fx);
  assert.deepEqual(answer.plan, repairPlan('input-changed'));
  assert.deepEqual(saved(fx, 'plan-result-1.json'), { status: 'needs-repair', items: [{ kind: 'plan', index: 0, code: 'input-changed' }] });
  assert.equal(existsSync(file(fx, 'candidate-1.json')), false);
  assert.deepEqual(entryFolders(fx), []);
}
const otherProposal = () => {
  const result = proposal();
  result.notes[1].summary = 'Another summary.';
  return { kind: 'proposal', resultSha256: sha256(JSON.stringify(result)), result };
};
for (const [what, point, change] of [
  ['the proposal file is replaced by another valid proposal', 'after-inputs-file', fx => store(fx, 'proposal-1.json', otherProposal())],
  ['a quotes file is edited', 'after-inputs-file', fx => rewrite(fx, 'quotes-0.json', quotes => { quotes[0].context = 'Another context.'; })],
  ['the plan file is replaced by another valid plan', 'after-plan-file', fx => rewrite(fx, 'plan-1.json', specs => { specs[1].summary = 'Another summary.'; })],
  ['the plan file is replaced together with a matching change of a source\'s topics', 'after-plan-file', fx => {
    editSource(fx, FIRST, 'topics: [http, tls]', 'topics: [http, tls, late-topic]');
    rewrite(fx, 'plan-1.json', specs => { for (const spec of specs) if (spec.topics.length) spec.topics.push('late-topic'); });
  }],
  ['the plan file is replaced by the same JSON in another serialisation', 'after-plan-file', fx =>
    writeFileSync(file(fx, 'plan-1.json'), JSON.stringify(saved(fx, 'plan-1.json'), null, 1) + '\n')],
  ['the plan file is replaced by bytes that are not JSON', 'after-plan-file', fx => writeFileSync(file(fx, 'plan-1.json'), '[{"type":')],
  ['the hash of an uncited page\'s quotes file is removed from the inputs', 'after-inputs-file', fx => rewrite(fx, 'inputs-1.json', inputs => { delete inputs.files['quotes-1.json']; })],
  ['a saved quote no longer is the reader\'s claim, with its hash in the inputs updated to match', 'after-inputs-file', fx => {
    rewrite(fx, 'quotes-0.json', quotes => { quotes[0].quote = 'A sentence the reader never handed in.'; });
    rewrite(fx, 'inputs-1.json', inputs => { inputs.files['quotes-0.json'] = sha256(readFileSync(file(fx, 'quotes-0.json'))); });
  }],
  ['a saved added quote is given another page', 'after-inputs-file', fx => rewrite(fx, 'inputs-1.json', inputs => { inputs.added[0].page = 1; })],
  ['the body of a source with an added quote is edited before the binding', 'after-inputs-file', fx => editSource(fx, FIRST, CLUTTER, CLUTTER + 'One more sentence. ')],
  ['the address of a source with an added quote is changed before the binding, its body kept', 'after-plan-file', fx => editSource(fx, FIRST, FIRST_URL, 'https://docs.example.org/moved.html')],
]) {
  test(`saved inputs are not mixed with other evidence: after ${point}, ${what}, and the plan needs repair with input-changed`, async t => {
    const fx = await stoppedAt(t, point);
    change(fx);
    await storedChange(fx);
  });
}

// The step reads its page rows itself, through the inputs' hashes, before the stage runs: the change is answered
// with no page rows and nothing is stored, so the row can be put back.
test('saved inputs are not mixed with other evidence: a page row rewritten to map its page to another source with the same body is input-changed, and no candidate is made', async t => {
  const fx = await stoppedAt(t, 'after-inputs-file');
  const row = readFileSync(file(fx, 'page-0.json'));
  writeFileSync(sourcePath(fx, '2025-12-01-twin-source'), readFileSync(sourcePath(fx, FIRST), 'utf8').replace(FIRST_URL, 'https://docs.example.org/twin.html'));
  rewrite(fx, 'page-0.json', changed => { changed.sourceId = '2025-12-01-twin-source'; });
  const before = snapshot(fx.folder);
  const answer = await step(fx);
  assert.deepEqual([answer.plan, answer.pages], [planOf('needs-repair', [{ kind: 'plan', index: 0, code: 'input-changed' }], 0), []]);
  assert.deepEqual(snapshot(fx.folder), before);
  writeFileSync(file(fx, 'page-0.json'), row);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
});

test('a stored plan with a field outside the allowlist needs repair, and the file it names is not opened', async t => {
  const fx = await stoppedAt(t, 'after-plan-file');
  const named = join(fx.root, 'named-content.md');
  writeFileSync(named, 'outside content\n');
  rewrite(fx, 'plan-1.json', specs => { specs[1].contentFile = named; });
  let answer;
  const opened = await watchFileOpens(t, async () => { answer = await step(fx); });
  assert.deepEqual(answer.plan, repairPlan('input-changed'));
  assert.ok(opened.some(([, path]) => path.endsWith('plan-1.json')), 'the recorder saw the plan being read');
  assert.equal(opened.some(([, path]) => path === named), false);
  assert.equal(readFileSync(named, 'utf8'), 'outside content\n');
});

// A candidate that fails is answered and not stored: no plan result, no lease on a second call, and with the
// candidate's bytes put back the next step writes the one legal result.
async function answeredFault(fx, name, change, code) {
  const before = readFileSync(file(fx, name));
  change(fx);
  assert.deepEqual((await step(fx)).plan, repairPlan(code));
  assert.equal(existsSync(file(fx, 'plan-result-1.json')), false);
  const held = leases(fx);
  assert.deepEqual((await step(fx)).plan, repairPlan(code));
  assert.deepEqual(leases(fx), held, 'the second call takes no lease');
  assert.deepEqual((await researchReport(fx.runKey, fx.options)).plan, repairPlan(code));
  writeFileSync(file(fx, name), before);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  assert.deepEqual(saved(fx, 'plan-result-1.json'), { status: 'complete', candidate: sha256(readFileSync(file(fx, 'candidate-1.json'))) });
}
const rehashed = (entry, text) => { entry.text = text; entry.sha256 = sha256(text); };
for (const [what, change] of [
  ['its contributing list lacks a note that already exists in the vault with its planned bytes', fx => {
    mkdirSync(join(fx.vault, 'notes'));
    writeFileSync(join(fx.vault, EXPECTED[2].path), EXPECTED[2].text);
    rewrite(fx, 'candidate-1.json', candidate => { candidate.contributing = [NOTE, QUESTION]; });
    return () => rmSync(join(fx.vault, 'notes'), { recursive: true });
  }],
  ['an entry\'s text is changed and its SHA-256 left', fx => rewrite(fx, 'candidate-1.json', candidate => { candidate.entries[1].text += 'One more line.\n'; })],
  ['an entry\'s frontmatter is changed, its body and its SHA-256 left', fx => rewrite(fx, 'candidate-1.json', candidate => {
    candidate.entries[1].text = candidate.entries[1].text.replace('confidence: medium', 'confidence: high');
  })],
  ['an entry\'s id is changed', fx => rewrite(fx, 'candidate-1.json', candidate => { candidate.entries[1].id = '2026-01-02-another-finding'; })],
  ['two entries\' indices are swapped', fx => rewrite(fx, 'candidate-1.json', candidate => { candidate.entries[1].index = 2; candidate.entries[2].index = 1; })],
  ['the synthesis\'s frontmatter names another note, its SHA-256 updated to match', fx => rewrite(fx, 'candidate-1.json', candidate => {
    rehashed(candidate.entries[3], candidate.entries[3].text.replace(`contributing_ids: [${NOTE}, `, 'contributing_ids: [2026-01-02-another-finding, '));
  })],
  ['the synthesis\'s body names another note, its frontmatter left and its SHA-256 updated to match', fx => rewrite(fx, 'candidate-1.json', candidate => {
    rehashed(candidate.entries[3], candidate.entries[3].text.replace(`- ${NOTE}\n`, '- 2026-01-02-another-finding\n'));
  })],
  ['an uncited source is removed from the binding', fx => rewrite(fx, 'candidate-1.json', candidate => { candidate.binding.sources.pop(); })],
  ['an uncited source with no added quote has another source\'s address and body hash in the binding', fx => rewrite(fx, 'candidate-1.json', candidate => {
    Object.assign(candidate.binding.sources[1], { sourceUrl: FIRST_URL, bodySha256: sha256(FIRST_BODY) });
  })],
]) {
  test(`a candidate that disagrees with itself is state-io and gets no plan result: ${what}`, async t => {
    const fx = await stoppedAt(t, 'after-candidate');
    let undo;
    await answeredFault(fx, 'candidate-1.json', () => { undo = change(fx); }, 'state-io');
    undo?.();
  });
}

for (const [what, name, change] of [
  ['a quotes file is replaced', 'quotes-0.json', fx => rewrite(fx, 'quotes-0.json', quotes => { quotes[0].context = 'Another context.'; })],
  ['the stored plan is replaced by bytes that are not JSON', 'plan-1.json', fx => writeFileSync(file(fx, 'plan-1.json'), '[{"type":')],
  ['the stored plan is replaced by the same JSON in another serialisation', 'plan-1.json', fx =>
    writeFileSync(file(fx, 'plan-1.json'), JSON.stringify(saved(fx, 'plan-1.json'), null, 1) + '\n')],
]) {
  test(`a bound file changed after the candidate is input-changed, answered and not stored: ${what}`, async t => {
    const fx = await stoppedAt(t, 'after-candidate');
    await answeredFault(fx, name, change, 'input-changed');
  });
}

test('a source changed after the candidate and before its plan result is input-changed, answered and not stored', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  const before = readFileSync(sourcePath(fx, SECOND));
  editSource(fx, SECOND, SECOND_BODY, SECOND_BODY + '\nA later line.\n');
  assert.deepEqual((await step(fx)).plan, repairPlan('input-changed'));
  assert.equal(existsSync(file(fx, 'plan-result-1.json')), false);
  writeFileSync(sourcePath(fx, SECOND), before);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
});

test('a page row changed after the plan is complete is answered as input-changed with no page rows, by the step and by the report', async t => {
  const fx = await complete(t);
  rewrite(fx, 'page-0.json', row => { row.quotesFound = 0; });
  const before = snapshot(fx.folder);
  const answer = await step(fx);
  assert.deepEqual(answer.plan, planOf('needs-repair', [{ kind: 'plan', index: 0, code: 'input-changed' }], 0));
  assert.deepEqual(answer.pages, []);
  const report = await researchReport(fx.runKey, fx.options);
  assert.deepEqual([report.status, report.pages, report.plan], ['unfinished', [], answer.plan]);
  assert.deepEqual(snapshot(fx.folder), before);
});

test('an excerpt in place of a run source before preparation needs repair with input-changed, and no quote is checked against it', async t => {
  const fx = await withSources(t, { recorded: false });
  makeExcerpt(fx, FIRST);
  const excerpt = readFileSync(sourcePath(fx, FIRST));
  await handIn(fx);
  const answer = await step(fx);
  assert.deepEqual(answer.plan, repairPlan('input-changed'));
  assert.equal(existsSync(file(fx, 'inputs-1.json')), false);
  assert.deepEqual(readFileSync(sourcePath(fx, FIRST)), excerpt);
});

test('boundSource gives a bound source\'s body from one read, and changed once the source is an excerpt, edited or not bound', async t => {
  const { boundSource } = await candidateModule();
  const fx = await complete(t);
  const candidate = saved(fx, 'candidate-1.json');
  assert.equal(boundSource(fx.vault, candidate, FIRST).body, FIRST_BODY);
  assert.equal(boundSource(fx.vault, candidate, '2025-12-01-no-such-source'), 'changed');
  const before = readFileSync(sourcePath(fx, FIRST));
  makeExcerpt(fx, FIRST);
  assert.equal(boundSource(fx.vault, candidate, FIRST), 'changed');
  writeFileSync(sourcePath(fx, FIRST), before);
  editSource(fx, FIRST, CLUTTER, CLUTTER + 'One more sentence. ');
  assert.equal(boundSource(fx.vault, candidate, FIRST), 'changed');
});

test('boundReader keeps the first content and hash after a run file is replaced', async t => {
  const { boundReader } = await candidateModule();
  const run = realpathSync(tmpVault('rv-bound-reader-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const name = 'evidence.json';
  const path = join(run, name);
  const originalBytes = '{ "version": "original" }\n';
  const originalValue = { version: 'original' };
  writeFileSync(path, originalBytes);
  const { read, hashes } = boundReader(run);
  assert.deepEqual(read(name), originalValue);

  const replacement = join(run, 'replacement.json');
  writeFileSync(replacement, '{"version":"replacement"}\n');
  renameSync(replacement, path);

  assert.deepEqual(read(name), originalValue);
  assert.deepEqual(hashes(), { [name]: sha256(originalBytes) });
});

test('boundReader refuses a recorded hash mismatch before parsing invalid JSON', async t => {
  const { boundReader, isBoundChange } = await candidateModule();
  const run = realpathSync(tmpVault('rv-bound-reader-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const name = 'evidence.json';
  writeFileSync(join(run, name), '{"version":');
  const before = snapshot(run);
  const { read, hashes } = boundReader(run, { [name]: sha256('{"version":"recorded"}\n') });

  assert.throws(() => read(name), error => isBoundChange(error) && !(error instanceof SyntaxError));
  assert.deepEqual(hashes(), {});
  assert.deepEqual(snapshot(run), before);
});

test('boundRunFile gives the value of a bound file, and changed for other bytes or a name that is not bound', async t => {
  const { boundRunFile } = await candidateModule();
  const fx = await complete(t);
  const candidate = saved(fx, 'candidate-1.json');
  assert.deepEqual(boundRunFile(fx.folder, candidate, 'page-0.json'), { value: saved(fx, 'page-0.json') });
  assert.equal(boundRunFile(fx.folder, candidate, 'progress-0.json'), 'changed');
  rewrite(fx, 'page-0.json', row => { row.quotesFound = 0; });
  assert.equal(boundRunFile(fx.folder, candidate, 'page-0.json'), 'changed');
});

test('checkDestinations reports another entry at a candidate id, at its path or in another folder, unless a receipt confirms the id', async t => {
  const { checkDestinations } = await candidateModule();
  const fx = await complete(t);
  const candidate = saved(fx, 'candidate-1.json');
  assert.equal(checkDestinations(fx.vault, candidate, new Set()), undefined);
  mkdirSync(join(fx.vault, 'notes'));
  writeFileSync(join(fx.vault, EXPECTED[1].path), EXPECTED[1].text);
  assert.equal(checkDestinations(fx.vault, candidate, new Set()), undefined, 'the candidate\'s own bytes are no other entry');
  writeFileSync(join(fx.vault, EXPECTED[1].path), EXPECTED[1].text + 'Another line.\n');
  assert.equal(checkDestinations(fx.vault, candidate, new Set()), 'destination-changed');
  assert.equal(checkDestinations(fx.vault, candidate, new Set([NOTE])), undefined);
  rmSync(join(fx.vault, 'notes'), { recursive: true });
  put(fx.vault, 'snippet', QUESTION);
  assert.equal(checkDestinations(fx.vault, candidate, new Set()), 'destination-changed');
});

for (const resumed of [false, true]) {
  const when = resumed ? 'created after the plan file' : 'there from the start';
  test(`a different entry at a candidate's id, ${when}, refuses the plan with id-taken at its kind and place, and the next proposal is taken`, async t => {
    const fx = await withSources(t);
    await handIn(fx);
    if (resumed) await stopAt(fx, 'after-plan-file');
    put(fx.vault, 'note', NOTE);
    const taken = readFileSync(join(fx.vault, 'notes', `${NOTE}.md`));
    assert.deepEqual((await step(fx)).plan, planOf('refused', [{ kind: 'note', index: 0, code: 'id-taken' }]));
    assert.deepEqual(saved(fx, 'plan-result-1.json'), { status: 'refused', items: [{ kind: 'note', index: 0, code: 'id-taken' }] });
    assert.equal(existsSync(file(fx, 'candidate-1.json')), false);
    assert.deepEqual(readFileSync(join(fx.vault, 'notes', `${NOTE}.md`)), taken);
    const next = proposal();
    next.notes[0].title = 'Reference result';
    await handIn(fx, next);
    assert.deepEqual((await step(fx)).plan, planOf('complete', [], 2));
    assert.equal(saved(fx, 'candidate-2.json').entries[1].id, '2026-01-02-reference-result');
  });

  test(`a second entry with a cited source's id, ${when}, needs repair with input-changed`, async t => {
    const fx = await withSources(t);
    await handIn(fx);
    if (resumed) await stopAt(fx, 'after-plan-file');
    mkdirSync(join(fx.vault, 'snippets'));
    writeFileSync(join(fx.vault, 'snippets', `${FIRST}.md`), readFileSync(sourcePath(fx, FIRST)));
    assert.deepEqual((await step(fx)).plan, repairPlan('input-changed'));
    assert.equal(existsSync(file(fx, 'candidate-1.json')), false);
  });
}

test('an added quote that is not found refuses the proposal, its inputs file stays, and the next proposal gets inputs of its own', async t => {
  const fx = await withSources(t);
  const missed = proposal();
  missed.added[0].quote = 'A privateResearchMarker sentence absent from all the sources.';
  // A faulty proposal stored before Desk had a preflight still goes through the plan checks.
  store(fx, 'proposal-1.json', { kind: 'proposal', result: missed, resultSha256: sha256(JSON.stringify(missed)) });
  assert.deepEqual((await step(fx)).plan, planOf('refused', [{ kind: 'added', index: 0, code: 'quote-not-found' }]));
  const { added } = saved(fx, 'inputs-1.json');
  assert.deepEqual([added[0].found, added[0].lines, added[0].context], [false, [], null]);
  assert.equal(existsSync(file(fx, 'plan-1.json')), false);
  await handIn(fx);
  assert.deepEqual((await step(fx)).plan, planOf('complete', [], 2));
  assert.deepEqual(names(fx).filter(name => name.startsWith('inputs-')), ['inputs-1.json', 'inputs-2.json']);
});

test('an added quote on many lines saves its first 50 line numbers and the count of all of them', async t => {
  const repeated = `# Stored source\n\n${QUOTE}\n\n${Array.from({ length: 60 }, () => ADDED).join('\n')}\n`;
  const fx = await withSources(t, { firstBody: repeated, recorded: false });
  await handIn(fx);
  await stopAt(fx, 'after-inputs-file');
  const [added] = saved(fx, 'inputs-1.json').added;
  assert.deepEqual([added.lines.length, added.lines[0], added.lines[49], added.occurrences], [50, 5, 54, 60]);
});

test('a file the run\'s state needs that is deleted is answered as state-io before any page is read, with no lease and no write', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  unlinkSync(file(fx, 'plan-1.json'));
  unlinkSync(file(fx, 'page-0.json'));
  const before = snapshot(fx.vault);
  const answer = await step(fx);
  assert.deepEqual([answer.plan, answer.pages], [planOf('needs-repair', [{ kind: 'plan', index: 0, code: 'state-io' }], 0), []]);
  assert.deepEqual((await researchReport(fx.runKey, fx.options)).plan, answer.plan);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('checkDestinations does not read through an entry folder that is a link to a folder outside the vault', async t => {
  const { checkDestinations } = await candidateModule();
  const fx = await complete(t);
  mkdirSync(join(fx.root, 'outside-notes'));
  writeFileSync(join(fx.root, 'outside-notes', `${NOTE}.md`), EXPECTED[1].text);
  symlinkSync(join(fx.root, 'outside-notes'), join(fx.vault, 'notes'));
  const before = snapshot(fx.root);
  assert.equal(checkDestinations(fx.vault, saved(fx, 'candidate-1.json'), new Set()), 'destination-changed');
  assert.deepEqual(snapshot(fx.root), before);
});

test('a slot that holds a candidate takes no further proposal, whatever its plan result says, and the step answers state-io', async t => {
  const fx = await complete(t);
  store(fx, 'plan-result-1.json', { status: 'refused', items: [] });
  const before = snapshot(fx.folder);
  const next = proposal();
  next.notes[0].title = 'Reference result';
  const answer = await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge, result: next });
  assert.deepEqual(answer.result, { content: [{ type: 'text', text: 'refused: slot-closed' }], isError: true });
  assert.deepEqual(snapshot(fx.folder), before);
  assert.deepEqual((await step(fx)).plan, repairPlan('state-io'));
  // A complete result that names another candidate is no better.
  store(fx, 'plan-result-1.json', { status: 'complete', candidate: 'a'.repeat(64) });
  assert.deepEqual((await step(fx)).plan, repairPlan('state-io'));
});

// The quote check's result without the option is what `verify --quotes` prints: pinned here as written-out values.
test('the quote check without the identity option answers as before, and with it adds the source it searched, a source with no text included', async t => {
  const fx = await fixture(t, { recorded: false });
  const quotes = [{ n: 0, quote: QUOTE }, { n: 1, quote: 'A privateResearchMarker sentence absent from all the sources.' }];
  const plain = await checkQuotes(fx.vault, FIRST, quotes, { now: DAY });
  assert.deepEqual(plain, [
    { n: 0, found: true, foundIn: 'body', lines: [3], occurrences: 1, rowAdded: true, context: `# Stored source / ${QUOTE} / ${ADDED}` },
    { n: 1, found: false, reason: 'not on one line or over adjacent lines of the stored text' },
  ]);
  const identity = { sourceUrl: FIRST_URL, subjectVersion: null, bodySha256: sha256(FIRST_BODY) };
  const withSource = await checkQuotes(fx.vault, FIRST, quotes, { now: DAY, withSource: true });
  assert.deepEqual(withSource.map(result => result.source), [identity, identity]);
  await assert.rejects(checkQuotes(fx.vault, SECOND, quotes, { now: DAY }), /network access is off/);
  assert.deepEqual(await checkQuotes(fx.vault, SECOND, [quotes[0]], { now: DAY, withSource: true }), [
    { n: 0, found: false, reason: 'this source holds no stored text', source: { sourceUrl: SECOND_URL, subjectVersion: null, bodySha256: sha256(SECOND_BODY) } },
  ]);
});

// The source stage of a version-2 run reads a page's source, at each use, as a plain source.
const CAPTURED_URL = 'https://docs.example.org/fresh.html';
async function stoppedWithExcerpt(t) {
  const fx = await fixture(t, { pages: [page(CAPTURED_URL, 'Fresh guide', [{ claim: 'The reference supports this example.', quote: QUOTE }])] });
  await stopAt(fx, 'after-capture-write');
  const id = saved(fx, 'progress-0.json').captureIntent;
  makeExcerpt(fx, id);
  return { fx, id, path: sourcePath(fx, id), manifest: join(fx.vault, '.vault-manifest.json') };
}

const FAILED_SOURCE = { i: 0, quotesChecked: 0, quotesFound: 0, status: 'failed', code: 'error' };

test('a page that fails after its capture publishes the captured entry', async t => {
  const { fx, id, path, manifest } = await stoppedWithExcerpt(t);
  const excerpt = readFileSync(path);
  assert.deepEqual((await step(fx)).pages, [FAILED_SOURCE]);
  assert.deepEqual(saved(fx, 'page-0.json'), FAILED_SOURCE);
  assert.deepEqual(readFileSync(path), excerpt);
  const row = JSON.parse(readFileSync(manifest, 'utf8')).entries.find(row => row.id === id);
  assert.equal(row?.excerpt_of, '2025-11-30-a-longer-document');
});

test('a failed page keeps its row when the manifest cannot be written', async t => {
  const { fx, id, path, manifest } = await stoppedWithExcerpt(t);
  const previous = join(fx.root, 'previous-manifest.json');
  renameSync(manifest, previous);
  mkdirSync(manifest);
  const excerpt = readFileSync(path);
  const allowed = ['page-0.json', 'step-lease-1.json', 'step-release-1.json']
    .map(name => join('.research-tasks', fx.runKey, name));
  const files = () => snapshot(fx.vault).filter(([name]) => !allowed.includes(name));
  const before = files();
  const previousBytes = readFileSync(previous);
  const requests = [];
  const transport = {
    lookup: async () => { requests.push('lookup'); throw new Error('unexpected lookup'); },
    request: () => { requests.push('request'); throw new Error('unexpected request'); },
  };
  const access = await watchFs(t, ['renameSync'], async () => {
    assert.deepEqual((await step(fx, { transport })).pages, [FAILED_SOURCE]);
  });
  assert.equal(access.filter(([op, , dest]) => op === 'renameSync' && dest === manifest).length, 1);
  assert.deepEqual(saved(fx, 'page-0.json'), FAILED_SOURCE);
  assert.deepEqual(readFileSync(path), excerpt);
  assert.deepEqual(requests, []);
  assert.deepEqual(readdirSync(manifest), []);
  assert.deepEqual(files(), before);
  assert.deepEqual(readFileSync(previous), previousBytes);
  rmdirSync(manifest);
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'manifest', '--rebuild', '--vault', fx.vault],
    { cwd: fx.root, env: testEnv(), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, `status ${result.status}; signal ${result.signal}; stderr ${result.stderr}; error ${result.error}`);
  const row = JSON.parse(readFileSync(manifest, 'utf8')).entries.find(row => row.id === id);
  assert.equal(row?.excerpt_of, '2025-11-30-a-longer-document');
  assert.deepEqual(saved(fx, 'page-0.json'), FAILED_SOURCE);
});

test('a capture intent whose entry is no longer of type source fails the page with error, where version 1 goes on with it', async t => {
  const fx = await fixture(t, { pages: [page(CAPTURED_URL, 'Fresh guide', [{ claim: 'The reference supports this example.', quote: QUOTE }])] });
  await stopAt(fx, 'after-capture-write');
  const [captured] = readdirSync(join(fx.vault, 'sources')).filter(name => name.includes('fresh-guide'));
  const path = join(fx.vault, 'sources', captured);
  writeFileSync(path, readFileSync(path, 'utf8').replace('type: source\n', 'type: note\n'));
  const replaced = readFileSync(path);
  const answer = await step(fx);
  assert.deepEqual(answer.pages, [{ i: 0, quotesChecked: 0, quotesFound: 0, status: 'failed', code: 'error' }]);
  assert.deepEqual(readFileSync(path), replaced);
});

const WITH_CLAIMS = [page(FIRST_URL, 'First guide', [{ claim: 'The reference supports this example.', quote: QUOTE }]),
  page(SECOND_URL, 'Another guide', [{ claim: 'The second page says so.', quote: 'The second stored page says something of its own here.' }])];
const SECOND_WITH_TEXT = vault => put(vault, 'source', SECOND, { source_url: SECOND_URL, source_type: 'article', domain: ['systems-infrastructure'], topics: ['dns'] },
  `# Second source\n\nThe second stored page says something of its own here.\n\n${CLUTTER}\n`);

test('a saved source replaced by an excerpt between the page writer\'s two writes fails the page with error and leaves its quotes file, which binds nothing', async t => {
  const fx = await fixture(t, { pages: WITH_CLAIMS, extra: SECOND_WITH_TEXT });
  // The second firing is the second page's: its quotes file is written and its row is not.
  await stopAt(fx, 'after-page-quotes-file', 2);
  assert.deepEqual([existsSync(file(fx, 'quotes-1.json')), existsSync(file(fx, 'page-1.json'))], [true, false]);
  makeExcerpt(fx, SECOND);
  const excerpt = readFileSync(sourcePath(fx, SECOND));
  const answer = await step(fx);
  assert.deepEqual(answer.pages[1], { i: 1, quotesChecked: 0, quotesFound: 0, status: 'failed', code: 'error' });
  assert.deepEqual(readFileSync(sourcePath(fx, SECOND)), excerpt);
  const result = proposal();
  result.claims.push({ n: 1, verdict: 'dropped', reason: 'not-found' });
  await handIn(fx, result);
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  const { binding } = saved(fx, 'candidate-1.json');
  assert.deepEqual(Object.keys(binding.files), ['page-0.json', 'page-1.json', 'proposal-1.json', 'quotes-0.json', 'slot-1.json']);
  assert.deepEqual(binding.sources.map(source => source.id), [FIRST]);
  const before = snapshot(fx.folder).filter(([name]) => name !== 'quotes-1.json');
  rewrite(fx, 'quotes-1.json', quotes => { quotes[0].context = 'Edited afterwards.'; });
  assert.deepEqual((await step(fx)).plan, planOf('complete'));
  assert.deepEqual(snapshot(fx.folder).filter(([name]) => name !== 'quotes-1.json'), before);
});

test('an earlier page\'s source replaced by an excerpt is not compared with: the later page is captured on its own', async t => {
  const mirror = 'https://learn.example.org/guide.html';
  const fx = await fixture(t, { pages: [WITH_CLAIMS[0], page(mirror, 'Mirror guide', [{ claim: 'The mirror says the same.', quote: QUOTE }])] });
  // Stopped after the first page's row is written and before the second page is compared with the first's source.
  await assert.rejects(step(fx, { event: () => { if (existsSync(file(fx, 'page-0.json'))) throw STOP; } }), error => error === STOP);
  assert.equal(existsSync(file(fx, 'page-1.json')), false);
  makeExcerpt(fx, FIRST);
  const excerpt = readFileSync(sourcePath(fx, FIRST));
  const answer = await step(fx);
  assert.deepEqual([answer.pages[1].status, answer.pages[1].quotesFound], ['captured', 0]);
  assert.deepEqual(readFileSync(sourcePath(fx, FIRST)), excerpt);
});

// Path checks: the real layout is built, and the outside location is compared before and after.
test('a candidate file that is a link is state-io, and the file it leads to is not changed', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  const outside = join(fx.root, 'outside-candidate.json');
  renameSync(file(fx, 'candidate-1.json'), outside);
  symlinkSync(outside, file(fx, 'candidate-1.json'));
  const before = snapshot(fx.root);
  assert.deepEqual((await step(fx)).plan, planOf('needs-repair', [{ kind: 'plan', index: 0, code: 'state-io' }], 0));
  assert.deepEqual(snapshot(fx.root), before);
});

test('a run folder that is a link is refused, and the folder it leads to is not changed', async t => {
  const fx = await stoppedAt(t, 'after-candidate');
  const outside = join(fx.root, 'outside-run');
  renameSync(fx.folder, outside);
  symlinkSync(outside, fx.folder);
  const before = snapshot(fx.root);
  let answer;
  try { answer = await step(fx); } catch (error) { answer = { thrown: error.message }; }
  assert.ok(answer.refusal !== undefined || answer.thrown !== undefined, 'the step does not go on');
  assert.deepEqual(snapshot(fx.root), before);
});

for (const [what, build] of [
  ['a destination folder that is a link to a folder outside the vault', fx => {
    mkdirSync(join(fx.root, 'outside-notes'));
    symlinkSync(join(fx.root, 'outside-notes'), join(fx.vault, 'notes'));
  }],
  ['a destination file that is a link to a file outside the vault with the planned bytes', fx => {
    mkdirSync(join(fx.vault, 'notes'));
    writeFileSync(join(fx.root, 'outside-note.md'), EXPECTED[1].text);
    symlinkSync(join(fx.root, 'outside-note.md'), join(fx.vault, EXPECTED[1].path));
  }],
]) {
  test(`${what} refuses the plan with id-taken, and the outside location is not changed`, async t => {
    const fx = await withSources(t);
    await handIn(fx);
    build(fx);
    const outside = () => snapshot(fx.root).filter(([name]) => name.startsWith('outside-'));
    const before = outside();
    const answer = await step(fx);
    assert.equal(answer.plan.status, 'refused');
    assert.ok(answer.plan.items.every(item => item.code === 'id-taken') && answer.plan.items.length > 0);
    assert.equal(existsSync(file(fx, 'candidate-1.json')), false);
    assert.deepEqual(outside(), before);
    unlinkSync(join(fx.vault, what.includes('folder') ? 'notes' : EXPECTED[1].path));
  });
}

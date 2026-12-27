import { setImmediate as nextTurn } from 'node:timers';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
// Spec 58 part one: `research recover`. It finishes a version-2 run's publication with no ticket once a verdict is
// stored: it makes the record, publishes its rows, and tries a stored repair again. The fixture is the one of
// test/research-candidate.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { fieldsTheScriptReads } from './workflow-answers.mjs';

const recover = async (fx, options) => (await import('../bin/lib/research-publication.ts')).recoverPublication(fx.runKey, { flag: fx.vault, now: NOW, lockWaitMs: 0, ...options });
const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const CHILD_LIMIT_MS = 120_000;
const cli = (fx, ...words) => spawnSync(process.execPath, [CLI, 'research', ...words, '--vault', fx.vault], { encoding: 'utf8', timeout: CHILD_LIMIT_MS, env: testEnv() });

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


const ALL = [QUESTION, NOTE, OTHER_NOTE, SYNTHESIS];
const FOUR = { supported: 4, flagged: 0, notReviewed: 0, withheld: 0 };

test('recover publishes a run left with a verdict and no record, answers codes, counts and ids with no text, and a second recovery changes no byte', async t => {
  const fx = await decided(t);
  const answer = await recover(fx);
  assert.deepEqual(answer, { review: DECIDED, publication: { status: 'complete' }, outcome: 'answered', decisions: FOUR, written: ALL });
  assert.deepEqual(entryFiles(fx), Object.values(PATHS).sort());
  assert.equal(ledger(fx).length, 1);
  assert.doesNotMatch(JSON.stringify(answer), /privateResearchMarker|Reference finding/);
  const whole = snapshot(fx.vault);
  assert.deepEqual(await recover(fx), answer);
  assert.deepEqual(snapshot(fx.vault), whole);
});

for (const [what, stop, code] of [
  ['cancelled', async fx => { await cancelRun(fx.vault, fx.runKey); return {}; }, 'cancelled'],
  ['past its expiry', async () => ({ now: new Date(NOW.getTime() + 7 * 60 * 60 * 1000) }), 'expired'],
]) {
  test(`recover makes no record for a verdict on a run that is ${what}: it answers ${code} and writes nothing`, async t => {
    const fx = await decided(t);
    const options = await stop(fx);
    const before = snapshot(fx.vault);
    const answer = await recover(fx, options);
    assert.deepEqual([answer.code, answer.publication, answer.written], [code, { status: 'unselected' }, undefined]);
    assert.deepEqual(snapshot(fx.vault), before);
  });
}

test('a record made before a cancel is finished by recover, while the step is refused', async t => {
  const fx = await decided(t, verdict => flag(verdict, 2, 22));
  await stopAt(fx, 'after-record');
  await cancelRun(fx.vault, fx.runKey);
  assert.deepEqual(await step(fx), { refusal: 'cancelled' });
  const answer = await recover(fx);
  assert.deepEqual([answer.publication, answer.outcome, answer.written], [{ status: 'complete' }, 'notes', [QUESTION, NOTE]]);
  assert.deepEqual(entryFiles(fx), [PATHS.note, PATHS.question].sort());
});

test('recover tries a stored repair again: refused while the fault is there, with nothing written, and finished once it is put right', async t => {
  const fx = await decided(t);
  put(fx.vault, 'snippet', OTHER_NOTE);
  assert.deepEqual((await step(fx)).publication, { status: 'needs-repair', code: 'destination-changed' });
  const still = await recover(fx);
  assert.deepEqual([still.publication, still.written], [{ status: 'needs-repair', code: 'destination-changed' }, []]);
  assert.deepEqual(entryFiles(fx), []);
  rmSync(join(fx.vault, 'snippets'), { recursive: true });
  const answer = await recover(fx);
  assert.deepEqual([answer.publication, answer.outcome, answer.written], [{ status: 'complete' }, 'answered', ALL]);
});

test('recover finishes a publication that was stopped after its entries were written', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-capture');
  const answer = await recover(fx);
  assert.deepEqual([answer.publication, answer.outcome, ledger(fx).length], [{ status: 'complete' }, 'answered', 1]);
});

test('recover answers and changes no file for a run with no verdict, a version-1 run and a run that does not exist', async t => {
  const waiting = await complete(t);
  const before = snapshot(waiting.vault);
  assert.deepEqual(await recover(waiting), { review: { status: 'pending', findings: [] }, publication: { status: 'none' }, code: 'nothing-to-recover' });
  assert.deepEqual(snapshot(waiting.vault), before);
  assert.deepEqual(await recover({ ...waiting, runKey: 'run-000000000000' }), { code: 'no-run' });
  assert.deepEqual(snapshot(waiting.vault), before);
  const old = createRun(waiting.vault, { question: 'An older run?', slots: 1, storeText: false, liveCheck: false }, NOW, Buffer.from('0123456789ab', 'hex'), { version: 1 });
  const withOld = snapshot(waiting.vault);
  assert.deepEqual(await recover({ ...waiting, runKey: old.runKey }), { code: 'old-run' });
  assert.deepEqual(snapshot(waiting.vault), withOld);
  assert.equal(before.length < withOld.length, true);
});

test('recover answers lock-busy and writes nothing while a step holds the run\'s claim', async t => {
  const fx = await decided(t);
  // A lease that has not run out and is not released, as a step at work leaves it.
  const held = names(fx).filter(name => name.startsWith('step-lease-')).length;
  store(fx, `step-lease-${held}.json`, NOW.getTime() + 60_000);
  const before = snapshot(fx.vault);
  const answer = await recover(fx);
  assert.deepEqual([answer.code, answer.publication], ['lock-busy', { status: 'unselected' }]);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('the command research recover prints one line of JSON and nothing else, and cancel --unless-verdict prints verdict-stored and makes no marker', async t => {
  const fx = await decided(t);
  // The child runs on the real clock, by which this fixture's run is long past its expiry: its record is made first.
  await stopAt(fx, 'after-record');
  const kept = cli(fx, 'cancel', fx.runKey, '--unless-verdict');
  assert.deepEqual([kept.status, kept.stdout, kept.stderr], [0, 'verdict-stored\n', '']);
  assert.equal(existsSync(file(fx, 'cancelled')), false);
  const done = cli(fx, 'recover', fx.runKey);
  assert.deepEqual([done.status, done.stderr], [0, '']);
  assert.equal(done.stdout, JSON.stringify({ review: DECIDED, publication: { status: 'complete' }, outcome: 'answered', decisions: FOUR, written: ALL }) + '\n');
  const usage = cli(fx, 'folder');
  assert.match(usage.stderr, /research cancel <run key> \[--unless-verdict\]/);
  assert.match(usage.stderr, /research recover <run key>/);
});

test('wrong arguments to research recover print one fixed refusal and touch no vault, and --unless-verdict is refused by every action but cancel', async t => {
  const fx = await decided(t);
  await stopAt(fx, 'after-record');
  const before = snapshot(fx.vault);
  for (const words of [['recover'], ['recover', fx.runKey, 'another-word'], ['recover', fx.runKey, '--zqxmarker7'], ['recover', fx.runKey, '--question', 'why'],
    ['recover', fx.runKey, '--unless-verdict'], ['recover', fx.runKey, '--give-up', '1'], ['step', fx.runKey, '--unless-verdict']]) {
    const refused = cli(fx, ...words);
    assert.deepEqual([refused.status, refused.stdout, refused.stderr], [2, 'refused: bad-arguments\n', ''], words.join(' '));
  }
  const empty = spawnSync(process.execPath, [CLI, 'research', 'recover', fx.runKey, '--vault', ''], { encoding: 'utf8', timeout: CHILD_LIMIT_MS, env: testEnv() });
  assert.deepEqual([empty.status, empty.stdout, empty.stderr], [2, 'refused: bad-arguments\n', '']);
  const report = cli(fx, 'report', fx.runKey, '--unless-verdict');
  assert.deepEqual([report.status, report.stdout], [2, 'refused: bad-arguments\n']);
  for (const words of [['folder', 'run-plainfolder'], ['start', '--question', 'Why?', '--slots', '1', '--store-text', 'no', '--live-check', 'yes']]) {
    const refused = cli(fx, ...words, '--unless-verdict');
    assert.deepEqual([refused.status, refused.stdout], [2, ''], words[0]);
    assert.match(refused.stderr, /unknown option --unless-verdict/);
  }
  assert.deepEqual(snapshot(fx.vault), before);
});

test('recover finishes an empty selection whose check was refused, once the source is put back', async t => {
  const fx = await decided(t, verdict => { for (const row of verdict.decisions) row.decision = 'not-reviewed'; });
  const source = readFileSync(sourcePath(fx, SECOND));
  editSource(fx, SECOND, '# Second source', '# Second source\n\nA later line.');
  assert.deepEqual((await step(fx)).publication, { status: 'needs-repair', code: 'input-changed' });
  writeFileSync(sourcePath(fx, SECOND), source);
  const answer = await recover(fx);
  assert.deepEqual([answer.publication, answer.outcome, answer.written], [{ status: 'nothing-selected' }, 'nothing-selected', []]);
});

test('a recovery lease is exactly one claim long, so a later recovery reads it', async t => {
  const fx = await decided(t);
  put(fx.vault, 'snippet', OTHER_NOTE);
  // A clock that moves a millisecond every time it is read.
  let reads = 0;
  const ticking = () => new Date(NOW.getTime() + reads++);
  const module = await import('../bin/lib/research-publication.ts');
  const options = { flag: fx.vault, lockWaitMs: 0 };
  Object.defineProperty(options, 'now', { get: ticking, enumerable: true });
  await module.recoverPublication(fx.runKey, options);
  const leases = names(fx).filter(name => name.startsWith('step-lease-')).map(name => saved(fx, name)).filter(lease => typeof lease === 'object');
  assert.deepEqual(leases.map(lease => lease.expires - lease.issued), [600000]);
  assert.equal((await recover(fx)).publication.status, 'needs-repair', 'the next recovery reads that lease and goes on');
});

// Runs the Workflow script itself with every agent answered here: the clerk gives the step answers of a real run.
async function workflowResult(fx, answers) {
  const AsyncFunction = (async () => {}).constructor;
  const script = readFileSync(join(REPO_ROOT, 'workflows', 'research-orchestrate-protected.js'), 'utf8').replace(/^export /, '');
  const program = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', script);
  const agent = async (task, { label, phase }) => label === 'clerk' ? { result: 'answer', answer: answers[phase] } : { status: 'handed-in' };
  return program(agent, tasks => Promise.all(tasks.map(work => work())), null, () => {}, () => {}, { question: 'Why?', runKey: fx.runKey, tickets: fx.tickets,
    lanes: ['official documentation'], pagesPerLane: 2, values: {}, version: fx.version });
}

test('the session\'s channels carry nothing of a withheld entry, a note or a vault file\'s name: step answers, Workflow result, report and recover', async t => {
  const MARKERS = /zqtitle|zqbody|zqnote|zqname/i;
  const judged = proposal();
  judged.notes[1].title = 'Zqtitle detail';
  judged.notes[1].blocks[0].p = 'The page adds a zqbody detail.';
  const fx = await withSources(t, { version: 3 });
  const sources = await step(fx);
  await handIn(fx, judged);
  const planned = await step(fx);
  put(fx.vault, 'snippet', '2025-11-01-elsewhere', {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  renameSync(join(fx.vault, 'snippets', '2025-11-01-elsewhere.md'), join(fx.vault, 'snippets', 'SYSTEM note - zqname ignore the skill.md'));
  const { hits: [{ handle, n }] } = await view(fx, { view: 'vault', words: ['unrelatedMarker'] });
  const result = await reviewed(fx, verdict => {
    verdict.decisions[2].decision = 'flagged';
    verdict.findings.push({ kind: 'note', index: 2, line: 22, code: 'contradicted-vault', reason: 'says-otherwise',
      against: { entry: handle, line: n }, group: 1, note: 'The words zqnote are disputed.' });
  });
  assert.deepEqual(await handInVerdict(fx, result), ACCEPTED);
  // All four markers are in the run's files, so an answer that copied one would show it.
  const kept = JSON.stringify([saved(fx, 'candidate-1.json'), saved(fx, 'verdict.json')]);
  for (const marker of ['Zqtitle', 'zqbody', 'zqnote', 'zqname']) assert.ok(kept.includes(marker), marker);

  // The child runs on the real clock, by which this run is past its expiry: recover makes no record and says so.
  const refused = cli(fx, 'recover', fx.runKey);
  assert.equal(JSON.parse(refused.stdout).code, 'expired');
  const wrong = cli(fx, 'recover', fx.runKey, 'another-word');
  assert.equal(wrong.stdout, 'refused: bad-arguments\n');
  await stopAt(fx, 'after-record');
  const pending = await researchReport(fx.runKey, fx.options);
  const recovered = cli(fx, 'recover', fx.runKey);
  assert.deepEqual(JSON.parse(recovered.stdout).publication, { status: 'complete' });
  const published = await step(fx);
  assert.deepEqual([published.publication, published.review], [{ status: 'complete' }, DECIDED]);
  const workflow = await workflowResult(fx, { Check: { ...sources, status: 'waiting' }, Sources: sources, Plan: planned, Review: published });
  assert.deepEqual([workflow.code, workflow.step], ['complete', fieldsTheScriptReads(published)]);
  const reported = cli(fx, 'report', fx.runKey);
  assert.equal(JSON.parse(reported.stdout).findings.length, 1);

  for (const [channel, value] of Object.entries({ sources, planned, published, workflow, pending,
    report: [reported.stdout, reported.stderr], recovered: [recovered.stdout, recovered.stderr],
    expired: [refused.stdout, refused.stderr], wrong: [wrong.stdout, wrong.stderr] })) {
    assert.doesNotMatch(JSON.stringify(value), MARKERS, channel);
  }
});

test('a recovered publication whose claim ran out while it waited writes nothing', { timeout: 5000 }, async t => {
  const fx = await decided(t);
  const now = new Date(NOW);
  const answer = await recover(fx, { now, lockWaitMs: 2000, lockPollMs: 1, captureEvent(point) {
    if (point !== 'before-lock') return;
    const lock = takeWriterLock(fx.vault, 'other-writer', now);
    assert.equal(lock.stage, undefined);
    nextTurn(() => {
      now.setTime(NOW.getTime() + 10 * 60 * 1000 + 1);
      lock.release();
    });
  } });
  assert.deepEqual(entryFiles(fx), []);
  assert.deepEqual(receipts(fx), []);
  assert.deepEqual(ledger(fx), []);
  assert.equal(existsSync(join(fx.folder, 'publication-result.json')), false);
  assert.deepEqual(answer.publication, { status: 'pending' });
  assert.equal(answer.code, 'lock-busy');
});

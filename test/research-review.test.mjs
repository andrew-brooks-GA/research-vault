import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync, cpSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join, relative } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { captureExcerpt } from '../bin/lib/excerpt-capture.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { cutParts } from '../bin/lib/gate-parts.ts';
import { planRound, prepareRound } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const URL = 'https://docs.example.org/facts.html';
const MARKER = 'privateResearchReviewMarker';
const QUOTE = 'The reference page confirms the recorded example.';
const SOURCE_ONLY = 'unquotedPrivatePageSentence';
const PAGE_TEXT = [QUOTE, MARKER, SOURCE_ONLY, 'A reference with enough stored text for quote verification. '.repeat(5)];
const PASS = { verdict: 'pass', findings: [] };
const FINDING = { kind: 'note', index: 1, line: 1, code: 'unsupported' };
const FAIL = { verdict: 'fail', findings: [FINDING] };
const ACCEPTED = 'accepted: hand_in';
const LEDGER = '.research-vault-ledger.jsonl';
const RUN_REVIEWER = join(REPO_ROOT, 'agents/run-reviewer.md');
const EXISTING_REVIEWER = join(REPO_ROOT, 'agents/claims-reviewer.md');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

const choices = { question: 'What does the reference establish?', slots: 1, storeText: true, liveCheck: false };
const page = { url: URL, title: 'Evidence reference', summary: MARKER, domain: 'software-engineering', topics: 'http',
  authorityTier: 'primary', authorityBasis: 'official-docs', claims: [{ claim: MARKER, quote: QUOTE }] };
const paragraph = (p = `${MARKER} describes a supported result.`) => ({ p, refs: ['c0'] });
const proposal = () => ({
  claims: [{ n: 0, verdict: 'verified' }], added: [],
  questions: [{ title: 'Open issue', question: `${MARKER} needs further checking?`, blocks: [] }],
  notes: [
    { title: 'Listed finding', summary: MARKER, confidence: 'high', blocks: [paragraph(), { quote: 'c0' }] },
    { title: 'Unlisted finding', summary: MARKER, confidence: 'medium', blocks: [paragraph('UnlistedNoteBody')] },
  ],
  synthesis: { title: 'Overall finding', summary: MARKER, confidence: 'high', basis: 'interpretive',
    notes: [0], questions: [0], answer: [paragraph()], evidence: [], recommendation: [] },
});

const fixtureTransport = (body = Buffer.from(PAGE_TEXT.map(line => `<p>${line}</p>`).join(''))) => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  request(_options, respond) {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      respond(response);
      response.emit('data', body);
      response.emit('end');
    });
    return request;
  },
});
const transport = fixtureTransport();

function start(vault, now = new Date()) {
  // These tests pin the write-first flow: a version-1 run.
  const issued = createRun(vault, choices, now, undefined, { version: 1 });
  const day = now.toISOString().slice(0, 10);
  const ids = { source: day + '-evidence-reference', question: day + '-open-issue',
    note: day + '-listed-finding', unlisted: day + '-unlisted-finding', synthesis: day + '-overall-finding' };
  const paths = {
    question: join(vault, 'questions', ids.question + '.md'), note: join(vault, 'notes', ids.note + '.md'),
    unlisted: join(vault, 'notes', ids.unlisted + '.md'), synthesis: join(vault, 'synthesis', ids.synthesis + '.md'),
  };
  return { ...issued, now, vault, ids, paths, folder: join(vault, '.research-tasks', issued.runKey), ledger: join(vault, LEDGER),
    options: { flag: vault, transport, lockWaitMs: 0, env: testEnv({ RESEARCH_VAULT_PATH: vault }) } };
}

function fixture(t, now) {
  const root = realpathSync(tmpVault('rv-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  return { ...start(vault, now), root };
}

async function desk(fx, name, args, options = {}) {
  const reply = await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { ...fx.options, ...options });
  return reply.result?.content[0].text ?? reply.error?.message;
}

const handIn = (fx, result = PASS, ticket = fx.tickets.reviewer, options) => desk(fx, 'hand_in', { ticket, result }, options);
const evidence = (fx, args, ticket = fx.tickets.reviewer, options) => desk(fx, 'read_evidence', { ticket, ...args }, options);
const step = (fx, options) => runResearchStep(fx.tickets.step, [], { ...fx.options, ...options });
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

async function sources(fx) {
  assert.equal(await handIn(fx, { pages: [page] }, fx.tickets.readers[0]), ACCEPTED);
  const reply = await step(fx);
  assert.equal(reply.counts.quotesFound, 1);
}

async function plan(fx, result = proposal()) {
  await sources(fx);
  assert.equal(await handIn(fx, result, fx.tickets.judge), ACCEPTED);
  assert.equal((await step(fx)).plan.status, 'complete');
  return fx;
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    return [name, stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? null : readFileSync(path)];
  });
}

async function refuses(fx, action, reason) {
  const before = snapshot(fx.root ?? fx.vault);
  assert.equal(await action(), 'refused: ' + reason);
  assert.deepEqual(snapshot(fx.root ?? fx.vault), before);
}

function command(fx, args, input, launcher = CLI) {
  const child = spawnSync(process.execPath, [launcher, ...args], { cwd: fx.root ?? fx.vault, input, timeout: 10000,
    env: testEnv({ RESEARCH_VAULT_PATH: fx.vault }), encoding: 'utf8', maxBuffer: 1024 * 1024 });
  assert.ifError(child.error);
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

const report = (fx, key = fx.runKey, extra = []) => command(fx, ['research', 'report', key, ...extra]);
function reportJson(fx, extra) {
  const reply = report(fx, fx.runKey, extra);
  assert.equal(reply.status, 0, reply.stderr);
  assert.equal(reply.stderr, '');
  const value = JSON.parse(reply.stdout);
  assert.equal(reply.stdout, JSON.stringify(value) + '\n');
  return value;
}

const boundCommand = { timeout: 20000 };

test('research start prints a reviewer ticket with the v role', boundCommand, t => {
  const fx = fixture(t);
  const { status, stdout } = command(fx, ['research', 'start', '--question', choices.question,
    '--slots', '1', '--store-text', 'no', '--live-check', 'no']);
  assert.equal(status, 0);
  const { runKey, tickets } = JSON.parse(stdout);
  assert.match(tickets.reviewer, new RegExp(`^${runKey}\\.v\\.[A-Za-z0-9_-]{43}$`));
});

test('the run record stores the reviewer ticket hash', t => {
  const fx = fixture(t);
  const file = join(fx.folder, 'run.json');
  const text = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(text).reviewer, { ticketSha256: sha(fx.tickets.reviewer) });
  assert.ok(!text.includes(fx.tickets.reviewer));
});

test('a run record without its reviewer hash is invalid', async t => {
  const fx = fixture(t);
  const path = join(fx.folder, 'run.json');
  const old = readJson(path);
  delete old.reviewer;
  writeFileSync(path, JSON.stringify(old));
  await refuses(fx, () => desk(fx, 'run_step', { ticket: fx.tickets.step }), 'bad-ticket');
});

test('a forged reviewer secret is refused', async t => {
  const fx = fixture(t);
  const ticket = fx.tickets.reviewer.slice(0, -1) + (fx.tickets.reviewer.endsWith('A') ? 'B' : 'A');
  await refuses(fx, () => handIn(fx, PASS, ticket), 'bad-ticket');
});

test('the reviewer ticket is refused on run_step', async t => {
  const fx = fixture(t);
  await refuses(fx, () => desk(fx, 'run_step', { ticket: fx.tickets.reviewer }), 'wrong-tool');
});

for (const [role, result] of [['reader', { pages: [page] }], ['judge', proposal()]]) {
  test(`the reviewer ticket refuses a ${role} hand-in`, async t => {
    const fx = await plan(fixture(t));
    await refuses(fx, () => handIn(fx, result), 'bad-verdict unknown-field');
  });
}

const NEW_VIEWS = [{ view: 'draft' }, { view: 'vault', words: [MARKER] }, { view: 'entry', handle: 'e1' }];
const tickets = {
  reader: fx => fx.tickets.readers[0],
  judge: fx => fx.tickets.judge,
  step: fx => fx.tickets.step,
};

for (const [role, ticket] of Object.entries(tickets)) {
  for (const args of NEW_VIEWS) {
    if (role === 'judge' && args.view === 'draft') continue;
    test(`the ${role} ticket is refused for the ${args.view} view`, async t => {
      const fx = await plan(fixture(t));
      if (args.view === 'entry') {
        other(fx);
        assert.equal(JSON.parse(await vaultView(fx)).hits[0].handle, args.handle);
      }
      await refuses(fx, () => evidence(fx, args, ticket(fx)), role === 'judge' ? 'bad-arguments' : 'wrong-tool');
    });
  }
  test(`the ${role} ticket is refused for a verdict`, async t => {
    const fx = await plan(fixture(t));
    const reason = { reader: 'bad-result unknown-field', judge: 'bad-proposal unknown-field', step: 'wrong-tool' }[role];
    await refuses(fx, () => handIn(fx, PASS, ticket(fx)), reason);
  });
}

test('the judge ticket is refused for the draft view', async t => {
  const fx = await plan(fixture(t));
  await refuses(fx, () => evidence(fx, { view: 'draft' }, fx.tickets.judge), 'bad-arguments');
});

const reviewActions = [
  ['read_evidence', (fx, options) => evidence(fx, { view: 'list' }, fx.tickets.reviewer, options)],
  ['hand_in', (fx, options) => handIn(fx, PASS, fx.tickets.reviewer, options)],
];

for (const [tool, action] of reviewActions) {
  test(`reviewer ${tool} is not ready while a proposal awaits the plan`, async t => {
    const fx = fixture(t);
    await sources(fx);
    assert.equal(await handIn(fx, proposal(), fx.tickets.judge), ACCEPTED);
    await refuses(fx, () => action(fx), 'not-ready');
  });
  test(`reviewer ${tool} is refused after cancellation`, async t => {
    const fx = await plan(fixture(t));
    await cancelRun(fx.vault, fx.runKey);
    await refuses(fx, () => action(fx), 'cancelled');
  });
  test(`reviewer ${tool} is refused at expiry`, async t => {
    const fx = await plan(fixture(t));
    await refuses(fx, () => action(fx, { now: new Date(fx.expires) }), 'expired');
  });
}

for (const [tool, action] of [
  ...reviewActions,
  ...NEW_VIEWS.map(args => [`read_evidence ${args.view}`, fx => evidence(fx, args)]),
]) {
  for (const status of ['refused', 'needs-repair']) {
    test(`reviewer ${tool} is not ready after a ${status} plan`, async t => {
      const fx = fixture(t);
      await sources(fx);
      const result = proposal();
      if (status === 'refused') result.added = [{ page: 0, quote: 'This sentence does not occur in the page text.' }];
      assert.equal(await handIn(fx, result, fx.tickets.judge), ACCEPTED);
      if (status === 'needs-repair') rmSync(join(fx.vault, 'sources', fx.ids.source + '.md'));
      assert.equal((await step(fx)).plan.status, status);
      await refuses(fx, () => action(fx), 'not-ready');
    });
  }
}

for (const args of [{ view: 'page', page: 0 }, { view: 'text', page: 0 }, { view: 'search', words: [QUOTE] }]) {
  test(`the reviewer and judge get the same ${args.view} evidence`, async t => {
    const fx = await plan(fixture(t));
    const judge = await evidence(fx, args, fx.tickets.judge);
    assert.equal(JSON.parse(judge).view, args.view);
    assert.equal(await evidence(fx, args), judge);
  });
}

test('list includes sourceId only with the reviewer ticket', async t => {
  const fx = await plan(fixture(t));
  const args = { view: 'list' };
  const judge = JSON.parse(await evidence(fx, args, fx.tickets.judge));
  const reviewer = JSON.parse(await evidence(fx, args));
  assert.equal(reviewer.pages[0].sourceId, fx.ids.source);
  assert.equal(Object.hasOwn(judge.pages[0], 'sourceId'), false);
});

test('list gives the reviewer of a version-1 run the authorityBasis of a captured source', async t => {
  const fx = await plan(fixture(t));
  const [captured] = JSON.parse(await evidence(fx, { view: 'list' })).pages;
  assert.deepEqual([captured.status, captured.authorityBasis], ['captured', 'official-docs']);
});

function lines(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

test('draft lists one question, two notes and the synthesis in plan order', async t => {
  const fx = await plan(fixture(t));
  assert.deepEqual(JSON.parse(await evidence(fx, { view: 'draft' })), { view: 'draft', entries: [
    { kind: 'question', index: 1, title: 'Open issue', lines: lines(fx.paths.question).length },
    { kind: 'note', index: 1, title: 'Listed finding', lines: lines(fx.paths.note).length },
    { kind: 'note', index: 2, title: 'Unlisted finding', lines: lines(fx.paths.unlisted).length },
    { kind: 'synthesis', index: 1, title: 'Overall finding', lines: lines(fx.paths.synthesis).length },
  ] });
});

test('draft lists and reads reused entries in plan order', async t => {
  const first = await plan(fixture(t));
  const fx = await plan(start(first.vault, first.now));
  assert.deepEqual(JSON.parse(await evidence(fx, { view: 'draft' })).entries, [
    { kind: 'question', index: 1, title: 'Open issue', lines: lines(fx.paths.question).length },
    { kind: 'note', index: 1, title: 'Listed finding', lines: lines(fx.paths.note).length },
    { kind: 'note', index: 2, title: 'Unlisted finding', lines: lines(fx.paths.unlisted).length },
    { kind: 'synthesis', index: 1, title: 'Overall finding', lines: lines(fx.paths.synthesis).length },
  ]);
  const args = { view: 'draft', kind: 'note', index: 2, from: 2, lines: 1 };
  const answer = JSON.parse(await evidence(fx, args));
  assert.deepEqual(answer.lines, [{ n: 2, text: lines(fx.paths.unlisted)[1] }]);
  appendFileSync(fx.paths.unlisted, '\nEdited after the reused receipt.\n');
  await refuses(fx, () => evidence(fx, args), 'changed');
});

test('a verdict can name lines in reused notes and synthesis', async t => {
  const first = await plan(fixture(t));
  const fx = await plan(start(first.vault, first.now));
  const findings = [{ ...FINDING, index: 2, line: 2 }, { ...FINDING, kind: 'synthesis', line: 2 }];
  assert.equal(await handIn(fx, { verdict: 'fail', findings }), ACCEPTED);
  assert.deepEqual((await step(fx)).review, { status: 'failed', findings });
});

test('draft reads selected numbered lines including frontmatter', async t => {
  const fx = await plan(fixture(t));
  const args = { view: 'draft', kind: 'note', index: 2, from: 2, lines: 3 };
  assert.deepEqual(JSON.parse(await evidence(fx, args)), { ...args,
    lines: lines(fx.paths.unlisted).slice(1, 4).map((text, i) => ({ n: i + 2, text })),
    next: 5, total: lines(fx.paths.unlisted).length });
});

test('draft returns a 4000-code-point code line whole', async t => {
  const code = 'print ' + '😀'.repeat(3994);
  const result = proposal();
  result.notes[0].blocks.push({ code, language: 'text' });
  const fx = await plan(fixture(t), result);
  const { lines: got } = JSON.parse(await evidence(fx, { view: 'draft', kind: 'note', index: 1 }));
  const line = got.find(row => row.text.startsWith('print '));
  assert.equal(line?.text, code);
  assert.equal(Object.hasOwn(line, 'cut'), false);
});

test('draft marks a modified file changed and leaves its text out of the list', async t => {
  const fx = await plan(fixture(t));
  appendFileSync(fx.paths.note, '\nNewDraftText\n');
  const raw = await evidence(fx, { view: 'draft' });
  assert.deepEqual(JSON.parse(raw).entries[1], { kind: 'note', index: 1, code: 'changed' });
  assert.ok(!raw.includes('NewDraftText'));
});

test('a request for numbered draft text refuses a changed file', async t => {
  const fx = await plan(fixture(t));
  appendFileSync(fx.paths.note, '\nNewDraftText\n');
  await refuses(fx, () => evidence(fx, { view: 'draft', kind: 'note', index: 1 }), 'changed');
});

test('a request for numbered draft text refuses an absent draft index', async t => {
  const fx = await plan(fixture(t));
  await refuses(fx, () => evidence(fx, { view: 'draft', kind: 'note', index: 3 }), 'bad-arguments');
});

const other = (fx, id = '2025-12-01-other-entry', extra = {}, body = `${MARKER} elsewhere\n`) =>
  put(fx.vault, 'note', id, { title: 'Other evidence', summary: 'Independent evidence', ...extra }, body);
const vaultView = (fx, words = [MARKER]) => evidence(fx, { view: 'vault', words });
const entryView = (fx, args = {}) => evidence(fx, { view: 'entry', handle: 'e1', ...args });

function addHiddenDraftLine(fx, from, to) {
  const raw = readFileSync(fx.paths.note, 'utf8').replace(from, to);
  writeFileSync(fx.paths.note, raw);
  const path = join(fx.folder, 'plan-result-1.json');
  const result = readJson(path);
  result.hashes.find(entry => entry.id === fx.ids.note).sha256 = sha(raw);
  writeFileSync(path, JSON.stringify(result));
}

test('the reviewer draft list cleans the title of a saved entry', async t => {
  const fx = await plan(fixture(t));
  addHiddenDraftLine(fx, 'title: Listed finding', 'title: Listed‮󠁉 finding');
  const { entries } = JSON.parse(await evidence(fx, { view: 'draft' }));
  assert.equal(entries.find(entry => entry.kind === 'note' && entry.index === 1).title, 'Listed finding');
});

test('the reviewer draft view cleans numbered lines of a saved entry', async t => {
  const fx = await plan(fixture(t));
  addHiddenDraftLine(fx, '# Listed finding', '# Listed‮󠁉 finding');
  const draft = JSON.parse(await evidence(fx, { view: 'draft', kind: 'note', index: 1 }));
  assert.equal(draft.lines.find(line => line.text.startsWith('# Listed')).text, '# Listed finding');
});

test('the reviewer vault view cleans the returned hit title and excerpt', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, { title: 'Other‮󠁉 evidence' }, `${MARKER} before‮󠁉after\n`);
  const [{ title, text }] = JSON.parse(await vaultView(fx)).hits;
  assert.deepEqual({ title, text }, { title: 'Other evidence', text: `${MARKER} beforeafter` });
});

test('the reviewer vault view shows an excerpt as an entry of its own, whose text says that the rest is left out', async t => {
  const fx = await plan(fixture(t));
  const whole = '2025-12-01-other-source';
  put(fx.vault, 'source', whole, { source_url: 'https://other.example.org/', source_type: 'docs' }, `# Whole\n\n${MARKER} stands here. ${'More of the same paragraph. '.repeat(10)}\n`);
  const cut = captureExcerpt(fx.vault, whole, [`${MARKER} stands here. More of the same`], { title: 'A cut of it', pluginRoot: REPO_ROOT });
  assert.ok('id' in cut, JSON.stringify(cut));
  const { hits } = JSON.parse(await vaultView(fx));
  assert.deepEqual(hits.map(({ title }) => title).sort(), ['2025-12-01-other-source', 'A cut of it']);
  const { handle } = hits.find(({ title }) => title === 'A cut of it');
  assert.ok(JSON.parse(await entryView(fx, { handle })).lines.some(({ text }) => text.startsWith('The rest of the document is left out.')));
});

test('the reviewer entry view cleans numbered lines of another entry', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, `${MARKER} before‮󠁉after\n`);
  const [{ handle }] = JSON.parse(await vaultView(fx)).hits;
  const entry = JSON.parse(await entryView(fx, { handle }));
  assert.equal(entry.lines.find(line => line.text.startsWith(MARKER)).text, `${MARKER} beforeafter`);
});

test('vault requires every search word across the title, summary and body without case sensitivity', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, { title: 'First Match', summary: 'Second Match' }, 'Third Match\n');
  other(fx, '2025-12-02-missing-term', { title: 'First Match', summary: 'Second Match' });
  const answer = JSON.parse(await vaultView(fx, ['FIRST', 'second', 'third']));
  assert.deepEqual(answer, { view: 'vault', hits: [{ handle: 'e1', type: 'note', title: 'First Match',
    n: lines(join(fx.vault, 'notes/2025-12-01-other-entry.md')).findIndex(line => line.includes('First Match')) + 1,
    text: 'title: First Match' }], more: false });
});

test('vault reports the title line when a folded summary matches across raw lines', async t => {
  const fx = await plan(fixture(t));
  const file = join(fx.vault, 'notes', other(fx, undefined, {}, 'Independent body.\n') + '.md');
  const raw = readFileSync(file, 'utf8').replace('summary: Independent evidence', 'summary: >-\n  folded\n  phrase');
  writeFileSync(file, raw);
  assert.deepEqual(JSON.parse(await vaultView(fx, ['folded phrase'])), {
    view: 'vault', hits: [{ handle: 'e1', type: 'note', title: 'Other evidence',
      n: raw.split('\n').indexOf('title: Other evidence') + 1, text: 'title: Other evidence' }], more: false,
  });
});

for (const [view, search] of [['vault', vaultView], ['entry', entryView]]) {
  test(`${view} reads an entry only once for metadata and text`, async t => {
    const fx = await plan(fixture(t));
    const file = join(fx.vault, 'notes', other(fx) + '.md');
    if (view === 'entry') assert.equal(JSON.parse(await vaultView(fx)).hits[0].handle, 'e1');
    const reads = t.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      assert.equal(JSON.parse(await search(fx)).view, view);
      assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
    } finally {
      reads.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
test('vault search excludes the run’s source and every created plan entry', async t => {
  const fx = await plan(fixture(t));
  other(fx);
  const { hits } = JSON.parse(await vaultView(fx));
  assert.deepEqual(hits.map(hit => hit.title), ['Other evidence']);
});

test('vault search excludes entries reused by the plan', async t => {
  const first = await plan(fixture(t));
  const fx = await plan(start(first.vault, first.now));
  assert.equal((await step(fx)).plan.reused, 4);
  other(fx);
  assert.deepEqual(JSON.parse(await vaultView(fx)).hits.map(hit => hit.title), ['Other evidence']);
});

test('vault keeps the handle assigned on the entry’s first hit', async t => {
  const fx = await plan(fixture(t));
  other(fx, '2025-12-02-second', { title: 'Entry seen first' });
  assert.equal(JSON.parse(await vaultView(fx)).hits[0].handle, 'e1');
  other(fx, '2025-12-01-first', { title: 'Entry seen second' });
  assert.deepEqual(JSON.parse(await vaultView(fx)).hits.map(hit => [hit.handle, hit.title]),
    [['e2', 'Entry seen second'], ['e1', 'Entry seen first']]);
});

test('entry reads numbered whole-file lines for a handle returned by vault', async t => {
  const fx = await plan(fixture(t));
  const id = other(fx);
  const [{ handle }] = JSON.parse(await vaultView(fx)).hits;
  const expected = lines(join(fx.vault, 'notes', id + '.md'));
  assert.deepEqual(JSON.parse(await entryView(fx, { handle, from: 1, lines: 2 })), { view: 'entry', handle, from: 1,
    lines: [{ n: 1, text: '---' }, { n: 2, text: expected[1] }], total: expected.length, next: 3 });
});

test('entry refuses a handle never returned by this run', async t => {
  const fx = await plan(fixture(t));
  other(fx);
  await refuses(fx, () => entryView(fx), 'bad-arguments');
});

test('entry refuses a handle that was only returned by another run', async t => {
  const first = await plan(fixture(t));
  const second = await plan(start(first.vault, first.now));
  other(first);
  const [{ handle }] = JSON.parse(await vaultView(first)).hits;
  await refuses(second, () => entryView(second, { handle }), 'bad-arguments');
});

for (const [key, value] of [['path', '/tmp/example.md'], ['id', '2025-12-01-other-entry'], ['unexpected', true]]) {
  test(`evidence refuses the unlisted ${key} key`, async t => {
    const fx = await plan(fixture(t));
    await refuses(fx, () => evidence(fx, { view: 'draft', [key]: value }), 'bad-arguments');
  });
}

test('vault skips malformed entries', async t => {
  const fx = await plan(fixture(t));
  other(fx);
  writeFileSync(join(fx.vault, 'notes/2025-12-01-malformed.md'), MARKER);
  assert.deepEqual(JSON.parse(await vaultView(fx)).hits.map(hit => hit.title), ['Other evidence']);
});

test('vault search follows neither a file link nor a folder link outside the vault', async t => {
  const fx = await plan(fixture(t));
  const outside = join(fx.root, 'outside');
  put(outside, 'note', '2025-12-01-outside', { title: 'Off-vault example' }, 'OffVaultSecret\n');
  put(outside, 'snippet', '2025-12-01-outside-snippet', { title: 'Off-vault snippet' }, 'OffVaultSecret\n');
  symlinkSync(join(outside, 'notes/2025-12-01-outside.md'), join(fx.vault, 'notes/2025-12-01-linked.md'));
  symlinkSync(join(outside, 'snippets'), join(fx.vault, 'snippets'), 'junction');
  const before = snapshot(outside);
  const raw = await vaultView(fx, ['OffVaultSecret']);
  assert.deepEqual(JSON.parse(raw).hits, []);
  assert.ok(!raw.includes('OffVaultSecret'));
  assert.deepEqual(snapshot(outside), before);
});

test('entry refuses a previously listed path replaced by an outside link', async t => {
  const fx = await plan(fixture(t));
  const id = other(fx);
  await vaultView(fx);
  const outside = join(fx.root, 'outside');
  put(outside, 'note', id, { title: 'Outside file' }, 'OutsideEntrySecret\n');
  const path = join(fx.vault, 'notes', id + '.md');
  rmSync(path);
  symlinkSync(join(outside, 'notes', id + '.md'), path);
  await refuses(fx, () => entryView(fx), 'bad-arguments');
});

test('reviewer evidence writes only inside its run folder', async t => {
  const fx = await plan(fixture(t));
  other(fx);
  const stable = () => snapshot(fx.root).filter(([name]) => !name.startsWith(relative(fx.root, fx.folder) + '/'));
  const before = stable();
  await evidence(fx, { view: 'draft' });
  await vaultView(fx);
  await entryView(fx);
  assert.deepEqual(stable(), before);
});

for (const [view, args] of [['draft', { view: 'draft', kind: 'note', index: 1 }], ['entry', { view: 'entry', handle: 'e1' }]]) {
  test(`${view} refuses a line limit above 200`, async t => {
    const fx = await plan(fixture(t));
    other(fx);
    await vaultView(fx);
    await refuses(fx, () => evidence(fx, { ...args, lines: 201 }), 'bad-arguments');
  });
}

test('entry returns at most 200 lines and gives the next line', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, `${MARKER}\n${'A short line\n'.repeat(250)}`);
  await vaultView(fx);
  const result = JSON.parse(await entryView(fx, { lines: 200 }));
  assert.equal(result.lines.length, 200);
  assert.equal(result.next, 201);
});

test('entry paginates at 48000 UTF-8 bytes before reaching the line limit', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, `${MARKER}\n${('😀'.repeat(2100) + '\n').repeat(25)}`);
  await vaultView(fx);
  const raw = await entryView(fx, { lines: 200 });
  const result = JSON.parse(raw);
  assert.ok(Buffer.byteLength(raw) <= 48000);
  assert.ok(result.next > 1 && result.next < result.total);
});

test('entry marks a numbered line cut after 9000 code points', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, MARKER + '😀'.repeat(9001 - MARKER.length) + '\n');
  await vaultView(fx);
  const { lines: got } = JSON.parse(await entryView(fx));
  const line = got.find(row => row.text.startsWith(MARKER));
  assert.equal(line?.text, MARKER + '😀'.repeat(9000 - MARKER.length));
  assert.equal(line.cut, true);
});

test('vault search stops at 30 hits and sets more', async t => {
  const fx = await plan(fixture(t));
  for (let i = 1; i <= 31; i++) other(fx, `2025-12-01-other-${i}`);
  const { hits, more } = JSON.parse(await vaultView(fx));
  assert.equal(hits.length, 30);
  assert.equal(more, true);
});

test('vault search cuts titles to 300 code points', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, { title: 'X'.repeat(350) });
  assert.equal(JSON.parse(await vaultView(fx)).hits[0].title, 'X'.repeat(300));
});

test('vault search cuts its matching line to 500 code points', async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, MARKER + '😀'.repeat(600));
  assert.equal([...JSON.parse(await vaultView(fx)).hits[0].text].length, 500);
});

test('vault search limits UTF-8 result bytes and issues handles only for emitted hits', async t => {
  const fx = await plan(fixture(t));
  for (let i = 1; i <= 30; i++) other(fx, `2025-12-01-other-${i}`, {}, MARKER + '😀'.repeat(500));
  const raw = await vaultView(fx);
  const { hits, more } = JSON.parse(raw);
  assert.ok(Buffer.byteLength(raw) <= 48000);
  assert.ok(hits.length > 0 && hits.length < 30);
  assert.equal(more, true);
  await refuses(fx, () => entryView(fx, { handle: 'e' + (hits.length + 1) }), 'bad-arguments');
});

for (const [label, words] of [['empty', []], ['nine words', Array(9).fill(MARKER)], ['overlong word', ['x'.repeat(65)]]]) {
  test(`vault search refuses ${label}`, async t => {
    const fx = await plan(fixture(t));
    await refuses(fx, () => vaultView(fx, words), 'bad-arguments');
  });
}

test('reviewer evidence refuses the 301st call', async t => {
  const fx = await plan(fixture(t));
  for (let i = 0; i < 300; i++) assert.equal(JSON.parse(await evidence(fx, { view: 'list' })).view, 'list');
  await refuses(fx, () => evidence(fx, { view: 'list' }), 'call-limit');
});

test('the 300-call reviewer budget counts draft, vault and entry', async t => {
  const fx = await plan(fixture(t));
  other(fx);
  for (let i = 0; i < 100; i++) {
    assert.equal(JSON.parse(await evidence(fx, { view: 'draft' })).view, 'draft');
    assert.equal(JSON.parse(await vaultView(fx)).view, 'vault');
    assert.equal(JSON.parse(await entryView(fx)).view, 'entry');
  }
  await refuses(fx, () => evidence(fx, { view: 'list' }), 'call-limit');
});

test('reviewer evidence calls leave the judge’s call budget available', async t => {
  const fx = await plan(fixture(t));
  assert.equal(JSON.parse(await evidence(fx, { view: 'list' })).view, 'list');
  assert.equal(JSON.parse(await evidence(fx, { view: 'list' }, fx.tickets.judge, { evidenceCallLimit: 1 })).view, 'list');
});

for (const [name, result, reason] of [
  ['oversized input wins over shape validation', { extra: 'x'.repeat(262144) }, 'too-large'],
  ['an unknown top-level field', { ...PASS, text: MARKER }, 'bad-verdict unknown-field'],
  ['an unknown finding field', { verdict: 'fail', findings: [{ ...FINDING, text: MARKER }] }, 'bad-verdict unknown-field'],
  ['a missing top-level field', { verdict: 'pass' }, 'bad-verdict missing-field'],
  ['a missing finding field', { verdict: 'fail', findings: [{ kind: 'note', index: 1, line: 1 }] }, 'bad-verdict missing-field'],
  ['a wrong-typed findings array', { verdict: 'pass', findings: {} }, 'bad-verdict wrong-type'],
  ['a wrong-typed finding line', { verdict: 'fail', findings: [{ ...FINDING, line: '1' }] }, 'bad-verdict wrong-type'],
  ['an invalid verdict value', { verdict: 'other', findings: [] }, 'bad-verdict invalid-value'],
  ['a free-text finding code', { verdict: 'fail', findings: [{ ...FINDING, code: MARKER }] }, 'bad-verdict invalid-value'],
  ['an unknown finding kind', { verdict: 'fail', findings: [{ ...FINDING, kind: 'source' }] }, 'bad-verdict invalid-value'],
  ['a pass with findings', { verdict: 'pass', findings: [FINDING] }, 'bad-verdict finding-count'],
  ['a fail without findings', { verdict: 'fail', findings: [] }, 'bad-verdict finding-count'],
  ['a fail with more than 50 findings', { verdict: 'fail', findings: Array(51).fill(FINDING) }, 'bad-verdict finding-count'],
  ['a finding naming index zero', { verdict: 'fail', findings: [{ ...FINDING, index: 0 }] }, 'bad-verdict bad-entry'],
  ['a finding naming no draft entry', { verdict: 'fail', findings: [{ ...FINDING, index: 3 }] }, 'bad-verdict bad-entry'],
  ['a finding naming line zero', { verdict: 'fail', findings: [{ ...FINDING, line: 0 }] }, 'bad-verdict bad-line'],
  ['a finding naming a line past EOF', { verdict: 'fail', findings: [{ ...FINDING, line: 10000 }] }, 'bad-verdict bad-line'],
]) {
  test(`verdict refuses ${name} without storing anything`, async t => {
    const fx = await plan(fixture(t));
    await refuses(fx, () => handIn(fx, result), reason);
  });
}

test('verdict accepts 50 findings and stores a hash of the canonical result', async t => {
  const fx = await plan(fixture(t));
  const result = { verdict: 'fail', findings: Array(50).fill(FINDING) };
  assert.equal(await handIn(fx, result), ACCEPTED);
  assert.deepEqual(readJson(join(fx.folder, 'review.json')), { kind: 'verdict', resultSha256: sha(JSON.stringify(result)), result });
});

test('verdict refuses a finding on the first line past EOF', async t => {
  const fx = await plan(fixture(t));
  const raw = readFileSync(fx.paths.note, 'utf8');
  assert.ok(raw.endsWith('\n'));
  const line = raw.split('\n').length;
  await refuses(fx, () => handIn(fx, { verdict: 'fail', findings: [{ ...FINDING, line }] }), 'bad-verdict bad-line');
});

test('the same verdict is accepted again without a write', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx, FAIL), ACCEPTED);
  const before = snapshot(fx.root);
  assert.equal(await handIn(fx, { findings: [{ code: 'unsupported', line: 1, index: 1, kind: 'note' }], verdict: 'fail' }), ACCEPTED);
  assert.deepEqual(snapshot(fx.root), before);
});

test('a different second verdict is refused without replacing the first', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  await refuses(fx, () => handIn(fx, FAIL), 'already-used');
});

test('a passing review writes one synthesis row that the gate accepts', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  assert.deepEqual((await step(fx)).review, { status: 'passed', findings: [] });
  assert.equal(teachGate.gateStatus(fx.vault, fx.paths.synthesis).verdict, 'PASS');
  const [row, ...rest] = rows(fx.ledger);
  assert.deepEqual(rest, []);
  assert.equal(row.sha256, sha(readFileSync(fx.paths.synthesis)));
  assert.equal(row.reviewer, sha(readFileSync(RUN_REVIEWER)));
  assert.equal(row.note, 'research run ' + fx.runKey);
  assert.equal(row.run, fx.runKey);
  assert.equal(row.file, 'synthesis/' + basename(fx.paths.synthesis));
});

async function reviewWithOpenComparison(t) {
  const fx = await plan(fixture(t));
  const parts = join(fx.root, 'parts');
  const draft = fx.paths.synthesis;
  const prepared = prepareRound(teachGate, fx.vault, draft, fx.vault, fx.now);
  const [{ round }] = cutParts(prepared, planRound(prepared, { attempt: 1, changed: true }));
  const units = round.reply.units.map(({ handle }) => ({ unit: handle, result: 'no-claims', claims: [] }));
  mkdirSync(parts);
  writeFileSync(join(parts, 'part-1-reply.md'), JSON.stringify({ round: round.reply.code, units,
    outside: [{ line: 1, finding: 'Compare the synthesis with the listed note.' }] }));
  const recorded = teachGate.record(fx.vault, draft, fx.vault, { replies: parts, extra: [] });
  assert.equal(recorded.status, 0, recorded.text);
  assert.equal(rows(fx.ledger)[0].findings[0].compare, true);
  return fx;
}

test('a passing hand-in needs repair while a synthesis comparison is open', async t => {
  const fx = await reviewWithOpenComparison(t);
  const draft = fx.paths.synthesis;
  assert.equal(await handIn(fx), ACCEPTED);
  const before = readFileSync(fx.ledger);
  const synthesis = readFileSync(draft);
  const answer = await step(fx);
  assert.deepEqual(answer.review, { status: 'needs-repair', code: 'open-comparison', findings: [] });
  assert.deepEqual(readFileSync(fx.ledger), before);
  assert.deepEqual(readFileSync(draft), synthesis);
  assert.equal(teachGate.gateStatus(fx.vault, draft).verdict, null);
});

test('a later step rechecks an open comparison and records the run PASS once it closes', async t => {
  const fx = await reviewWithOpenComparison(t);
  const draft = fx.paths.synthesis;
  assert.equal(await handIn(fx), ACCEPTED);
  const blocked = await step(fx);
  assert.deepEqual(blocked.review, { status: 'needs-repair', code: 'open-comparison', findings: [] });
  const review = join(fx.folder, 'review-result.json');
  const paths = [fx.ledger, draft, review];
  const before = paths.map(path => readFileSync(path));
  assert.deepEqual(await step(fx), blocked);
  assert.deepEqual(paths.map(path => readFileSync(path)), before);

  const [{ findings: [finding] }] = rows(fx.ledger);
  const prepared = prepareRound(teachGate, fx.vault, draft, fx.vault, fx.now);
  const round = planRound(prepared, { attempt: 2, changed: true });
  const units = round.reply.units.map(({ unit, handle }) => ({ unit: handle, result: 'no-claims',
    claims: unit === finding.unit ? [{ pin: finding.id, claim: 'The passages agree.', verdict: 'supported', evidence: [] }] : [] }));
  const recorded = teachGate.record(fx.vault, draft, fx.vault, { extra: [], expect: round.reviewHash,
    reply: Buffer.from(JSON.stringify({ round: round.reply.code, units, outside: [] })) });
  assert.equal(recorded.row?.verdict, 'PASS', recorded.text);
  assert.deepEqual((await step(fx)).review, { status: 'passed', findings: [] });
  const runRows = rows(fx.ledger).filter(row => row.run === fx.runKey);
  assert.deepEqual(runRows.map(row => row.verdict), ['PASS']);
  assert.equal((await step(fx)).review.status, 'passed');
  assert.deepEqual(rows(fx.ledger).filter(row => row.run === fx.runKey), runRows);
});

test('a gate record note naming the run cannot replace the run ledger row', boundCommand, async t => {
  const fx = await plan(fixture(t));
  writeFileSync(join(fx.vault, 'GATE-LOG.md'), '## research run ' + fx.runKey + '\n');
  const commandRow = command(fx, ['gate', 'record', fx.paths.synthesis, 'MERIT', 'research run ' + fx.runKey, '--manual']);
  assert.equal(commandRow.status, 0, commandRow.stderr);
  const [manual] = rows(fx.ledger);
  assert.equal(manual.run, undefined);
  assert.equal(manual.reviewer, sha(readFileSync(EXISTING_REVIEWER)));
  assert.equal(await handIn(fx), ACCEPTED);
  const answer = await step(fx);
  assert.deepEqual(answer.review, { status: 'passed', findings: [] });
  const [prior, own, ...rest] = rows(fx.ledger);
  assert.deepEqual(prior, manual);
  assert.deepEqual(rest, []);
  assert.deepEqual([own.run, own.reviewer, own.sha256, own.verdict],
    [fx.runKey, sha(readFileSync(RUN_REVIEWER)), manual.sha256, 'PASS']);
  const before = readFileSync(fx.ledger);
  assert.deepEqual(await step(fx), answer);
  assert.deepEqual(readFileSync(fx.ledger), before);
});

test('passing runs that reuse a synthesis each record their own ledger row', async t => {
  const first = await plan(fixture(t));
  const bytes = readFileSync(first.paths.synthesis);
  assert.equal(await handIn(first), ACCEPTED);
  assert.equal((await step(first)).review.status, 'passed');

  const second = await plan(start(first.vault, first.now));
  assert.equal((await step(second)).plan.reused, 4);
  assert.deepEqual(readFileSync(second.paths.synthesis), bytes);
  assert.equal(await handIn(second), ACCEPTED);
  assert.equal((await step(second)).review.status, 'passed');

  const file = 'synthesis/' + basename(first.paths.synthesis);
  assert.deepEqual(rows(first.ledger).map(row => [row.file, row.run]), [[file, first.runKey], [file, second.runKey]]);
  const before = readFileSync(first.ledger);
  for (const fx of [first, second]) {
    assert.equal((await step(fx)).review.status, 'passed');
    assert.deepEqual(readFileSync(first.ledger), before);
  }
});

test('a passing hand-in needs repair when the run reviewer is absent from the plugin', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const plugin = join(fx.root, 'plugin');
  mkdirSync(plugin);
  for (const folder of ['bin', 'schema']) cpSync(join(REPO_ROOT, folder), join(plugin, folder), { recursive: true });
  cpSync(join(REPO_ROOT, 'skills'), join(plugin, 'skills'), { recursive: true });
  copyFileSync(join(REPO_ROOT, 'package.json'), join(plugin, 'package.json'));
  mkdirSync(join(plugin, 'agents'));
  copyFileSync(EXISTING_REVIEWER, join(plugin, 'agents', 'claims-reviewer.md'));
  const reply = command(fx, ['research', 'step', fx.runKey], fx.tickets.step + '\n', join(plugin, 'bin/research-vault.mjs'));
  assert.equal(reply.status, 0, reply.stderr);
  assert.deepEqual(JSON.parse(reply.stdout).review, { status: 'needs-repair', code: 'reviewer-missing', findings: [] });
  assert.ok(!existsSync(fx.ledger));
});

test('a passing review uses the enclosing project ledger when the vault is bound', async t => {
  const fx = fixture(t);
  writeFileSync(join(fx.root, '.research-vault.json'), JSON.stringify({ vault: './vault', gates: { globs: [] } }));
  await plan(fx);
  assert.equal(await handIn(fx), ACCEPTED);
  assert.equal((await step(fx)).review.status, 'passed');
  assert.equal(teachGate.gateStatus(fx.root, fx.paths.synthesis).verdict, 'PASS');
  assert.equal(rows(join(fx.root, LEDGER)).length, 1);
  assert.ok(!existsSync(fx.ledger));
});

test('a finished review replays its answer without a claim or a write', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const answer = await step(fx);
  assert.equal(answer.review.status, 'passed');
  const before = snapshot(fx.root);
  assert.deepEqual(await step(fx, { event: () => assert.fail('replay took a claim') }), answer);
  assert.deepEqual(snapshot(fx.root), before);
  assert.equal(rows(fx.ledger).length, 1);
});

for (const [name, stored, handInResult, findings] of [
  ['input-changed', { status: 'needs-repair', code: 'input-changed' }, PASS, []],
  ['reviewer-missing', { status: 'needs-repair', code: 'reviewer-missing' }, PASS, []],
  ['failed', { status: 'failed' }, FAIL, [FINDING]],
  ['passed', { status: 'passed' }, PASS, []],
]) {
  test(`a stored ${name} review replays on the next step without a claim or write`, async t => {
    const fx = await plan(fixture(t));
    assert.equal(await handIn(fx, handInResult), ACCEPTED);
    // Resume from the saved state with a valid review hand-in.
    const result = join(fx.folder, 'review-result.json');
    writeFileSync(result, JSON.stringify(stored) + '\n');
    const before = snapshot(fx.root);
    const answer = await step(fx, { event: () => assert.fail('replay took a claim') });
    assert.deepEqual(answer.review, { ...stored, findings });
    assert.deepEqual(snapshot(fx.root), before);
  });
}

test('a retry after stopping between the passing row and the review result leaves one row', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  await assert.rejects(step(fx, { event(point) {
    if (point === 'after-review-row') throw new Error('stop after row');
  } }), /stop after row/);
  assert.equal(rows(fx.ledger).length, 1);
  assert.ok(!existsSync(join(fx.folder, 'review-result.json')));
  assert.deepEqual((await step(fx)).review, { status: 'passed', findings: [] });
  assert.equal(rows(fx.ledger).length, 1);
});

test('a failing review reports its findings and leaves the ledger absent', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx, FAIL), ACCEPTED);
  assert.deepEqual((await step(fx)).review, { status: 'failed', findings: [FINDING] });
  assert.ok(!existsSync(fx.ledger));
});

test('a changed synthesis after pass hand-in needs repair and leaves the ledger absent', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  appendFileSync(fx.paths.synthesis, '\nEdited after hand-in\n');
  assert.deepEqual((await step(fx)).review, { status: 'needs-repair', code: 'input-changed', findings: [] });
  assert.ok(!existsSync(fx.ledger));
});

test('a review leaves the synthesis, notes and open question unchanged', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const before = Object.values(fx.paths).map(path => readFileSync(path));
  assert.equal((await step(fx)).review.status, 'passed');
  assert.deepEqual(Object.values(fx.paths).map(path => readFileSync(path)), before);
  assert.equal(readEntry(fx.paths.question).data.state, 'open');
});

test('overlapping review steps have one claim winner and one lock-busy answer', async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const replies = await Promise.all([step(fx, { leaseWaitMs: 0 }), step(fx, { leaseWaitMs: 0 })]);
  const winner = replies.find(reply => reply.status === 'complete');
  const loser = replies.find(reply => reply.status === 'lock-busy');
  assert.deepEqual(winner?.review, { status: 'passed', findings: [] });
  assert.deepEqual(loser?.review, { status: 'pending', findings: [] });
  assert.equal(rows(fx.ledger).length, 1);
});

for (const [label, digest, expected] of [
  ['the installed run reviewer hash', () => sha(readFileSync(RUN_REVIEWER)), 'PASS'],
  ['the installed claims reviewer hash', () => sha(readFileSync(EXISTING_REVIEWER)), 'PASS'],
  ['no reviewer field', () => undefined, 'PASS'],
  ['an unrelated reviewer hash', () => 'a'.repeat(64), null],
]) {
  test(`gate status gives ${expected ?? 'no verdict'} to a row with ${label}`, t => {
    const fx = fixture(t);
    const path = join(fx.vault, 'draft.md');
    const text = '# A draft\n\nA statement.\n';
    writeFileSync(path, text);
    writeFileSync(fx.ledger, JSON.stringify({ event: 'claims', file: 'draft.md', sha256: sha(text),
      verdict: 'PASS', reviewer: digest(), ts: '2025-01-01T00:00:00.000Z' }) + '\n');
    assert.equal(teachGate.gateStatus(fx.vault, path).verdict, expected);
  });
}

test('gate record writes manual MERIT with the claims reviewer hash', boundCommand, t => {
  const fx = fixture(t);
  const path = join(fx.vault, 'draft.md');
  writeFileSync(path, '# A draft\n\nA statement.\n');
  writeFileSync(join(fx.vault, 'GATE-LOG.md'), '## manual note\n');
  assert.equal(command(fx, ['gate', 'record', path, 'MERIT', 'manual note', '--manual']).status, 0);
  const [row] = rows(fx.ledger);
  assert.deepEqual(Object.keys(row).sort(), ['covers', 'event', 'file', 'format', 'manual', 'note', 'plugin', 'reviewer', 'sha256', 'ts', 'units', 'verdict']);
  assert.equal(row.reviewer, sha(readFileSync(EXISTING_REVIEWER)));
});

function assertNoResearchText(fx, raw) {
  for (const value of [MARKER, SOURCE_ONLY, ...Object.values(fx.ids), fx.vault]) assert.ok(!raw.includes(value), value);
}

for (const [wanted, verdict, changed] of [['passed', PASS, false], ['failed', FAIL, false], ['needs-repair', PASS, true]]) {
  for (const entryPoint of ['run_step', 'research step']) {
    test(`${entryPoint} keeps all research text and entry IDs out of its ${wanted} review answer`, boundCommand, async t => {
      const fx = await plan(fixture(t));
      other(fx);
      assert.match(await vaultView(fx), new RegExp(MARKER));
      assert.equal(await handIn(fx, verdict), ACCEPTED);
      if (changed) appendFileSync(fx.paths.synthesis, '\n' + MARKER + '\n');
      const request = { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'run_step', arguments: { ticket: fx.tickets.step } } };
      const deskProcess = entryPoint === 'run_step';
      const reply = deskProcess ? command(fx, [], JSON.stringify(request) + '\n', join(REPO_ROOT, 'mcp/desk.mjs'))
        : command(fx, ['research', 'step', fx.runKey], fx.tickets.step + '\n');
      assert.equal(reply.status, 0, reply.stderr);
      assertNoResearchText(fx, reply.stdout);
      assertNoResearchText(fx, reply.stderr);
      const output = JSON.parse(reply.stdout);
      if (deskProcess) {
        assert.deepEqual(JSON.parse(output.result.content[0].text), {
          status: 'complete', next: changed ? 'stop' : 'done', stage: 'review', handIns: 2, items: [], slots: ['handed-in'],
        });
      } else assert.equal(output.review.status, wanted);
    });
  }
}

test('report gives run IDs by kind and the step’s lint and review fields', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx, FAIL), ACCEPTED);
  const finished = await step(fx);
  const result = reportJson(fx);
  assert.equal(result.runKey, fx.runKey);
  assert.deepEqual(result.entries, { sources: [fx.ids.source], questions: [fx.ids.question],
    notes: [fx.ids.note, fx.ids.unlisted], synthesis: fx.ids.synthesis, reused: [] });
  assert.deepEqual({ status: result.status, pages: result.pages, counts: result.counts, plan: result.plan, review: result.review }, finished);
});

test('a complete report uses exactly the specified keys at the top level, in entries and in view', boundCommand, async t => {
  const fx = await plan(fixture(t));
  const result = reportJson(fx);
  assert.deepEqual([result, result.entries, result.view].map(value => Object.keys(value).sort()), [
    ['counts', 'entries', 'next', 'pages', 'plan', 'review', 'runKey', 'slots', 'stage', 'status', 'verdictScope', 'view'],
    ['notes', 'questions', 'reused', 'sources', 'synthesis'],
    ['notes', 'questions', 'synthesis'],
  ]);
});

test('report succeeds without writes while another process holds the writer lock', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const lock = takeWriterLock(fx.vault, 'report-fixture', new Date());
  assert.equal(lock.stage, undefined);
  try {
    const before = snapshot(fx.root);
    assert.equal(reportJson(fx).review.status, 'pending');
    assert.deepEqual(snapshot(fx.root), before);
  } finally {
    lock.release();
  }
});

test('report succeeds without writes while another process holds the run claim', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  let reported;
  await step(fx, { event(point) {
    if (point !== 'before-write-lock') return;
    assert.ok(readJson(join(fx.folder, 'step-lease-2.json')) > Date.now());
    assert.ok(!existsSync(join(fx.folder, 'step-release-2.json')));
    assert.ok(!existsSync(join(fx.vault, '.capture-operations/writer.lock')));
    const before = snapshot(fx.root);
    reported = reportJson(fx).review.status;
    assert.deepEqual(snapshot(fx.root), before);
  } });
  assert.equal(reported, 'pending');
});

test('report lists reused IDs from the completed capture receipt', boundCommand, async t => {
  const first = await plan(fixture(t));
  const fx = await plan({ ...start(first.vault, first.now), root: first.root });
  assert.deepEqual(reportJson(fx).entries.reused, [fx.ids.question, fx.ids.note, fx.ids.unlisted, fx.ids.synthesis]);
});

test('report shows the reused synthesis, contributing note and question', boundCommand, async t => {
  const first = await plan(fixture(t));
  const fx = await plan({ ...start(first.vault, first.now), root: first.root });
  assert.deepEqual(reportJson(fx).view, {
    synthesis: { id: fx.ids.synthesis, title: 'Overall finding', text: readEntry(fx.paths.synthesis).body },
    notes: [{ id: fx.ids.note, title: 'Listed finding', text: readEntry(fx.paths.note).body }],
    questions: [{ id: fx.ids.question, title: 'Open issue', question: `${MARKER} needs further checking?`, text: '# Open issue\n' }],
  });
});

test('report gives body text for the synthesis and its listed notes', boundCommand, async t => {
  const fx = await plan(fixture(t));
  const { synthesis, notes } = reportJson(fx).view;
  assert.deepEqual({ synthesis, notes }, {
    synthesis: { id: fx.ids.synthesis, title: 'Overall finding', text: readEntry(fx.paths.synthesis).body },
    notes: [{ id: fx.ids.note, title: 'Listed finding', text: readEntry(fx.paths.note).body }],
  });
});

test('report gives the question ID, title and body text after frontmatter', boundCommand, async t => {
  const result = proposal();
  result.questions[0].blocks = [{ p: 'Check which versions the result covers', refs: [] }];
  const fx = await plan(fixture(t), result);
  assert.deepEqual(reportJson(fx).view.questions, [
    { id: fx.ids.question, title: 'Open issue', question: `${MARKER} needs further checking?`,
      text: '# Open issue\n\nCheck which versions the result covers\n' },
  ]);
});

test('report gives the frontmatter question sentence for a question with no blocks', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(reportJson(fx).view.questions[0].question, `${MARKER} needs further checking?`);
});

test('a report question row has exactly the ID, title, question and text keys', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.deepEqual(Object.keys(reportJson(fx).view.questions[0]).sort(), ['id', 'question', 'text', 'title']);
});

test('report marks a changed question without showing its text', boundCommand, async t => {
  const fx = await plan(fixture(t));
  appendFileSync(fx.paths.question, '\nChangedQuestionText\n');
  const result = reportJson(fx);
  assert.deepEqual(result.view.questions, [{ id: fx.ids.question, code: 'changed' }]);
  assert.ok(!JSON.stringify(result).includes('ChangedQuestionText'));
});

test('report omits the ID and text of a vault question outside the run', boundCommand, async t => {
  const fx = await plan(fixture(t));
  const sentence = 'Which unrelated cases remain open?';
  const body = 'UnrelatedQuestionBody';
  const id = put(fx.vault, 'question', '2025-12-01-other-question',
    { title: 'Other question', question: sentence, state: 'open' }, body + '\n');
  const { status, stdout } = report(fx);
  assert.equal(status, 0);
  for (const value of [id, sentence, body]) assert.ok(!stdout.includes(value), value);
});

test('report leaves unquoted page text and vault search hits out of its output', boundCommand, async t => {
  const fx = await plan(fixture(t));
  other(fx, undefined, {}, MARKER + ' OutsideSearchText\n');
  assert.match(await vaultView(fx), /OutsideSearchText/);
  assert.match(readFileSync(join(fx.vault, 'sources', fx.ids.source + '.md'), 'utf8'), new RegExp(SOURCE_ONLY));
  const { status, stdout } = report(fx);
  assert.equal(status, 0);
  assert.ok(!stdout.includes(SOURCE_ONLY));
  assert.ok(!stdout.includes('OutsideSearchText'));
});

test('report marks a changed contributing note without showing its text', boundCommand, async t => {
  const fx = await plan(fixture(t));
  appendFileSync(fx.paths.note, '\nChangedNoteText\n');
  const result = reportJson(fx);
  assert.deepEqual(result.view.notes, [{ id: fx.ids.note, code: 'changed' }]);
  assert.ok(!JSON.stringify(result).includes('ChangedNoteText'));
});

test('report marks a changed synthesis and keeps the original selection of notes', boundCommand, async t => {
  const fx = await plan(fixture(t));
  appendFileSync(fx.paths.synthesis, '\nChangedSynthesisText\n');
  const result = reportJson(fx);
  assert.deepEqual(result.view.synthesis, { id: fx.ids.synthesis, code: 'changed' });
  assert.deepEqual(result.view.notes.map(row => row.id), [fx.ids.note]);
  assert.ok(!JSON.stringify(result).includes('ChangedSynthesisText'));
});

test('report omits a contributing note that exceeds the remaining 200000 UTF-8 bytes', boundCommand, async t => {
  const result = proposal();
  result.notes[0].blocks = Array.from({ length: 39 }, (_, i) => paragraph('Evidence ' + i + ' ' + '😀'.repeat(1640)));
  const fx = await plan(fixture(t), result);
  assert.ok(Buffer.byteLength(readEntry(fx.paths.note).body) > 200000);
  const { view } = reportJson(fx);
  assert.deepEqual(view.notes, [{ id: fx.ids.note, code: 'too-large' }]);
  assert.ok(Buffer.byteLength(view.synthesis.text) <= 200000);
});

test('report marks a pending plan unfinished without working or claiming the run', boundCommand, async t => {
  const fx = fixture(t);
  await sources(fx);
  assert.equal(await handIn(fx, proposal(), fx.tickets.judge), ACCEPTED);
  const before = snapshot(fx.root);
  const result = reportJson(fx);
  assert.equal(result.status, 'unfinished');
  assert.equal(result.plan.status, 'pending');
  assert.deepEqual(result.entries.sources, [fx.ids.source]);
  assert.deepEqual(Object.keys(result).sort(), ['counts', 'entries', 'next', 'pages', 'plan', 'review', 'runKey', 'slots', 'stage', 'status', 'verdictScope']);
  assert.deepEqual(snapshot(fx.root), before);
});

test('report marks a pending review unfinished without recording its verdict', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  const before = snapshot(fx.root);
  const result = reportJson(fx);
  assert.equal(result.status, 'unfinished');
  assert.deepEqual(result.review, { status: 'pending', findings: [] });
  assert.deepEqual(Object.keys(result).sort(), ['counts', 'entries', 'next', 'pages', 'plan', 'review', 'runKey', 'slots', 'stage', 'status', 'verdictScope', 'view']);
  assert.deepEqual(snapshot(fx.root), before);
});

test('a completed report leaves the vault, ledger and run folder byte-for-byte unchanged', boundCommand, async t => {
  const fx = await plan(fixture(t));
  assert.equal(await handIn(fx), ACCEPTED);
  await step(fx);
  const before = snapshot(fx.root);
  assert.equal(reportJson(fx).review.status, 'passed');
  assert.deepEqual(snapshot(fx.root), before);
});

for (const [name, expected, args] of [
  ['a malformed run key', 'no-run', () => ['this-is-not-a-run']],
  ['an absent run folder', 'no-run', () => ['run-000000000000']],
  ['an unknown option', 'bad-arguments', fx => [fx.runKey, '--unexpected']],
  ['a missing option value', 'bad-arguments', fx => [fx.runKey, '--vault']],
  ['a foreign subcommand’s flag', 'bad-arguments', fx => [fx.runKey, '--give-up', '1']],
  ['an extra positional argument', 'bad-arguments', fx => [fx.runKey, 'extra']],
  ['a missing run key', 'bad-arguments', () => []],
]) {
  test(`report refuses ${name} and changes no files`, boundCommand, t => {
    const fx = fixture(t);
    const before = snapshot(fx.root);
    assert.deepEqual(command(fx, ['research', 'report', ...args(fx)]), { status: 2, stdout: `refused: ${expected}\n`, stderr: '' });
    assert.deepEqual(snapshot(fx.root), before);
  });
}

test('report refuses an invalid record without revealing its parse error', boundCommand, t => {
  const fx = fixture(t);
  writeFileSync(join(fx.folder, 'run.json'), '{"privateRecordText":');
  const before = snapshot(fx.root);
  assert.deepEqual(report(fx), { status: 2, stdout: 'refused: no-run\n', stderr: '' });
  assert.deepEqual(snapshot(fx.root), before);
});

test('report refuses a valid record copied from another vault', boundCommand, t => {
  const fx = fixture(t);
  const otherVault = join(fx.root, 'other-vault');
  const copied = join(otherVault, '.research-tasks', fx.runKey);
  mkdirSync(copied, { recursive: true });
  copyFileSync(join(fx.folder, 'run.json'), join(copied, 'run.json'));
  const before = snapshot(fx.root);
  assert.deepEqual(report(fx, fx.runKey, ['--vault', otherVault]), { status: 2, stdout: 'refused: no-run\n', stderr: '' });
  assert.deepEqual(snapshot(fx.root), before);
});

test('report remains available for a cancelled run', boundCommand, async t => {
  const fx = fixture(t);
  await cancelRun(fx.vault, fx.runKey);
  assert.equal(reportJson(fx).runKey, fx.runKey);
});

test('report remains available after the tickets expire', boundCommand, t => {
  const fx = fixture(t, new Date(Date.now() - 7 * 60 * 60 * 1000));
  assert.equal(reportJson(fx).runKey, fx.runKey);
});

test('draft returns at most 200 numbered lines from a long note', async t => {
  const result = proposal();
  result.notes[0].blocks.push({ code: 'short value\n'.repeat(240), language: 'text' });
  const fx = await plan(fixture(t), result);
  const raw = await evidence(fx, { view: 'draft', kind: 'note', index: 1, lines: 200 });
  const draft = JSON.parse(raw);
  assert.equal(draft.lines.length, 200);
  assert.equal(draft.next, 201);
});

test('a resumed plan keeps the original receipt hash when an entry changed after capture', async t => {
  const fx = fixture(t);
  await sources(fx);
  assert.equal(await handIn(fx, proposal(), fx.tickets.judge), ACCEPTED);
  await assert.rejects(step(fx, { event(point) {
    if (point === 'after-plan-capture') throw new Error('stop after capture');
  } }), /stop after capture/);
  appendFileSync(fx.paths.note, '\nEdited between capture and plan result\n');
  assert.equal((await step(fx)).plan.status, 'complete');
  assert.deepEqual(JSON.parse(await evidence(fx, { view: 'draft' })).entries[1], { kind: 'note', index: 1, code: 'changed' });
});

test('vault search does not issue an entry handle when an unreadable match is skipped', async t => {
  const fx = await plan(fixture(t));
  mkdirSync(join(fx.vault, 'notes/2025-12-01-directory.md'));
  other(fx);
  const { hits } = JSON.parse(await vaultView(fx));
  assert.deepEqual(hits.map(hit => [hit.handle, hit.title]), [['e1', 'Other evidence']]);
});

test('verdict accepts all six fixed finding codes', async t => {
  const fx = await plan(fixture(t));
  const findings = ['unsupported', 'exceeds-evidence', 'contradicted-listed', 'contradicted-vault', 'misquoted', 'other']
    .map(code => ({ ...FINDING, code }));
  assert.equal(await handIn(fx, { verdict: 'fail', findings }), ACCEPTED);
  assert.deepEqual((await step(fx)).review.findings, findings);
});

test('report budgets contributing notes together with the synthesis', boundCommand, async t => {
  const result = proposal();
  result.synthesis.notes = [0, 1];
  for (const note of result.notes) {
    note.blocks = Array.from({ length: 19 }, (_, i) => paragraph('Evidence ' + i + ' ' + '😀'.repeat(1500)));
  }
  const fx = await plan(fixture(t), result);
  const { view } = reportJson(fx);
  assert.ok(Buffer.byteLength(view.synthesis.text) + Buffer.byteLength(view.notes[0].text) <= 200000);
  assert.deepEqual(view.notes[1], { id: fx.ids.unlisted, code: 'too-large' });
});

test('report budgets questions in plan order after the synthesis and contributing notes', boundCommand, async t => {
  const result = proposal();
  result.notes[0].blocks = Array.from({ length: 19 }, (_, i) => paragraph('Evidence ' + i + ' ' + '😀'.repeat(1500)));
  result.questions.push({
    title: 'Another open issue', question: 'Which versions were tested?',
    blocks: Array.from({ length: 15 }, (_, i) => ({ p: 'Question context ' + i + ' ' + '😀'.repeat(1500), refs: [] })),
  });
  const fx = await plan(fixture(t), result);
  const { synthesis, notes, questions } = reportJson(fx).view;
  const textBytes = [synthesis, ...notes, ...questions].reduce((total, row) => total + Buffer.byteLength(row.text ?? ''), 0);
  assert.ok(textBytes <= 200000, `report shows ${textBytes} body bytes`);
  assert.deepEqual(questions, [
    { id: fx.ids.question, title: 'Open issue', question: `${MARKER} needs further checking?`, text: '# Open issue\n' },
    { id: fx.ids.question.replace('open-issue', 'another-open-issue'), code: 'too-large' },
  ]);
});

test('report charges both question sentences against the remaining UTF-8 byte budget', boundCommand, async t => {
  const result = proposal();
  result.notes[0].blocks = Array.from({ length: 19 }, (_, i) => paragraph('Evidence ' + i + ' ' + '😀'.repeat(1500)));
  result.questions.push({ title: 'Another open issue', question: '', blocks: [] });
  for (const [i, question] of result.questions.entries()) {
    question.question = 'Which cases were tested? ' + '😀'.repeat(80);
    question.blocks = Array.from({ length: 7 }, () => ({ p: 'Context ' + i + ' ' + '😀'.repeat(1500), refs: [] }));
  }
  const fx = await plan(fixture(t), result);
  const secondId = fx.ids.question.replace('open-issue', 'another-open-issue');
  const secondPath = join(fx.vault, 'questions', secondId + '.md');
  const bytes = path => Buffer.byteLength(readEntry(path).body);
  const remaining = 200000 - bytes(fx.paths.synthesis) - bytes(fx.paths.note);
  const bodies = [bytes(fx.paths.question), bytes(secondPath)];
  const sentenceSize = Buffer.byteLength(result.questions[0].question);
  assert.ok(bodies[0] + bodies[1] + sentenceSize <= remaining);
  assert.ok(bodies[0] + bodies[1] + 2 * sentenceSize > remaining);

  const { questions } = reportJson(fx).view;
  assert.equal(questions[0].id, fx.ids.question);
  assert.equal(questions[0].question, result.questions[0].question);
  assert.deepEqual(questions[1], { id: secondId, code: 'too-large' });
});

test('report marks an over-budget synthesis cut and preserves a complete UTF-8 prefix', boundCommand, async t => {
  const result = proposal();
  result.synthesis.evidence = Array.from({ length: 36 }, (_, i) => paragraph('Evidence ' + i + ' ' + '😀'.repeat(1500)));
  const fx = await plan(fixture(t), result);
  const full = readEntry(fx.paths.synthesis).body;
  const { synthesis } = reportJson(fx).view;
  assert.equal(synthesis.cut, true);
  assert.ok(Buffer.byteLength(full) > 200000);
  assert.ok(Buffer.byteLength(synthesis.text) <= 200000);
  assert.ok(full.startsWith(synthesis.text) && synthesis.text.isWellFormed());
  const next = String.fromCodePoint(full.codePointAt(synthesis.text.length));
  assert.ok(Buffer.byteLength(synthesis.text + next) > 200000);
});

const FENCED_EVIDENCE = '# Evidence reference\n```\nfirst evidence line\nlast evidence line\n' + 'x'.repeat(160) + '\n```\n';

async function fencedEvidence(t) {
  const fx = await plan(fixture(t));
  const path = join(fx.vault, 'sources', fx.ids.source + '.md');
  const raw = readFileSync(path, 'utf8');
  writeFileSync(path, raw.split('# Evidence reference\n')[0] + FENCED_EVIDENCE);
  return fx;
}

test('research text view numbers the title, both fence lines and stored text by body line', async t => {
  const fx = await fencedEvidence(t);
  const expected = { view: 'text', i: 0, from: 1, lines: [
    { n: 1, text: '# Evidence reference' }, { n: 2, text: '```' }, { n: 3, text: 'first evidence line' },
    { n: 4, text: 'last evidence line' }, { n: 5, text: 'x'.repeat(160) }, { n: 6, text: '```' }, { n: 7, text: '' },
  ], total: 7 };
  for (const ticket of [fx.tickets.judge, fx.tickets.reviewer]) {
    assert.equal(await evidence(fx, { view: 'text', page: 0 }, ticket), JSON.stringify(expected));
  }
});

test('research search view returns stored text and fence hits at their body line numbers', async t => {
  const fx = await fencedEvidence(t);
  for (const ticket of [fx.tickets.judge, fx.tickets.reviewer]) {
    assert.deepEqual(JSON.parse(await evidence(fx, { view: 'search', words: ['evidence line'] }, ticket)), {
      view: 'search', hits: [{ i: 0, n: 3, text: 'first evidence line' }, { i: 0, n: 4, text: 'last evidence line' }], more: false,
    });
    assert.deepEqual(JSON.parse(await evidence(fx, { view: 'search', words: ['```'] }, ticket)), {
      view: 'search', hits: [{ i: 0, n: 2, text: '```' }, { i: 0, n: 6, text: '```' }], more: false,
    });
  }
});

// The run is started by the command, so it is a version-2 run: the reviewer reads the candidate, decides each entry,
// and the next step writes what was supported.
test('a protected store-text run carries a fenced source through judge, plan, review and report', boundCommand, async t => {
  const fx = fixture(t);
  const started = command(fx, ['research', 'start', '--question', choices.question, '--slots', '1',
    '--store-text', 'yes', '--live-check', 'no']);
  assert.equal(started.status, 0, started.stderr);
  const { runKey, tickets } = JSON.parse(started.stdout);
  Object.assign(fx, { runKey, tickets, folder: join(fx.vault, '.research-tasks', runKey) });

  const extra = 'An added sentence from stored text supports the second example.';
  const payload = [
    extra, QUOTE, '```dataviewjs', '```', '~~~', 'middle ````` of a line', '~~~', '````',
    '<iframe></iframe>', '```\r```', 'Enough additional page detail for the verification threshold.',
  ].join('\n');
  const expected = [
    '# Evidence reference', '```````', extra, QUOTE, '```dataviewjs', '```', '~~~', 'middle ````` of a line',
    '~~~', '````', '<iframe></iframe>', '``````', 'Enough additional page detail for the verification threshold.',
    '```````', '',
  ].join('\n');
  assert.equal(await handIn(fx, { pages: [page] }, tickets.readers[0]), ACCEPTED);
  await step(fx, { transport: fixtureTransport(Buffer.from(payload)) });
  const result = proposal();
  result.added.push({ page: 0, quote: extra });
  result.notes[0].blocks.push({ quote: 'a0' });
  assert.equal(await handIn(fx, result, tickets.judge), ACCEPTED);
  const staged = await step(fx);
  const listing = JSON.parse(await evidence(fx, { view: 'draft' }, tickets.reviewer));
  for (const { kind, index } of listing.entries) await evidence(fx, { view: 'draft', kind, index, lines: 200 }, tickets.reviewer);
  const decisions = listing.entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' }));
  assert.equal(await handIn(fx, { candidate: listing.candidate, decisions, findings: [] }, tickets.reviewer), ACCEPTED);
  const reviewed = await step(fx);
  const final = reportJson(fx);
  const entry = readEntry(join(fx.vault, 'sources', final.entries.sources[0] + '.md'));
  assert.deepEqual({
    body: entry.body, addedQuoteAt: /^.{8} L(\d+)@/.exec(entry.data.verifications.at(-1).notes)?.[1],
    plan: staged.plan.status, review: reviewed.review.status, publication: reviewed.publication.status, report: final.review.status,
    outcome: final.outcome, reportedQuote: final.view.notes[0].text.includes(extra),
  }, { body: expected, addedQuoteAt: '3', plan: 'complete', review: 'decided', publication: 'complete', report: 'decided', outcome: 'answered', reportedQuote: true });
});

test('a run row is refused for a reviewer that is not installed', t => {
  const fx = fixture(t);
  const file = join(fx.vault, 'draft.md');
  const bytes = '# Draft\n';
  writeFileSync(file, bytes);
  assert.throws(() => teachGate.recordRunPass(fx.vault, file, {
    sha256: sha(bytes), run: fx.runKey, reviewer: 'c'.repeat(64), note: 'Fixture',
  }), /reviewer is not installed/);
  assert.equal(existsSync(fx.ledger), false);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

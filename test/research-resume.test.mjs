import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { cancelRun, checkRunTicket, createRun, loadRun } from '../bin/lib/research-run.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const QUESTION = 'What does the example establish?';
const SOURCE = '2025-12-01-first-source';
const URL = 'https://docs.example.org/guide.html';
const QUOTE = 'The stored page describes an example of the process.';
const ACCEPTED = 'accepted: hand_in';
const NOW = new Date();
const EXPIRED = new Date(NOW.getTime() + 360 * 60_000);
const EMPTY = { pages: [] };

function fixture(t, { version = 5, slots = 1, fetchPage = false } = {}) {
  const vault = realpathSync(tmpVault('rv-resume-'));
  assert.notEqual(vault, '/home/andrewbrooks/Research');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const issued = createRun(vault, { question: QUESTION, slots, storeText: fetchPage, liveCheck: true }, NOW, undefined, { version });
  mkdirSync(join(vault, '.capture-operations'));
  let fetches = 0;
  const transport = {
    lookup: async () => {
      if (!fetchPage) throw new Error('unexpected lookup');
      return [{ address: '93.184.216.34', family: 4 }];
    },
    request(_options, respond) {
      if (!fetchPage) throw new Error('unexpected request');
      fetches++;
      const request = new EventEmitter();
      request.destroy = () => {};
      request.end = () => queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = { 'content-type': 'text/html' };
        respond(response);
        response.emit('data', Buffer.from(`<html><body><p>${QUOTE}</p><p>${'More details are available in the stored text. '.repeat(8)}</p></body></html>`));
        response.emit('end');
      });
      return request;
    },
  };
  return { ...issued, vault, fetchPage, folder: join(vault, '.research-tasks', issued.runKey), fetches: () => fetches,
    options: { flag: vault, now: NOW, transport } };
}

async function call(fx, name, args, options = {}) {
  const reply = await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { ...fx.options, ...options });
  return reply.result.content[0].text;
}

const handIn = (fx, ticket, result, options) => call(fx, 'hand_in', { ticket, result }, options);
const step = (fx, ticket = fx.tickets.step, giveUp = [], options) => call(fx, 'run_step', { ticket, giveUp }, options);
const draft = (fx, ticket, fields = {}) => call(fx, 'read_evidence', { ticket, view: 'draft', ...fields });
const file = (fx, name) => join(fx.folder, name);
const saved = (fx, name) => JSON.parse(readFileSync(file(fx, name), 'utf8'));

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}

async function resume(fx, options, runKey = fx.runKey) {
  const { resumeResearch } = await import('../bin/lib/research-resume.ts');
  return resumeResearch(runKey, { ...fx.options, ...options });
}

function proposal() {
  return {
    claims: [], added: [{ page: 0, quote: QUOTE }], questions: [],
    notes: [{ title: 'Reference finding', summary: 'The reference supports this finding.', confidence: 'medium',
      blocks: [{ p: 'The reference describes the example.', refs: ['a0'] }] }],
    synthesis: { title: 'Overall finding', summary: 'The reference supports the overall finding.', confidence: 'high',
      basis: 'interpretive', notes: [0], questions: [], answer: [{ p: 'The findings answer the question.', refs: [] }],
      evidence: [], recommendation: [] },
  };
}

async function finishSources(fx) {
  if (!fx.fetchPage) put(fx.vault, 'source', SOURCE, { source_url: URL, source_type: 'article' },
    `# Stored source\n\n${QUOTE}\n\n${'More details are available in the stored text. '.repeat(8)}\n`);
  const pages = [{ url: URL, title: 'First guide', claims: [], domain: 'security', topics: 'http',
    summary: 'The reader summary.', authorityTier: 'primary', authorityBasis: 'official-docs' }];
  assert.equal(await handIn(fx, fx.tickets.readers[0], { pages }), ACCEPTED);
  const answer = await runResearchStep(fx.tickets.step, [], fx.options);
  assert.equal(answer.status, 'complete');
  assert.equal(answer.pages[0].status, fx.fetchPage ? 'captured' : 'reused');
}

async function reviewedDraft(fx) {
  await finishSources(fx);
  assert.equal(await handIn(fx, fx.tickets.judge, proposal()), ACCEPTED);
  assert.equal(JSON.parse(await step(fx)).next, 'review');
  const ticket = fx.tickets.reviewer;
  const { candidate, entries } = JSON.parse(await draft(fx, ticket));
  for (const { kind, index } of entries) {
    assert.equal(JSON.parse(await draft(fx, ticket, { kind, index, lines: 200 })).view, 'draft');
  }
  return { candidate, decisions: entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' })), findings: [] };
}

function hold(fx) {
  const locked = takeWriterLock(fx.vault, 'resume-test', NOW);
  assert.equal(locked.stage, undefined);
  return locked.release;
}

test('a run stopped after its sources is resumed: the new judge\'s proposal is taken and no page is fetched again', async t => {
  const fx = fixture(t, { fetchPage: true });
  await finishSources(fx);
  const prior = snapshot(fx.vault).filter(([name]) => !name.endsWith('/run.json'));
  const fetched = fx.fetches();
  assert.equal(fetched, 1);
  const answer = await resume(fx);
  assert.equal(answer.next, 'judge');
  assert.equal(answer.stage, 'plan');
  assert.deepEqual(answer.slots, ['handed-in']);
  assert.equal(answer.resumed, true);
  assert.equal(answer.expires, fx.expires);
  assert.ok(answer.tickets.judge !== fx.tickets.judge);
  assert.deepEqual(snapshot(fx.vault).filter(([name]) => !/\/(?:run|resume-1)\.json$/.test(name)), prior);
  assert.equal(await handIn(fx, answer.tickets.judge, proposal()), ACCEPTED);
  assert.equal(JSON.parse(await step(fx, answer.tickets.step)).next, 'review');
  assert.equal(fx.fetches(), fetched);
});

test('after a resume each old ticket is refused with bad-ticket and stores nothing', async t => {
  const fx = fixture(t, { slots: 2 });
  const resumed = await resume(fx);
  assert.ok(resumed.tickets);
  const before = snapshot(fx.vault);
  for (const ticket of [...fx.tickets.readers, fx.tickets.judge, fx.tickets.judge2, fx.tickets.reviewer, fx.tickets.reviewer2]) {
    assert.equal(await handIn(fx, ticket, EMPTY), 'refused: bad-ticket');
  }
  assert.equal(await step(fx), 'refused: bad-ticket');
  assert.deepEqual(snapshot(fx.vault), before);
});

for (const { name, ready, ticket, result, destination } of [
  { name: 'a first proposal', ready: finishSources, ticket: fx => fx.tickets.judge, result: proposal, destination: 'proposal-1.json' },
  { name: 'a reader result', ready: async () => {}, ticket: fx => fx.tickets.readers[0], result: () => EMPTY, destination: 'slot-1.json' },
]) {
  test(`${name} that passed its ticket check before a resume is not stored after it`, { timeout: 10000 }, async t => {
    const fx = fixture(t);
    await ready(fx);
    const { resumeUnderLock } = await import('../bin/lib/research-resume.ts');
    const release = hold(fx);
    const waiting = Promise.withResolvers();
    const pending = handIn(fx, ticket(fx), result(), {
      lockPollMs: 10, event: point => { if (point === 'waiting-for-writer-lock') waiting.resolve('waiting'); },
    });
    let before;
    try {
      assert.equal(await Promise.race([waiting.promise, pending]), 'waiting');
      assert.ok(resumeUnderLock(fx.runKey, loadRun(fx.runKey, fx.options), fx.options).tickets);
      before = snapshot(fx.folder);
    } finally { release(); }
    assert.equal(await pending, 'refused: bad-ticket');
    assert.equal(existsSync(file(fx, destination)), false);
    assert.deepEqual(snapshot(fx.folder), before);
  });
}

test('a step of the stopped script closes no slot after a resume', { timeout: 10000 }, async t => {
  const { resumeUnderLock } = await import('../bin/lib/research-resume.ts');
  // Rotate the tickets at each of the two writer sections that can authorize work for an old clerk.
  for (const when of ['after-claim-read', 'before-write-lock']) {
    const fx = fixture(t);
    let before;
    const answer = await step(fx, fx.tickets.step, [1], { event(point) {
      if (point !== when || before) return;
      const release = hold(fx);
      try {
        const resumed = resumeUnderLock(fx.runKey, loadRun(fx.runKey, fx.options), fx.options);
        assert.deepEqual(resumed.slots, ['open']);
        before = snapshot(fx.folder).filter(([name]) => !/^step-(?:lease|release)-/.test(name));
      } finally { release(); }
    } });
    assert.ok(before, when);
    assert.equal(answer, 'refused: bad-ticket', when);
    assert.equal(existsSync(file(fx, 'slot-1.json')), false);
    assert.deepEqual(snapshot(fx.folder).filter(([name]) => !/^step-(?:lease|release)-/.test(name)), before);
    if (when === 'after-claim-read') assert.equal(existsSync(file(fx, 'step-lease-0.json')), false);
  }
});

test('a run with a verdict is refused with verdict-stored and its run record keeps its bytes', async t => {
  const fx = fixture(t);
  const verdict = await reviewedDraft(fx);
  assert.equal(await handIn(fx, fx.tickets.reviewer, verdict), ACCEPTED);
  const before = snapshot(fx.vault);
  assert.deepEqual(await resume(fx), { refusal: 'verdict-stored' });
  assert.deepEqual(snapshot(fx.vault), before);
});

for (const [code, prepare] of [
  ['no-run', async () => ({ runKey: 'run-absentabcdef' })],
  ['old-run', async () => ({})],
  ['lock-busy', async fx => ({ options: { lockWaitMs: 0 }, release: hold(fx) })],
  ['cancelled', async fx => { await cancelRun(fx.vault, fx.runKey); return {}; }],
  ['expired', async () => ({ options: { now: EXPIRED } })],
  ['nothing-to-resume', async fx => { assert.equal(await handIn(fx, fx.tickets.readers[0], EMPTY), ACCEPTED); return {}; }],
]) {
  test(`research resume refuses ${code} without changing vault files`, async t => {
    const fx = fixture(t, code === 'old-run' ? { version: 1 } : {});
    const { options, runKey, release } = await prepare(fx);
    try {
      const before = snapshot(fx.vault);
      assert.deepEqual(await resume(fx, options, runKey), { refusal: code });
      assert.deepEqual(snapshot(fx.vault), before);
    } finally { release?.(); }
  });
}

async function launcher(fx, argv) {
  const command = [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'research', 'resume', ...argv];
  const output = mkdtempSync(join(realpathSync(tmpdir()), 'rv-resume-output-'));
  try {
    const stdout = join(output, 'out');
    const stderr = join(output, 'err');
    const out = openSync(stdout, 'w');
    const err = openSync(stderr, 'w');
    try {
      const child = spawn(process.execPath, command, { cwd: fx.vault, env: testEnv({ RESEARCH_VAULT_PATH: fx.vault }),
        stdio: ['ignore', out, err], timeout: 10000, killSignal: 'SIGKILL' });
      const [status, signal] = await once(child, 'exit');
      assert.equal(signal, null);
      return { status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
    } finally { closeSync(out); closeSync(err); }
  } finally { rmSync(output, { recursive: true, force: true }); }
}

test('wrong arguments and options to research resume print one fixed refusal and touch no vault', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const before = snapshot(fx.vault);
  for (const argv of [['--unknown'], ['--vault'], ['--unless-verdict'], ['extra']]) {
    assert.deepEqual(await launcher(fx, [fx.runKey, ...argv]), { status: 2, stdout: 'refused: bad-arguments\n', stderr: '' });
  }
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a reviewer started by a resume is refused supported for a line only the stopped reviewer was given', async t => {
  const fx = fixture(t);
  const verdict = await reviewedDraft(fx);
  const { tickets } = await resume(fx);
  const before = snapshot(fx.vault);
  assert.equal(await handIn(fx, tickets.reviewer, verdict), 'refused: bad-verdict not-covered');
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a coverage record with no ticket field covers nothing', async t => {
  const fx = fixture(t);
  const verdict = await reviewedDraft(fx);
  for (const name of readdirSync(fx.folder).filter(name => name.startsWith('coverage-'))) {
    const { ticket, ...old } = saved(fx, name);
    assert.ok(ticket);
    writeFileSync(file(fx, name), JSON.stringify(old));
  }
  const before = snapshot(fx.vault);
  assert.equal(await handIn(fx, fx.tickets.reviewer, verdict), 'refused: bad-verdict not-covered');
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a stop after the resume file leaves the old tickets valid', async t => {
  const fx = fixture(t);
  const stop = new Error('stop after recording a resume');
  const record = readFileSync(file(fx, 'run.json'));
  await assert.rejects(resume(fx, { event(point) { if (point === 'after-resume-file') throw stop; } }), { message: stop.message });
  assert.deepEqual(saved(fx, 'resume-1.json'), { at: NOW.toISOString(), next: 'read' });
  assert.deepEqual(readFileSync(file(fx, 'run.json')), record);
  assert.equal(checkRunTicket(fx.tickets.step, 'run_step', fx.options).reason, undefined);
  assert.equal((await resume(fx)).resumed, true);
  assert.deepEqual(await resume(fx), { refusal: 'no-resume-left' });
});

test('a third resume is refused with no-resume-left', async t => {
  const fx = fixture(t);
  assert.equal((await resume(fx)).resumed, true);
  assert.equal((await resume(fx)).resumed, true);
  const before = snapshot(fx.vault);
  assert.deepEqual(await resume(fx), { refusal: 'no-resume-left' });
  assert.deepEqual(snapshot(fx.vault), before);
});

test('a resume gives one lane for each slot and a breadth, and keeps the evidence calls already counted', { timeout: 20000 }, async t => {
  const fx = fixture(t, { slots: 2 });
  assert.equal(await handIn(fx, fx.tickets.readers[1], EMPTY), ACCEPTED);
  await finishSources(fx);
  const marker = file(fx, 'evidence-count.json');
  writeFileSync(marker, '300\n');
  const cli = await launcher(fx, [fx.runKey, '--vault', fx.vault]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stderr, '');
  assert.equal(cli.stdout.trimEnd().split('\n').length, 1);
  const reply = JSON.parse(cli.stdout);
  assert.equal(reply.question, QUESTION);
  assert.equal(reply.version, 5);
  assert.equal(reply.runKey, fx.runKey);
  assert.ok(reply.values.domain.includes('security'));
  assert.deepEqual(reply.slots, ['handed-in', 'empty']);
  assert.deepEqual(reply.lanes, ['any kind of source that bears on the question', 'any kind of source that bears on the question']);
  assert.equal(reply.pagesPerLane, 2);
  assert.equal(await call(fx, 'read_evidence', { ticket: reply.tickets.judge, view: 'list' }), 'refused: call-limit');
  assert.equal(readFileSync(marker, 'utf8'), '300\n');
});

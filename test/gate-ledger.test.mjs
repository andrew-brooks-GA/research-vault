import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run as gate } from '../bin/commands/gate.ts';
import { recordFit, fitSubject } from '../bin/lib/fit.ts';
import { inspectLedger, LEDGER_FILENAME, readLedgerState } from '../bin/lib/gate-ledger.ts';
import { shortState, shortSubject } from '../bin/lib/short-checks.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { exportWorkspace } from '../bin/lib/teach-export.ts';
import { fixtureVault, gateReplyText, REPO_ROOT, testEnv, tmpVault, vaultSnapshot, watchFileOpens } from './helpers.mjs';

const LOCK = '.research-vault-ledger.lock';
const hash = text => createHash('sha256').update(text).digest('hex');

function fixture(t) {
  const root = realpathSync(tmpVault('rv-ledger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'research'));
  assert.equal(realpathSync(vault), vault);
  const ledger = join(root, LEDGER_FILENAME);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', gates: { globs: ['*.md'] },
  }));
  return { root, vault, ledger };
}

function passedDraft({ root, ledger }, file, body) {
  writeFileSync(join(root, file), body);
  appendFileSync(ledger, JSON.stringify({ event: 'claims', file, verdict: 'PASS', sha256: hash(body) }) + '\n');
}

async function ledgerOpens(t, file, action) {
  return (await watchFileOpens(t, action)).filter(([, path]) => path === file).length;
}

function captureGate(cwd, ...words) {
  const manual = words.at(-1) === '--manual';
  if (manual) words.pop();
  const output = { stdout: '', stderr: '' };
  return async t => {
    const mocks = ['stdout', 'stderr'].map(stream =>
      t.mock.method(process[stream], 'write', text => { output[stream] += text; return true; }));

    try { return { status: await gate({ _: ['gate', ...words], cwd, check: true, ...(manual && { manual: true }) }), ...output }; }
    finally { mocks.forEach(mock => mock.mock.restore()); }
  };
}

test('a cut ledger line that names a file hides the verdicts recorded before it', async t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'draft.md', 'Reviewed draft\n');
  appendFileSync(ctx.ledger, '{"file":"draft.md","event":');
  const result = await captureGate(ctx.root, 'status', 'draft.md')(t);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^draft\.md: none \(ledger line 2 cannot be read\)/);
});

test("a cut ledger line that names one file leaves another file's verdict standing", t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'first.md', 'First draft\n');
  passedDraft(ctx, 'second.md', 'Second draft\n');
  appendFileSync(ctx.ledger, '{"event":"claims","file":"first.md","verdict":');
  assert.equal(teachGate.gateStatus(ctx.root, 'second.md').verdict, 'PASS');
});

test('a cut ledger line that names no file hides the earlier verdicts of every file', t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'first.md', 'First draft\n');
  passedDraft(ctx, 'second.md', 'Second draft\n');
  appendFileSync(ctx.ledger, '{"event":"claims","file":"first');
  assert.deepEqual(['first.md', 'second.md'].map(file => teachGate.gateStatus(ctx.root, file).verdict), [null, null]);
});

test('a damaged line whose scan throws hides earlier approvals for every draft', t => {
  const ctx = fixture(t);
  const files = ['first.md', 'second.md'];
  files.forEach(file => passedDraft(ctx, file, '# Reviewed draft\n'));
  for (const file of files) assert.equal(teachGate.gateStatus(ctx.root, file).verdict, 'PASS');

  const raw = '{"unreadable":';
  appendFileSync(ctx.ledger, raw);
  const before = readFileSync(ctx.ledger);
  // Inject the scanner's stack overflow without depending on the engine's stack size.
  const originalExec = RegExp.prototype.exec;
  const scan = t.mock.method(RegExp.prototype, 'exec', function (text) {
    if (text === raw) throw new RangeError('Maximum call stack size exceeded');
    return originalExec.call(this, text);
  });
  let statuses;
  try { statuses = files.map(file => teachGate.gateStatus(ctx.root, file)); }
  finally { scan.mock.restore(); }
  for (const status of statuses) {
    assert.equal(status.verdict, null);
    assert.equal(status.damaged, 3);
  }
  assert.deepEqual(readFileSync(ctx.ledger), before);
});

test('a format-2 row with a field of the wrong type is a damaged line', t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'draft.md', 'Reviewed draft\n');
  appendFileSync(ctx.ledger, '\n{"format":2,"event":"claims","file":"draft.md","verdict":"PASS","units":[]}');
  assert.deepEqual(inspectLedger(ctx.root).damagedLines, [3]);
  assert.equal(teachGate.gateStatus(ctx.root, 'draft.md').verdict, null);
});

const ledgerModule = new URL('../bin/lib/gate-ledger.ts', import.meta.url).href;
const writerModule = new URL('../bin/lib/writer-lock.ts', import.meta.url).href;

function launch(t, root, name, body) {
  const output = join(root, name + '.out');
  const errors = join(root, name + '.err');
  const descriptors = [openSync(output, 'w'), openSync(errors, 'w')];
  let child;
  try {
    const source = `
      import assert from 'node:assert/strict';
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { ledgerTransaction } from ${JSON.stringify(ledgerModule)};
      const root = process.argv[1];
      const marker = name => join(root, name);
      const pause = new Int32Array(new SharedArrayBuffer(4));
      ${body}
    `;
    child = spawn(process.execPath, ['--input-type=module', '--eval', source, root], {
      env: testEnv(), stdio: ['ignore', ...descriptors], timeout: 7000, killSignal: 'SIGKILL',
    });
  } finally {
    descriptors.forEach(closeSync);
  }
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return once(child, 'exit').then(([status, signal]) => {
    const stderr = readFileSync(errors, 'utf8');
    assert.equal(status, 0, `${name} status=${status} signal=${signal} stderr=${stderr}`);
    return readFileSync(output, 'utf8');
  });
}

test('while one process is inside a ledger transaction another does not enter its decision', { timeout: 10_000 }, async t => {
  const { root, ledger } = fixture(t);
  const first = launch(t, root, 'first', `
    ledgerTransaction(root, () => {
      writeFileSync(marker('first-entered'), '');
      const deadline = performance.now() + 3000;
      while (!existsSync(marker('second-ready')) && performance.now() < deadline) Atomics.wait(pause, 0, 0, 10);
      assert.ok(existsSync(marker('second-ready')), 'second process reached the transaction');
      const window = performance.now() + 500;
      while (!existsSync(marker('second-entered')) && performance.now() < window) Atomics.wait(pause, 0, 0, 10);
      assert.equal(existsSync(marker('second-entered')), false, 'second decision must wait');
      return { event: 'first' };
    });
  `);
  const second = launch(t, root, 'second', `
    const deadline = performance.now() + 3000;
    while (!existsSync(marker('first-entered')) && performance.now() < deadline) Atomics.wait(pause, 0, 0, 10);
    assert.ok(existsSync(marker('first-entered')), 'first process reached its decision');
    writeFileSync(marker('second-ready'), '');
    ledgerTransaction(root, state => {
      writeFileSync(marker('second-entered'), '');
      assert.deepEqual(state.rows, [{ row: { event: 'first' }, line: 1 }]);
      return { event: 'second' };
    });
  `);
  await Promise.all([first, second]);
  assert.equal(readFileSync(ledger, 'utf8'), '{"event":"first"}\n{"event":"second"}\n');
});

test('a transaction that waits past its limit appends nothing and names the lock folder', async t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'draft.md', 'Reviewed draft\n');
  mkdirSync(join(ctx.root, LOCK));
  writeFileSync(join(ctx.root, LOCK, 'owner.json'), '{"unknown":"holder"}\n');
  writeFileSync(join(ctx.root, 'GATE-LOG.md'), '## Decision\n');
  const before = vaultSnapshot(ctx.root);
  let now = 0;
  const clock = t.mock.method(performance, 'now', () => (now += 10_000));
  const sleep = t.mock.method(Atomics, 'wait', () => {
    assert.ok(now <= 30_000, 'waiting stops at the deadline');
    return 'timed-out';
  });
  const result = await captureGate(ctx.root, 'record', 'draft.md', 'MERIT', 'Decision', '--manual')(t);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(join(ctx.root, LOCK)), result.stderr);
  assert.deepEqual(vaultSnapshot(ctx.root), before);
  assert.ok(clock.mock.callCount() >= 3);
  assert.equal(sleep.mock.callCount(), 1);
});

test("a transaction inside the vault's writer lock completes", { timeout: 10_000 }, async t => {
  const { vault } = fixture(t);
  await launch(t, vault, 'nested', `
    const { tryLock, writerLockPlace } = await import(${JSON.stringify(writerModule)});
    const held = tryLock(writerLockPlace(root), 'fixture', new Date());
    assert.equal(held.stage, undefined);
    try {
      ledgerTransaction(root, () => ({ event: 'nested' }));
      assert.equal(readFileSync(marker(${JSON.stringify(LEDGER_FILENAME)}), 'utf8'), '{"event":"nested"}\\n');
    } finally { held.release(); }
  `);
});

function lessons(ctx, count, content) {
  mkdirSync(join(ctx.root, 'lessons'));
  writeFileSync(join(ctx.root, 'MISSION.md'), '# Mission\n');
  const names = Array.from({ length: count }, (_, index) => `000${index + 1}-lesson`);
  const path = names.map((id, index) => `${index + 1}. Lesson ${index + 1} | after: ${index || 'floor'} | lesson: ${id}`).join('\n');
  writeFileSync(join(ctx.root, 'PATH.md'), `# Path\n\n${path}\n`);
  return names.map(id => {
    const file = join(ctx.root, 'lessons', id + '.html');
    writeFileSync(file, content);
    assert.ok(fitSubject(file), 'the lesson must have a fit check');
    assert.equal(recordFit(ctx.root, fitSubject(file)).verdict, 'FITS');
    return file;
  });
}

test('gate status opens the ledger once for a draft with 200 units, 100 of them passed in older rows', async t => {
  const ctx = fixture(t);
  const paragraphs = Array.from({ length: 199 }, (_, index) => `<p>Fact ${index}</p>`);
  const [page] = lessons(ctx, 1, `<html><body><section data-block="fact">${paragraphs.join('')}</section></body></html>\n`);
  for (const [index, text] of paragraphs.slice(0, 100).entries()) {
    appendFileSync(ctx.ledger, JSON.stringify({
      event: 'claims', file: 'lessons/0001-lesson.html', verdict: 'PASS', sha256: hash('Earlier draft'),
      units: { [`fact:${index}`]: hash(text) },
    }) + '\n');
  }
  const status = captureGate(ctx.root, 'status', page);
  assert.equal(await ledgerOpens(t, ctx.ledger, async () => {
    const result = await status(t);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /changed units: fact:100,/);
    assert.match(result.stdout, /fit: FITS/);
  }), 1);
});

function git(root, ...args) {
  const errorPath = join(root, 'git.stderr');
  const stderr = openSync(errorPath, 'w');
  let result;
  try { result = spawnSync('git', args, { cwd: root, env: testEnv(), stdio: ['ignore', 'ignore', stderr], timeout: 5000 }); }
  finally { closeSync(stderr); }
  assert.equal(result.status, 0, `git ${args[0]} status=${result.status} signal=${result.signal} stderr=${readFileSync(errorPath, 'utf8')} error=${result.error}`);
}

test('gate staged opens the ledger once for three staged drafts of one binding', { timeout: 20_000 }, async t => {
  const ctx = fixture(t);
  const files = ['one.md', 'two.md', 'three.md'];
  for (const file of files) passedDraft(ctx, file, file + '\n');
  git(ctx.root, 'init', '-q');
  git(ctx.root, 'add', '--', ...files);
  const staged = captureGate(ctx.root, 'staged');
  assert.equal(await ledgerOpens(t, ctx.ledger, async () => {
    const result = await staged(t);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n').sort(), files.map(file => file + ': PASS').sort());
  }), 1);
});

test('teach export opens the ledger once for a course with three lessons', async t => {
  const ctx = fixture(t);
  const html = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'short-examples', 'reading.html'), 'utf8');
  mkdirSync(join(ctx.root, 'short'));
  writeFileSync(join(ctx.root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(ctx.root, 'short', 'index.html'), '<title>Course</title>');
  for (const index of [1, 2, 3]) passedDraft(ctx, `short/000${index}-lesson.html`, html);
  assert.equal(await ledgerOpens(t, ctx.ledger, () => {
    const result = exportWorkspace(ctx.root, { vaultPath: ctx.vault });
    assert.equal(result.code, 0, JSON.stringify(result.lines));
    assert.ok(result.files.has('short/0003-lesson.html'));
  }), 1);
});

test('the state of a short page opens the ledger once', async t => {
  const ctx = fixture(t);
  const page = 'short/0001-page.html';
  const html = '<html><body><p>Read.</p></body></html>\n';
  mkdirSync(join(ctx.root, 'short'));
  writeFileSync(join(ctx.root, 'MISSION.md'), '# Mission\n');
  passedDraft(ctx, page, html);
  const subject = shortSubject(join(ctx.root, page));
  assert.ok(subject);
  assert.equal(await ledgerOpens(t, ctx.ledger, () => {
    assert.equal(shortState(subject, ctx.vault, Buffer.from(html)).claims, 'PASS');
  }), 1);
});

test('two processes that record one reply at once leave one row', { timeout: 15_000 }, async t => {
  const ctx = fixture(t);
  const file = join(ctx.root, 'draft.md');
  writeFileSync(file, '# Claim\n');
  const read = await captureGate(ctx.root, 'evidence', file)(t);
  assert.equal(read.status, 0, read.stderr);
  const expect = /^review hash: ([a-f0-9]{64})$/m.exec(read.stdout)?.[1];
  assert.ok(expect);
  const reply = gateReplyText({ reviewHash: expect, units: [{ unit: 'sec:claim', handle: 'u1' }] });
  const module = new URL('../bin/lib/teach-gate.ts', import.meta.url).href;
  const body = name => `
    const { teachGate } = await import(${JSON.stringify(module)});
    writeFileSync(marker(${JSON.stringify(name)}), '');
    const deadline = performance.now() + 5000;
    while (!(existsSync(marker('one-ready')) && existsSync(marker('two-ready'))) && performance.now() < deadline) {
      Atomics.wait(pause, 0, 0, 10);
    }
    assert.ok(existsSync(marker('one-ready')) && existsSync(marker('two-ready')));
    const result = teachGate.record(root, marker('draft.md'), marker('research'), {
      extra: [], expect: ${JSON.stringify(expect)}, reply: Buffer.from(${JSON.stringify(reply)}),
    });
    assert.equal(result.status, 0, result.text);
    console.log(result.text);
  `;
  const outputs = await Promise.all([launch(t, ctx.root, 'one', body('one-ready')), launch(t, ctx.root, 'two', body('two-ready'))]);
  assert.equal(outputs.filter(text => text.includes('already recorded')).length, 1);
  assert.deepEqual(inspectLedger(ctx.root).rows.map(row => row.verdict), ['PASS']);
});

test('a ledger of old rows keeps its bytes through gate status, gate staged and gate evidence', async t => {
  const ctx = fixture(t);
  passedDraft(ctx, 'draft.md', '# Draft\n');
  git(ctx.root, 'init', '-q');
  git(ctx.root, 'add', 'draft.md');
  const before = readFileSync(ctx.ledger);
  for (const words of [['status', 'draft.md'], ['staged'], ['evidence', 'draft.md']]) {
    const result = await captureGate(ctx.root, ...words)(t);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(ctx.ledger), before);
  }
});

test('a damaged ledger line trims at most a linear amount of text', t => {
  const { root, ledger } = fixture(t);
  const raw = '{' + ' '.repeat(1024) + '"other"'.repeat(1024) + ',"file":"draft.md","event":';
  writeFileSync(ledger, raw);
  let trimmed = 0;
  const originalTrim = String.prototype.trim;
  const trim = t.mock.method(String.prototype, 'trim', function () {
    trimmed += this.length;
    return originalTrim.call(this);
  });
  let damaged;
  try { ({ damaged } = readLedgerState(root)); }
  finally { trim.mock.restore(); }
  assert.deepEqual(damaged, [{ line: 1, file: 'draft.md' }]);
  assert.ok(trimmed <= 2 * raw.length, `trim examined ${trimmed} code units in a ${raw.length}-code-unit line`);
});

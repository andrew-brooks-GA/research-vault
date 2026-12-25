// Spec 58 part one, plan step 2: the version-2 run record and readRunState, the one reader of a version-2
// run's files of the review-first flow. The files are written by hand here: the steps that make them come later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun, readRun } from '../bin/lib/research-run.ts';

// Loaded inside each test that needs it, so the tests of the run record run on a revision without the file.
const readState = async (...args) => (await import('../bin/lib/research-state.ts')).readRunState(...args);

const NOW = new Date('2026-01-01T00:00:00.000Z');
const CHOICES = { question: 'Why?', slots: 1, storeText: false, liveCheck: false };
const RUN_KEY_BYTES = Buffer.from('abcdef012345', 'hex');
const RUN_KEY = 'run-abcdef012345';
const RECEIPT = `${RUN_KEY}-publication.json`;
const HASH = 'a'.repeat(64);

function fixture(t, options) {
  const root = mkdtempSync(join(tmpdir(), 'rv-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = realpathSync(root) + '/vault';
  mkdirSync(vault);
  const created = createRun(vault, CHOICES, NOW, RUN_KEY_BYTES, options);
  const run = join(vault, '.research-tasks', created.runKey);
  mkdirSync(join(vault, '.capture-operations'));
  return { root: realpathSync(root), vault, run, created, operations: join(vault, '.capture-operations') };
}
const put = (folder, name, value) => writeFileSync(join(folder, name), typeof value === 'string' ? value : JSON.stringify(value) + '\n');
// Every file of the flow, in the order the run writes them.
const FILES = {
  proposal: ['proposal-1.json', { claims: [] }],
  inputs: ['inputs-1.json', { proposal: HASH }],
  plan: ['plan-1.json', [{ type: 'note', title: 'A note' }]],
  candidate: ['candidate-1.json', { entries: [] }],
  planResult: ['plan-result-1.json', { status: 'complete', candidate: HASH }],
  verdict: ['verdict.json', { candidate: HASH }],
  record: ['publication.json', { rows: [{ id: 'one' }] }],
  receipt: [RECEIPT, { phase: 'complete' }],
  ledgerNote: ['ledger-row.json', { run: RUN_KEY }],
  result: ['publication-result.json', { publication: 'complete' }],
};
const folderOf = (fx, key) => key === 'receipt' ? fx.operations : fx.run;
function writeFlow(fx, upTo = 'result') {
  for (const [key, [name, value]] of Object.entries(FILES)) {
    put(folderOf(fx, key), name, value);
    if (key === upTo) return;
  }
}
function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
    return stat.isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}

test('createRun writes a version-2 record when asked, and readRun reads it', t => {
  const fx = fixture(t, { version: 2 });
  assert.equal(fx.created.version, 2);
  assert.equal(JSON.parse(readFileSync(join(fx.run, 'run.json'), 'utf8')).schemaVersion, 2);
  assert.equal(readRun(fx.vault, RUN_KEY).schemaVersion, 2);
});

test('createRun writes a version-1 record when no version is asked for', t => {
  const fx = fixture(t);
  assert.equal(fx.created.version, 1);
  assert.equal(readRun(fx.vault, RUN_KEY).schemaVersion, 1);
});

test('readRun refuses a record of version 3', t => {
  const fx = fixture(t, { version: 2 });
  const path = join(fx.run, 'run.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), schemaVersion: 3 }));
  assert.throws(() => readRun(fx.vault, RUN_KEY), /invalid research run/);
});

test('readRunState of a run with none of the flow\'s files gives the first slot and nothing else', async t => {
  const fx = fixture(t, { version: 2 });
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { slot: 1 });
});

test('readRunState returns every file of a finished flow as it was written, and writes nothing', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx);
  const before = snapshot(fx.root);
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), {
    slot: 1, inputs: { proposal: HASH }, plan: [{ type: 'note', title: 'A note' }], candidate: { entries: [] },
    planResult: { status: 'complete', candidate: HASH }, verdict: { candidate: HASH }, record: { rows: [{ id: 'one' }] },
    receipt: { phase: 'complete' }, ledgerNote: { run: RUN_KEY }, result: { publication: 'complete' },
  });
  assert.deepEqual(snapshot(fx.root), before);
});

test('readRunState reads the newest proposal slot that has a file of the flow', async t => {
  const fx = fixture(t, { version: 2 });
  put(fx.run, 'proposal-1.json', { claims: [] });
  put(fx.run, 'inputs-1.json', { proposal: HASH });
  put(fx.run, 'proposal-2.json', { claims: [] });
  put(fx.run, 'inputs-2.json', { proposal: 'b'.repeat(64) });
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { slot: 2, inputs: { proposal: 'b'.repeat(64) } });
});

for (const key of ['candidate', 'verdict', 'record', 'result', 'receipt']) {
  const [name] = FILES[key];
  for (const [damage, bytes] of [['cut short', '{"entries":'], ['valid JSON of the wrong kind', '"text"\n'], ['empty', '']]) {
    test(`readRunState gives state-io, and does not throw, for a ${key} file that is ${damage}`, async t => {
      const fx = fixture(t, { version: 2 });
      writeFlow(fx);
      put(folderOf(fx, key), name, bytes);
      assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: name });
    });
  }
  test(`readRunState gives state-io for a ${key} file that is a link, and leaves the file it points to alone`, async t => {
    const fx = fixture(t, { version: 2 });
    writeFlow(fx);
    const outside = join(fx.root, `outside-${name}`);
    writeFileSync(outside, JSON.stringify(FILES[key][1]) + '\n');
    unlinkSync(join(folderOf(fx, key), name));
    symlinkSync(outside, join(folderOf(fx, key), name));
    const before = snapshot(fx.root);
    assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: name });
    assert.deepEqual(snapshot(fx.root), before);
  });
}

test('readRunState gives state-io for a stored plan that is not a list', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx, 'plan');
  put(fx.run, 'plan-1.json', { type: 'note' });
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: 'plan-1.json' });
});

// Each file needs the files written before it. [the file present, the file removed, the file the fault names]
for (const [present, removed, named] of [
  ['inputs', 'proposal', 'inputs-1.json'],
  ['plan', 'inputs', 'plan-1.json'],
  ['candidate', 'plan', 'candidate-1.json'],
  ['planResult', 'candidate', 'plan-result-1.json'],
  ['verdict', 'planResult', 'verdict.json'],
  ['record', 'verdict', 'publication.json'],
  ['receipt', 'record', RECEIPT],
  ['ledgerNote', 'receipt', 'ledger-row.json'],
  ['result', 'record', 'publication.json'],
]) {
  test(`readRunState gives state-io when ${present} is there and ${removed} is missing`, async t => {
    const fx = fixture(t, { version: 2 });
    writeFlow(fx, present);
    unlinkSync(join(folderOf(fx, removed), FILES[removed][0]));
    const state = await readState(fx.vault, fx.run, RUN_KEY);
    assert.equal(state.fault, 'state-io');
    // With several files after the missing one, the fault names the first that needs it, in the order read.
    if (present !== 'result') assert.equal(state.file, named);
  });
}

test('readRunState accepts an interruption: a candidate with no plan result yet', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx, 'candidate');
  const state = await readState(fx.vault, fx.run, RUN_KEY);
  assert.deepEqual(Object.keys(state).sort(), ['candidate', 'inputs', 'plan', 'slot']);
});

test('readRunState gives state-io for a complete result with no publication record', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx, 'verdict');
  put(fx.run, 'publication-result.json', { publication: 'complete' });
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: 'publication-result.json' });
});

test('readRunState gives state-io for a nothing-selected result with no publication record', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx, 'verdict');
  put(fx.run, 'publication-result.json', { publication: 'nothing-selected' });
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: 'publication-result.json' });
});

test('readRunState accepts a needs-repair result with no publication record', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx, 'verdict');
  put(fx.run, 'publication-result.json', { publication: 'needs-repair', code: 'destination-changed' });
  const state = await readState(fx.vault, fx.run, RUN_KEY);
  assert.deepEqual(state.result, { publication: 'needs-repair', code: 'destination-changed' });
  assert.equal(state.record, undefined);
});

test('readRunState gives state-io for a receipt that is a link to a file inside the vault', async t => {
  const fx = fixture(t, { version: 2 });
  writeFlow(fx);
  const inside = join(fx.operations, 'another-operation.json');
  writeFileSync(inside, JSON.stringify(FILES.receipt[1]) + '\n');
  unlinkSync(join(fx.operations, RECEIPT));
  symlinkSync(inside, join(fx.operations, RECEIPT));
  const before = snapshot(fx.root);
  assert.deepEqual(await readState(fx.vault, fx.run, RUN_KEY), { fault: 'state-io', file: RECEIPT });
  assert.deepEqual(snapshot(fx.root), before);
});

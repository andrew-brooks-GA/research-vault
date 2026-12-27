// Spec 58 part one: the capture operation with a frozen selection. A protected run hands in the ids, paths and
// fingerprints its review decided on, and the operation writes only when what it renders under its lock is those.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureOperation } from '../bin/lib/capture-operation.ts';

const NOW = '2026-11-13';
const PLAN = [{ type: 'question', title: 'First' }, { type: 'question', title: 'Second' }];
const tagged = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rv-frozen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault'), path = join(root, 'plan.json');
  mkdirSync(vault);
  writeFileSync(path, JSON.stringify(PLAN));
  return { root, vault, path, run: (frozen, key = 'frozen_key') => captureOperation(vault, path, key, { now: NOW, ...(frozen ? { frozen } : {}) }) };
}
function everyFile(folder) {
  return readdirSync(folder, { recursive: true }).sort().map(name => {
    const path = join(folder, name);
    return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}
// The rows of the plan as an unfrozen operation writes them in another vault: the reviewed ids, paths and bytes.
async function reviewedRows(t) {
  const other = fixture(t);
  const done = await other.run(undefined, 'reference_key');
  assert.deepEqual(done.errors, []);
  return done.operation.results.map(({ id, path }) => ({ id, path, fingerprint: tagged(readFileSync(join(other.vault, path))) }));
}

test('a frozen operation writes the entries when what it renders is what was reviewed', async t => {
  const fx = fixture(t), rows = await reviewedRows(t);
  const done = await fx.run(rows);
  assert.deepEqual(done.errors, []);
  assert.deepEqual(rows.map(row => tagged(readFileSync(join(fx.vault, row.path)))), rows.map(row => row.fingerprint));
});

for (const [what, change] of [
  ['another fingerprint for one entry', rows => { rows[1].fingerprint = 'sha256:' + 'a'.repeat(64); }],
  ['another id for one entry, its path left', rows => { rows[1].id = '2026-11-13-other'; }],
  ['another path for one entry, its id left', rows => { rows[1].path = 'questions/2026-11-13-other.md'; }],
  ['one entry fewer than the plan renders', rows => { rows.pop(); }],
]) {
  test(`a frozen operation whose rows have ${what} is INPUT_CHANGED and writes nothing, not even a receipt`, async t => {
    const fx = fixture(t), rows = await reviewedRows(t);
    change(rows);
    const before = everyFile(fx.vault).filter(([name]) => !name.startsWith('.capture-operations'));
    const refused = await fx.run(rows);
    assert.deepEqual(refused.errors.map(({ code, index }) => ({ code, index })), [{ code: 'INPUT_CHANGED', index: -1 }]);
    assert.deepEqual(everyFile(fx.vault).filter(([name]) => !name.startsWith('.capture-operations')), before);
    assert.equal(existsSync(join(fx.vault, 'questions')), false);
    assert.equal(existsSync(join(fx.vault, '.capture-operations', 'frozen_key.json')), false);
  });
}

test('a frozen operation that is resumed checks its receipt against the reviewed rows again', async t => {
  const fx = fixture(t), rows = await reviewedRows(t);
  // A first run is stopped after it wrote the first entry.
  let published = 0;
  await captureOperation(fx.vault, fx.path, 'frozen_key', { now: NOW, frozen: rows, event: name => { if (name === 'published' && ++published === 1) throw new Error('stopped'); } });
  assert.equal(existsSync(join(fx.vault, rows[1].path)), false);
  // The first run got as far as one entry and a receipt that is not complete: the next call resumes it.
  assert.equal(tagged(readFileSync(join(fx.vault, rows[0].path))), rows[0].fingerprint);
  const receipt = join(fx.vault, '.capture-operations', 'frozen_key.json');
  assert.notEqual(JSON.parse(readFileSync(receipt, 'utf8')).phase, 'complete');
  const kept = readFileSync(receipt);
  const other = structuredClone(rows);
  other[1].fingerprint = 'sha256:' + 'a'.repeat(64);
  assert.deepEqual((await fx.run(other)).errors.map(({ code }) => code), ['INPUT_CHANGED']);
  assert.equal(existsSync(join(fx.vault, rows[1].path)), false);
  assert.deepEqual(readFileSync(receipt), kept);
  assert.equal(tagged(readFileSync(join(fx.vault, rows[0].path))), rows[0].fingerprint);
  assert.deepEqual((await fx.run(rows)).errors, []);
  assert.equal(tagged(readFileSync(join(fx.vault, rows[1].path))), rows[1].fingerprint);
});

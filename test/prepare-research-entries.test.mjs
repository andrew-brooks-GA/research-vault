// Spec 58 part one, plan step 1: preparation of a research plan's entries, split out of the capture operation.
// The expected ids, paths and file bytes below are written out by hand. Neither prepareResearchEntries nor
// captureOperation computes them, so each is checked against the same literals and neither is the other's oracle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsDefault, * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { put } from './helpers.mjs';
import { captureOperation } from '../bin/lib/capture-operation.ts';

// Loaded inside each test that needs it: on a revision without the export, the tests of captureOperation still run.
const prepare = async (...args) => (await import('../bin/lib/capture-operation.ts')).prepareResearchEntries(...args);

const NOW = '2026-11-13';
const SOURCE = '2026-11-12-cache-manual';
const tags = { domain: ['software-engineering'], topics: ['caching'], byId: 'research-plan' };
const QUESTION = { type: 'question', title: 'Does the cache keep entries after restart', question: 'Does the cache keep its entries after a restart?',
  state: 'open', related: [SOURCE], body: 'The manual does not say.', ...tags };
const FIRST_NOTE = { type: 'note', title: 'Cache evicts least recently used entries', summary: 'The cache evicts the least recently used entry first.',
  confidence: 'high', sources: [SOURCE], body: 'The manual names the eviction order.', ...tags };
const SECOND_NOTE = { type: 'note', title: 'Cache size limit defaults to 100 entries', summary: 'The default size limit is 100 entries.',
  confidence: 'medium', sources: [SOURCE], body: 'The manual gives the default.', ...tags };
const SYNTHESIS = { type: 'synthesis', title: 'What the cache retains', summary: 'The cache keeps at most 100 entries and evicts the least recently used.',
  confidence: 'medium', synthesisBasis: 'interpretive', question: 'What does the cache retain?',
  contributingIds: ['2026-11-13-cache-evicts-least-recently-used-entries', '2026-11-13-cache-size-limit-defaults-100-entries',
    '2026-11-13-does-cache-keep-entries-after-restart', SOURCE],
  body: '## Answer\n\nAt most 100 entries, least recently used evicted first.', ...tags };
const PLAN = [QUESTION, FIRST_NOTE, SECOND_NOTE, SYNTHESIS];

const VERIFICATION = `verifications:
  - date: 2026-11-13
    by_type: agent
    by_id: research-plan
    method: captured
    result: confirmed
    notes: ""
`;
const EXPECTED = [
  { id: '2026-11-13-does-cache-keep-entries-after-restart', path: 'questions/2026-11-13-does-cache-keep-entries-after-restart.md', text: `---
title: Does the cache keep entries after restart
type: question
created: 2026-11-13
domain: [software-engineering]
stage: raw
topics: [caching]
status: active
related: [2026-11-12-cache-manual]
volatility: slow
${VERIFICATION}question: Does the cache keep its entries after a restart?
state: open
---
# Does the cache keep entries after restart

The manual does not say.
` },
  { id: '2026-11-13-cache-evicts-least-recently-used-entries', path: 'notes/2026-11-13-cache-evicts-least-recently-used-entries.md', text: `---
title: Cache evicts least recently used entries
type: note
created: 2026-11-13
domain: [software-engineering]
stage: distilled
topics: [caching]
status: active
related: []
volatility: slow
${VERIFICATION}summary: The cache evicts the least recently used entry first.
sources: [2026-11-12-cache-manual]
confidence: high
---
# Cache evicts least recently used entries

The manual names the eviction order.
` },
  { id: '2026-11-13-cache-size-limit-defaults-100-entries', path: 'notes/2026-11-13-cache-size-limit-defaults-100-entries.md', text: `---
title: Cache size limit defaults to 100 entries
type: note
created: 2026-11-13
domain: [software-engineering]
stage: distilled
topics: [caching]
status: active
related: []
volatility: slow
${VERIFICATION}summary: The default size limit is 100 entries.
sources: [2026-11-12-cache-manual]
confidence: medium
---
# Cache size limit defaults to 100 entries

The manual gives the default.
` },
  { id: '2026-11-13-what-cache-retains', path: 'synthesis/2026-11-13-what-cache-retains.md', text: `---
title: What the cache retains
type: synthesis
created: 2026-11-13
domain: [software-engineering]
stage: synthesized
topics: [caching]
status: active
related: []
volatility: slow
${VERIFICATION}summary: The cache keeps at most 100 entries and evicts the least recently used.
contributing_ids: [2026-11-13-cache-evicts-least-recently-used-entries, 2026-11-13-cache-size-limit-defaults-100-entries, 2026-11-13-does-cache-keep-entries-after-restart, 2026-11-12-cache-manual]
question: What does the cache retain?
synthesis_basis: interpretive
confidence: medium
---
# What the cache retains

## Answer

At most 100 entries, least recently used evicted first.
` },
];
const SECOND_NOTE_POSITION = PLAN.indexOf(SECOND_NOTE);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function vaultWithSource(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'rv-prepare-')), vault = join(root, 'vault');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(vault);
  put(vault, 'source', SOURCE, { source_url: 'https://example.com/cache', source_type: 'article' });
  return { root, vault };
}
function everyFile(folder) {
  const found = new Map();
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    found.set(relative(folder, path), entry.isFile() ? fs.readFileSync(path).toString('hex') : 'folder');
  }
  return found;
}
function publish(root, vault, plan) {
  const path = join(root, 'plan.json');
  fs.writeFileSync(path, JSON.stringify(plan));
  return captureOperation(vault, path, 'publish_key', { now: NOW });
}

test('prepareResearchEntries gives each entry of a research plan its written-out id, path, bytes and hash', async t => {
  const { vault } = vaultWithSource(t);
  const prepared = await prepare(vault, PLAN, { now: NOW });
  assert.deepEqual(prepared.errors, []);
  assert.deepEqual(prepared.entries.map(entry => ({ ...entry, bytes: entry.bytes.toString('utf8') })),
    EXPECTED.map(({ id, path, text }, index) => ({ index, id, path, bytes: text, sha256: sha256(Buffer.from(text)), exists: false })));
});

// A compatibility check: it holds before prepareResearchEntries exists. With the test above it shows that
// preparation and publication write the same bytes, each against the literals.
test('captureOperation publishes the same research plan as the same written-out bytes', async t => {
  const { root, vault } = vaultWithSource(t);
  const published = await publish(root, vault, PLAN);
  assert.deepEqual(published.errors, []);
  for (const { path, text } of EXPECTED) assert.equal(fs.readFileSync(join(vault, path), 'utf8'), text, path);
});

// A compatibility check as well: leaving entries out of a plan does not change the bytes of the one kept.
test('captureOperation publishes one note of the plan alone as the bytes it has in the whole plan', async t => {
  const { root, vault } = vaultWithSource(t);
  const published = await publish(root, vault, [SECOND_NOTE]);
  assert.deepEqual(published.errors, []);
  const expected = EXPECTED[SECOND_NOTE_POSITION];
  assert.equal(fs.readFileSync(join(vault, expected.path), 'utf8'), expected.text);
});

test('prepareResearchEntries changes no file of the vault and makes no receipt and no lock', async t => {
  const { vault } = vaultWithSource(t);
  const before = everyFile(vault);
  const prepared = await prepare(vault, PLAN, { now: NOW });
  assert.equal(prepared.entries.length, PLAN.length);
  assert.deepEqual(everyFile(vault), before);
  assert.equal(fs.existsSync(join(vault, '.capture-operations')), false);
});

test('prepareResearchEntries reports an entry as existing when a file holds exactly its bytes', async t => {
  const { vault } = vaultWithSource(t);
  const expected = EXPECTED[SECOND_NOTE_POSITION];
  fs.mkdirSync(join(vault, 'notes'));
  fs.writeFileSync(join(vault, expected.path), expected.text);
  const prepared = await prepare(vault, [SECOND_NOTE], { now: NOW });
  assert.deepEqual(prepared.errors, []);
  assert.deepEqual(prepared.entries.map(entry => entry.exists), [true]);
});

test('prepareResearchEntries compares an existing file by its raw bytes, not by its decoded text', async t => {
  const { vault } = vaultWithSource(t);
  const REPLACEMENT_CHARACTER = Buffer.from([0xef, 0xbf, 0xbd]), INVALID_BYTE = Buffer.from([0xff]);
  // What makes this a test of raw comparison: the two byte sequences decode to one string.
  assert.equal(INVALID_BYTE.toString('utf8'), REPLACEMENT_CHARACTER.toString('utf8'));
  const spec = { ...SECOND_NOTE, body: `The manual gives the default${REPLACEMENT_CHARACTER.toString('utf8')}` };
  const [planned] = (await prepare(vault, [spec], { now: NOW })).entries;
  const at = planned.bytes.indexOf(REPLACEMENT_CHARACTER);
  assert.notEqual(at, -1);
  const onDisk = Buffer.concat([planned.bytes.subarray(0, at), INVALID_BYTE, planned.bytes.subarray(at + REPLACEMENT_CHARACTER.length)]);
  assert.equal(onDisk.toString('utf8'), planned.bytes.toString('utf8'));
  fs.mkdirSync(join(vault, 'notes'));
  fs.writeFileSync(join(vault, planned.path), onDisk);
  const before = everyFile(vault);
  const prepared = await prepare(vault, [spec], { now: NOW });
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: `destination conflict: ${planned.id}`, kind: 'destination' }]);
  assert.deepEqual(everyFile(vault), before);
});

test('prepareResearchEntries reports a different entry at a planned id as a destination conflict', async t => {
  const { vault } = vaultWithSource(t);
  const expected = EXPECTED[SECOND_NOTE_POSITION];
  put(vault, 'question', expected.id);
  const before = everyFile(vault);
  const prepared = await prepare(vault, [SECOND_NOTE], { now: NOW });
  assert.deepEqual(prepared.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: `destination conflict: ${expected.id}`, kind: 'destination' }]);
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(everyFile(vault), before);
});

test('prepareResearchEntries refuses a source spec', async t => {
  const { vault } = vaultWithSource(t);
  const before = everyFile(vault);
  const prepared = await prepare(vault, [{ type: 'source', title: 'A page', url: 'https://example.com/page' }], { now: NOW });
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors.map(({ code, index }) => ({ code, index })), [{ code: 'INPUT_INVALID', index: 0 }]);
  assert.deepEqual(everyFile(vault), before);
});

test('prepareResearchEntries refuses a spec with a contentFile and never opens the named file', async t => {
  const { root, vault } = vaultWithSource(t);
  const named = join(root, 'outside-content.txt');
  fs.writeFileSync(named, 'text that must not be read');
  const opened = [];
  for (const method of ['readFileSync', 'openSync']) {
    const original = fsDefault[method];
    t.mock.method(fsDefault, method, (path, ...rest) => { opened.push(String(path)); return original(path, ...rest); });
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  // The vault only: the snapshot reads files too, and the named file must stay out of the recorder's list.
  const before = everyFile(vault);
  const prepared = await prepare(vault, [{ ...SECOND_NOTE, contentFile: named }], { now: NOW });
  assert.deepEqual(everyFile(vault), before);
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors.map(({ code, index }) => ({ code, index })), [{ code: 'INPUT_INVALID', index: 0 }]);
  // The recording works: the vault's own source entry was read through the same two functions.
  assert.ok(opened.some(path => path.endsWith(`${SOURCE}.md`)), 'the recorder saw the vault being read');
  assert.equal(opened.includes(named), false);
});

test('prepareResearchEntries refuses the second of two specs that render to one id', async t => {
  const { vault } = vaultWithSource(t);
  const before = everyFile(vault);
  const prepared = await prepare(vault, [SECOND_NOTE, { ...SECOND_NOTE, body: 'Another body.' }], { now: NOW });
  assert.deepEqual(everyFile(vault), before);
  assert.deepEqual(prepared.entries.map(entry => entry.index), [0]);
  assert.deepEqual(prepared.errors.map(({ code, index }) => ({ code, index })), [{ code: 'INPUT_INVALID', index: 1 }]);
});

test('prepareResearchEntries reports a reference that names no entry, as the operation does', async t => {
  const { vault } = vaultWithSource(t);
  const before = everyFile(vault);
  const prepared = await prepare(vault, [{ ...SECOND_NOTE, sources: ['2026-11-12-no-such-source'] }], { now: NOW });
  assert.deepEqual(everyFile(vault), before);
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false,
    error: 'unresolved reference: 2026-11-12-no-such-source; use actual reused IDs when replanning', kind: 'unresolved-reference', reference: '2026-11-12-no-such-source' }]);
});

test('prepareResearchEntries resolves a reference to an entry planned before it and not to one planned after', async t => {
  const { vault } = vaultWithSource(t);
  const before = everyFile(vault);
  const backwards = await prepare(vault, [SYNTHESIS, QUESTION, FIRST_NOTE, SECOND_NOTE], { now: NOW });
  assert.deepEqual(everyFile(vault), before);
  assert.deepEqual(backwards.errors.map(({ code, index }) => ({ code, index })), [{ code: 'INPUT_INVALID', index: 0 }]);
  assert.deepEqual(backwards.entries.map(entry => entry.index), [1, 2, 3]);
});

test('prepareResearchEntries returns the schema digest in the form the operation stores in its receipt', async t => {
  const { root, vault } = vaultWithSource(t);
  const { schemaDigest } = await prepare(vault, PLAN, { now: NOW });
  const { operation } = await publish(root, vault, PLAN);
  assert.equal(schemaDigest, operation.schemaDigest);
});

// A path check builds the real layout and compares the outside location before and after (AGENTS.md).
for (const [layout, build] of [
  ['a link to a file inside the vault that holds the planned bytes', (root, vault, expected) => {
    fs.mkdirSync(join(vault, 'notes'));
    fs.mkdirSync(join(vault, 'meta'));
    fs.writeFileSync(join(vault, 'meta', 'kept-copy.md'), expected.text);
    fs.symlinkSync(join(vault, 'meta', 'kept-copy.md'), join(vault, expected.path));
  }],
  ['a link to a file outside the vault that holds the planned bytes', (root, vault, expected) => {
    fs.mkdirSync(join(vault, 'notes'));
    fs.writeFileSync(join(root, 'outside.md'), expected.text);
    fs.symlinkSync(join(root, 'outside.md'), join(vault, expected.path));
  }],
  ['in a folder that is a link to a folder outside the vault', (root, vault) => {
    fs.mkdirSync(join(root, 'outside-notes'));
    fs.symlinkSync(join(root, 'outside-notes'), join(vault, 'notes'));
  }],
]) {
  test(`prepareResearchEntries reports a destination that is ${layout} as a conflict, and reads it as no existing entry`, async t => {
    const { root, vault } = vaultWithSource(t);
    const expected = EXPECTED[SECOND_NOTE_POSITION];
    build(root, vault, expected);
    const before = everyFile(root);
    const prepared = await prepare(vault, [SECOND_NOTE], { now: NOW });
    assert.deepEqual(prepared.entries, []);
    assert.deepEqual(prepared.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: `destination conflict: ${expected.id}`, kind: 'destination' }]);
    assert.deepEqual(everyFile(root), before);
  });
}

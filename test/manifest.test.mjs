import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManifest, lastVerified, writeManifest, writeFolderManifest, danglingEdges, matchRows } from '../bin/lib/manifest.ts';
import { run as manifestRun } from '../bin/commands/manifest.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { traverse } from '../bin/lib/graph.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { REPO_ROOT, tmpVault, put, testEnv, captureCommandOutput } from './helpers.mjs';

const VAULT = fileURLToPath(new URL('./fixtures/vault', import.meta.url));

test('manifest rows carry private true only for explicitly labelled entries', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-labelled', { private: true });
  put(vault, 'source', '2026-01-01-false', { private: false });
  put(vault, 'note', '2026-01-01-dependent', { sources: ['2026-01-01-labelled'] });
  const rows = buildManifest(vault).entries;
  assert.deepEqual(rows.map(row => [row.id, Object.hasOwn(row, 'private'), row.private]), [
    ['2026-01-01-dependent', false, undefined],
    ['2026-01-01-false', false, undefined],
    ['2026-01-01-labelled', true, true],
  ]);
});

test('builds one row per entry with last_verified derived', () => {
  const m = buildManifest(VAULT);
  const a = m.entries.find(e => e.id === '2026-01-01-a');
  assert.equal(a.type, 'source');
  assert.equal(a.last_verified, '2026-01-01');
  assert.equal(a.source_url, 'https://example.com/a');
});

test('writeFolderManifest writes the ids from two entries in a plain folder', t => {
  const dir = tmpVault('rv-folder-manifest-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-a');
  put(dir, 'note', '2026-01-02-b');
  writeFolderManifest(dir, buildManifest(dir));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual(manifest.entries.map(e => e.id), ['2026-01-01-a', '2026-01-02-b']);
});

test('writeFolderManifest refuses a manifest symlink to a file outside the folder', t => {
  const root = tmpVault('rv-folder-manifest-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'packet');
  const outside = join(root, 'outside.json');
  const manifest = join(dir, '.vault-manifest.json');
  mkdirSync(dir);
  writeFileSync(outside, 'outside bytes\r\n');
  symlinkSync(outside, manifest);
  const before = readFileSync(outside);
  assert.throws(() => writeFolderManifest(dir, { entries: [] }), { code: 'VAULT_PATH_OUTSIDE' });
  assert.deepEqual(readFileSync(outside), before);
  assert.equal(readlinkSync(manifest), outside);
  assert.deepEqual(readdirSync(dir), ['.vault-manifest.json']);
});

test('buildManifest uses the supplied UTC day for generated', t => {
  const dir = tmpVault('rv-manifest-now-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(buildManifest(dir, new Date('2026-01-02T23:59:59.999Z')).generated, '2026-01-02');
});

test('buildManifest uses the new UTC day for generated at its first instant', t => {
  const dir = tmpVault('rv-manifest-now-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(buildManifest(dir, new Date('2026-01-03T00:00:00.000Z')).generated, '2026-01-03');
});

for (const [kind, now] of [['a string', '2026-01-02'], ['an invalid Date', new Date(NaN)]]) {
  test(`buildManifest refuses ${kind} before reading vault entries`, t => {
    const dir = tmpVault('rv-manifest-now-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const sources = join(dir, 'sources');
    const entry = join(sources, '2026-01-01-bad.md');
    // A scan that reaches this entry would fail on malformed frontmatter.
    const body = '# Missing frontmatter\n';
    mkdirSync(sources);
    writeFileSync(entry, body);

    assert.throws(() => buildManifest(dir, now), { name: 'Error', message: 'buildManifest: now must be a Date' });
    assert.deepEqual(readdirSync(dir), ['sources']);
    assert.deepEqual(readdirSync(sources), ['2026-01-01-bad.md']);
    assert.equal(readFileSync(entry, 'utf8'), body);
  });
}

test('buildManifest with one argument uses the current UTC day for generated', t => {
  const dir = tmpVault('rv-manifest-now-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = new Date().toISOString().slice(0, 10);
  const { generated } = buildManifest(dir);
  const after = new Date().toISOString().slice(0, 10);
  assert.match(generated, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(before <= generated && generated <= after, `${generated} is outside ${before} through ${after}`);
});

test('lastVerified counts only confirming results (confirmed/changed-trivially)', () => {
  assert.equal(lastVerified([]), null, 'no verifications → null');
  assert.equal(lastVerified(undefined), null, 'missing log → null');
  // A later non-confirming check must not win over an earlier confirming one.
  assert.equal(lastVerified([
    { date: '2026-01-01', result: 'confirmed' },
    { date: '2026-06-01', result: 'unreachable' },
    { date: '2026-07-01', result: 'inconclusive' },
    { date: '2026-08-01', result: 'outdated' },
  ]), '2026-01-01');
  assert.equal(lastVerified([
    { date: '2026-01-01', result: 'confirmed' },
    { date: '2026-06-01', result: 'changed-trivially' },
  ]), '2026-06-01', 'changed-trivially confirms freshness');
  assert.equal(lastVerified([{ date: '2026-06-01', result: 'unreachable' }]), null, 'non-confirming only → null');
});

test('computes backlinks from related/contributing_ids', () => {
  const m = buildManifest(VAULT);
  assert.deepEqual(m.backlinks['2026-01-01-a'].sort(), ['2026-01-02-b']);
});

test('buildManifest orders backlink keys by code unit', t => {
  const dir = tmpVault('rv-backlinks-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-a', { sources: ['a'] });
  put(dir, 'note', '2026-01-02-b', { sources: ['Z'] });
  assert.deepEqual(Object.keys(buildManifest(dir).backlinks), ['Z', 'a']);
});

test('matchRows retains only rows in the requested domain', () => {
  const rows = [{ id: 'kept', domain: ['security'], topics: [] }, { id: 'other', domain: ['meta'], topics: [] }];
  assert.deepEqual(matchRows(rows, { domain: 'security' }).map(row => row.id), ['kept']);
});

test('matchRows matches the literal placeholder for an unreadable title', t => {
  const dir = tmpVault('rv-match-title-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-odd', { title: { toString: 1 } });
  const { entries } = buildManifest(dir);
  assert.deepEqual(matchRows(entries, { text: '(unreadable value)' }).map(row => row.id), ['2026-01-01-odd']);
});

test('matchRows matches the literal placeholder alongside a readable topic', t => {
  const dir = tmpVault('rv-match-topic-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-odd', { topics: [{ toString: 1 }, 'compass'] });
  const { entries } = buildManifest(dir);
  assert.deepEqual(matchRows(entries, { text: '(unreadable value) compass' }).map(row => row.id), ['2026-01-01-odd']);
});

test('matchRows matches a numeric title as text', t => {
  const dir = tmpVault('rv-match-title-number-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-number', { title: 12345 });
  const { entries } = buildManifest(dir);
  assert.deepEqual(matchRows(entries, { text: '12345' }).map(row => row.id), ['2026-01-01-number']);
});

test('matchRows joins a numeric topic and leaves the null topic empty', () => {
  const rows = [{ id: 'topics', topics: [12, null, 'compass'] }];
  assert.deepEqual(matchRows(rows, { text: '12  compass' }).map(row => row.id), ['topics']);
});

test('matchRows leaves null topics empty in the unreadable-topic fallback', () => {
  const rows = [{ id: 'topics', domain: [], topics: [null, , { toString: 1 }, 'compass'] }];
  assert.deepEqual(matchRows(rows, { text: ' (unreadable value) compass' }).map(row => row.id), ['topics']);
  assert.deepEqual(matchRows(rows, { text: 'null' }), []);
});

test('matchRows skips topic coercion when the title matches', () => {
  let calls = 0;
  const topics = [{ toString: () => { calls++; return 'compass'; } }];
  const rows = [{ id: 'title', title: 'Needle', domain: [], topics }];
  assert.deepEqual(matchRows(rows, { text: 'needle' }).map(row => row.id), ['title']);
  assert.equal(calls, 0);
});

test('matchRows matches a Symbol title as text', () => {
  const rows = [{ id: 'symbol-title', title: Symbol('needle'), domain: [], topics: [] }];
  assert.deepEqual(matchRows(rows, { text: 'symbol(needle)' }).map(row => row.id), ['symbol-title']);
});

test('two buildManifest runs are byte-identical except generated', () => {
  const norm = m => { const { generated, ...rest } = m; return JSON.stringify(rest); };
  assert.equal(norm(buildManifest(VAULT)), norm(buildManifest(VAULT)));
});

test('the manifest has one order in a Czech locale and in an English one', t => {
  const dir = realpathSync(tmpVault('rv-manifest-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-c', { related: ['2026-01-01-h', '2026-01-01-chat'] });
  put(dir, 'note', '2026-01-01-chat', { related: ['2026-01-01-h'] });
  put(dir, 'note', '2026-01-01-h', { related: ['2026-01-01-c'] });

  const script = `
    import { buildManifest, writeManifest } from '../bin/lib/manifest.ts';
    const vault = process.argv[1];
    writeManifest(vault, buildManifest(vault, new Date('2026-01-02T00:00:00Z')));
    console.log(new Intl.Collator().resolvedOptions().locale);
  `;
  const results = ['cs_CZ.UTF-8', 'en_US.UTF-8'].map(locale => {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, dir], {
      cwd: new URL('.', import.meta.url), env: testEnv({ LC_ALL: locale }), encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL',
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return { locale: child.stdout.trim(), bytes: readFileSync(join(dir, '.vault-manifest.json')) };
  });
  if (results[0].locale === results[1].locale) {
    t.skip(`both processes resolved to ${results[0].locale}`);
    return;
  }

  const expectedIds = ['2026-01-01-c', '2026-01-01-chat', '2026-01-01-h'];
  const expectedEdges = [
    { from: '2026-01-01-c', rel: 'related', to: '2026-01-01-chat' },
    { from: '2026-01-01-c', rel: 'related', to: '2026-01-01-h' },
    { from: '2026-01-01-chat', rel: 'related', to: '2026-01-01-h' },
    { from: '2026-01-01-h', rel: 'related', to: '2026-01-01-c' },
  ];
  for (const { locale, bytes } of results) {
    const { entries, edges } = JSON.parse(bytes);
    assert.deepEqual(entries.map(entry => entry.id), expectedIds, `entries under ${locale}`);
    assert.deepEqual(edges, expectedEdges, `edges under ${locale}`);
  }
  assert.deepEqual(results[0].bytes, results[1].bytes);
});

test('manifest row carries summary for note/synthesis, null elsewhere', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-msum-'));
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://example.com/x', now: '2026-01-01' });
  captureEntry(dir, { type: 'note', title: 'Claim note', sources: '2026-01-01-src', summary: 'The load-bearing claim.', now: '2026-01-02' });
  const m = buildManifest(dir);
  assert.equal(m.entries.find(e => e.type === 'note').summary, 'The load-bearing claim.');
  assert.equal(m.entries.find(e => e.type === 'source').summary, null);
});

test('manifest coerces a non-string summary to a string (hand-edited YAML)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-msum2-'));
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', '2026-01-02-arr.md'), `---
title: "Arr"
type: note
created: 2026-01-02
domain: [software-engineering]
stage: distilled
topics: [x]
status: active
related: []
volatility: slow
verifications:
  - date: 2026-01-02
    by_type: human
    by_id: ""
    method: human-spot-check
    result: confirmed
    notes: ""
summary: [not, a, string]
sources: []
confidence: medium
---
# Arr
`, 'utf8');
  const row = buildManifest(dir).entries.find(e => e.id === '2026-01-02-arr');
  assert.equal(typeof row.summary, 'string');
});

test('buildManifest keeps both entries when one summary cannot be converted to text', t => {
  const dir = tmpVault('rv-msum-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'notes'));
  writeFileSync(join(dir, 'notes', '2026-01-01-odd.md'), `---
title: Odd
type: note
summary:
  toString: 1
---
# Odd
`, 'utf8');
  put(dir, 'note', '2026-01-02-ordinary', { summary: 'An ordinary summary.' });

  let manifest;
  assert.doesNotThrow(() => { manifest = buildManifest(dir); });
  assert.deepEqual(manifest.entries.map(e => e.id), ['2026-01-01-odd', '2026-01-02-ordinary']);
  assert.equal(manifest.entries.find(e => e.id === '2026-01-01-odd').summary, '(unreadable value)');
  assert.equal(manifest.entries.find(e => e.id === '2026-01-02-ordinary').summary, 'An ordinary summary.');
});

test('buildManifest converts number and list summaries to their literal text', t => {
  const dir = tmpVault('rv-msum-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const number = put(dir, 'note', '2026-01-01-number', { summary: 42 });
  const list = put(dir, 'note', '2026-01-02-list', { summary: ['one', 'two'] });

  const { entries } = buildManifest(dir);
  assert.equal(entries.find(e => e.id === number).summary, '42');
  assert.equal(entries.find(e => e.id === list).summary, 'one,two');
});

// Spec 01: scalar edge fields (source_id, prompt_id) must not be iterated character by character.
test('backlinks from scalar source_id/prompt_id are exact (no char keys, no duplicates)', () => {
  const dir = tmpVault();
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://e.com/s' });
  put(dir, 'snippet', '2026-01-02-p', { language: 'js', tested: false, source_id: '2026-01-01-s' });
  put(dir, 'experiment', '2026-01-03-e', { provider: 'p', model_id: 'm', date_run: '2026-01-03', task: 't', outcome: 'success', prompt_id: '2026-01-02-p' });
  put(dir, 'note', '2026-01-04-n', { sources: ['2026-01-01-s', '2026-01-01-s'], related: ['2026-01-01-s'], confidence: 'medium' });
  assert.deepEqual(buildManifest(dir).backlinks, {
    '2026-01-01-s': ['2026-01-02-p', '2026-01-04-n'],
    '2026-01-02-p': ['2026-01-03-e'],
  });
});

test('an empty scalar source_id adds no backlink key', () => {
  const dir = tmpVault();
  put(dir, 'snippet', '2026-01-02-p', { language: 'js', tested: false, source_id: '' });
  assert.deepEqual(buildManifest(dir).backlinks, {});
});

// Spec 02: typed edges over all seven edge fields.
test('manifest edges cover all seven rels, sorted and deduplicated; backlinks exclude superseded_by', () => {
  const dir = tmpVault();
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://e.com/s' });
  put(dir, 'snippet', '2026-01-02-p', { language: 'js', tested: false, source_id: '2026-01-01-s' });
  put(dir, 'experiment', '2026-01-03-e', { provider: 'p', model_id: 'm', date_run: '2026-01-03', task: 't', outcome: 'success', prompt_id: '2026-01-02-p' });
  put(dir, 'note', '2026-01-04-n', { sources: ['2026-01-01-s', '2026-01-01-s'], related: ['2026-01-01-s'], confidence: 'medium' });
  put(dir, 'synthesis', '2026-01-05-y', { contributing_ids: ['2026-01-04-n'] });
  put(dir, 'question', '2026-01-06-q', { question: 'q', state: 'open', contributing: ['2026-01-05-y'] });
  put(dir, 'synthesis', '2026-01-07-o', { contributing_ids: ['2026-01-04-n'], status: 'superseded', superseded_by: '2026-01-05-y' });
  const m = buildManifest(dir);
  assert.deepEqual(m.edges, [
    { from: '2026-01-02-p', rel: 'source_id', to: '2026-01-01-s' },
    { from: '2026-01-03-e', rel: 'prompt_id', to: '2026-01-02-p' },
    { from: '2026-01-04-n', rel: 'related', to: '2026-01-01-s' },
    { from: '2026-01-04-n', rel: 'sources', to: '2026-01-01-s' },
    { from: '2026-01-05-y', rel: 'contributing_ids', to: '2026-01-04-n' },
    { from: '2026-01-06-q', rel: 'contributing', to: '2026-01-05-y' },
    { from: '2026-01-07-o', rel: 'contributing_ids', to: '2026-01-04-n' },
    { from: '2026-01-07-o', rel: 'superseded_by', to: '2026-01-05-y' },
  ]);
  // two rels between n and s → two edges, one backlink
  assert.deepEqual(m.backlinks['2026-01-01-s'], ['2026-01-02-p', '2026-01-04-n']);
  // superseded_by forms no backlink
  assert.deepEqual(m.backlinks['2026-01-05-y'], ['2026-01-06-q']);
});

test('manifest row carries per-type facets and superseded_by, null when absent (spec 08)', () => {
  const dir = tmpVault('rv-facets-');
  put(dir, 'source', '2026-01-01-s', { source_type: 'paper', source_url: 'https://e.com/s', authority_tier: 'primary', authority_basis: 'spec', summary: 'Claim worth knowing.' });
  put(dir, 'question', '2026-01-02-q', { question: 'q', state: 'open' });
  put(dir, 'experiment', '2026-01-03-e', { provider: 'p', model_id: 'm', date_run: '2026-01-03', task: 't', outcome: 'success' });
  put(dir, 'synthesis', '2026-01-04-y', { contributing_ids: [], confidence: 'high' });
  put(dir, 'synthesis', '2026-01-05-o', { contributing_ids: [], status: 'superseded', superseded_by: '2026-01-04-y' });
  put(dir, 'note', '2026-01-06-n', { sources: ['2026-01-01-s'], confidence: 'low', stage: undefined });
  put(dir, 'snippet', '2026-01-07-p', { language: 'js', tested: false });
  const m = Object.fromEntries(buildManifest(dir).entries.map(e => [e.id, e]));
  const FACETS = ['stage', 'state', 'confidence', 'outcome', 'authority_tier', 'authority_basis', 'superseded_by'];
  for (const row of Object.values(m)) for (const k of FACETS) assert.ok(Object.hasOwn(row, k), `${row.id} has ${k}`);
  assert.equal(m['2026-01-06-n'].confidence, 'low');
  assert.strictEqual(m['2026-01-06-n'].stage, null, 'absent stage is null, not undefined');
  assert.strictEqual(m['2026-01-07-p'].stage, 'distilled', 'snippet default stage from the schema');
  assert.equal(m['2026-01-01-s'].authority_tier, 'primary');
  assert.equal(m['2026-01-01-s'].authority_basis, 'spec');
  assert.equal(m['2026-01-01-s'].summary, 'Claim worth knowing.');
  assert.equal(m['2026-01-01-s'].stage, 'raw');
  assert.equal(m['2026-01-02-q'].state, 'open');
  assert.equal(m['2026-01-03-e'].outcome, 'success');
  assert.equal(m['2026-01-04-y'].confidence, 'high');
  assert.equal(m['2026-01-05-o'].superseded_by, '2026-01-04-y');
  for (const k of ['state', 'outcome', 'authority_tier', 'authority_basis', 'superseded_by'])
    assert.strictEqual(m['2026-01-04-y'][k], null, k);
  for (const k of ['state', 'confidence', 'outcome', 'authority_tier', 'authority_basis', 'superseded_by'])
    assert.strictEqual(m['2026-01-07-p'][k], null, k);
});

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: testEnv(), encoding: 'utf8' });

test('writeManifest refuses to drop a listed entry whose folder is missing or whose file is present; a deleted file is gone; removing the manifest is the override (spec 18 D1)', () => {
  const dir = tmpVault('rv-shrink-');
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s' });
  put(dir, 'note', '2026-01-02-n', { sources: ['2026-01-01-s'], confidence: 'medium' });
  writeManifest(dir);
  const mf = join(dir, '.vault-manifest.json');
  const before = readFileSync(mf, 'utf8');
  renameSync(join(dir, 'notes'), join(dir, 'notes.off'));
  assert.throws(() => writeManifest(dir), { message: `manifest not written: it would drop 1 listed entry that is not gone (2026-01-02-n: notes/ is missing); remove ${mf} to accept the shrink` });
  assert.equal(readFileSync(mf, 'utf8'), before, 'the file on disk is untouched');
  renameSync(join(dir, 'notes.off'), join(dir, 'notes'));
  rmSync(join(dir, 'notes', '2026-01-02-n.md'));
  writeManifest(dir);
  assert.equal(JSON.parse(readFileSync(mf, 'utf8')).entries.length, 1, 'a deleted file is gone');
  // A listed file the walk never sees (INDEX.md is skipped) is "still exists".
  writeFileSync(join(dir, 'sources', 'INDEX.md'), '# index\n');
  writeFileSync(mf, JSON.stringify({ entries: [{ id: '2026-01-01-s', type: 'source' }, { id: 'INDEX', type: 'source' }] }));
  assert.throws(() => writeManifest(dir), /INDEX: sources\/INDEX\.md still exists/);
  rmSync(mf);
  writeManifest(dir);
  assert.equal(JSON.parse(readFileSync(mf, 'utf8')).entries.length, 1, 'no previous manifest: written');
  writeFileSync(mf, 'not json');
  writeManifest(dir);
  assert.equal(JSON.parse(readFileSync(mf, 'utf8')).entries.length, 1, 'an unparsable previous manifest guards nothing');
});

for (const previous of ['null', '[]', '{"entries": 7}']) {
  test(`writeManifest writes over a previous manifest containing ${previous}`, t => {
    const dir = tmpVault('rv-shrink-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const mf = join(dir, '.vault-manifest.json');
    writeFileSync(mf, previous);
    writeManifest(dir, { entries: [] });
    assert.equal(readFileSync(mf, 'utf8'), '{\n  "entries": []\n}');
  });
}

test('writeManifest still overwrites a previous manifest containing the number 7', t => {
  const dir = tmpVault('rv-shrink-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mf = join(dir, '.vault-manifest.json');
  writeFileSync(mf, '7');
  writeManifest(dir, { entries: [] });
  assert.equal(readFileSync(mf, 'utf8'), '{\n  "entries": []\n}');
});

test('writeManifest skips a null row and still guards the next listed file', t => {
  const dir = tmpVault('rv-shrink-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mf = join(dir, '.vault-manifest.json');
  mkdirSync(join(dir, 'sources'));
  writeFileSync(join(dir, 'sources', 'INDEX.md'), '# index\n');
  writeFileSync(mf, '{"entries": [null, {"id": "INDEX", "type": "source"}]}\n');
  const before = readFileSync(mf);
  assert.throws(() => writeManifest(dir), { message: `manifest not written: it would drop 1 listed entry that is not gone (INDEX: sources/INDEX.md still exists); remove ${mf} to accept the shrink` });
  assert.deepEqual(readFileSync(mf), before);
});

test('writeManifest skips a numeric id even when the file named by that number exists', t => {
  const dir = tmpVault('rv-shrink-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mf = join(dir, '.vault-manifest.json');
  mkdirSync(join(dir, 'sources'));
  writeFileSync(join(dir, 'sources', '7.md'), '# seven\n');
  writeFileSync(mf, '{"entries": [{"id": 7, "type": "source"}]}\n');
  writeManifest(dir, { entries: [] });
  assert.equal(readFileSync(mf, 'utf8'), '{\n  "entries": []\n}');
});

test('writeManifest refuses to drop a listed file that still exists and preserves the old bytes', t => {
  const dir = tmpVault('rv-shrink-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mf = join(dir, '.vault-manifest.json');
  mkdirSync(join(dir, 'sources'));
  writeFileSync(join(dir, 'sources', 'INDEX.md'), '# index\n');
  writeFileSync(mf, '{"entries": [{"id": "INDEX", "type": "source"}]}\n');
  const before = readFileSync(mf);
  assert.throws(() => writeManifest(dir), { message: `manifest not written: it would drop 1 listed entry that is not gone (INDEX: sources/INDEX.md still exists); remove ${mf} to accept the shrink` });
  assert.deepEqual(readFileSync(mf), before);
});

test('danglingEdges lists the edges to no entry, and manifest --rebuild reports them on stderr before writing (spec 18 D2)', () => {
  assert.deepEqual(danglingEdges(buildManifest(VAULT)), []);
  const dir = tmpVault('rv-dangling-');
  put(dir, 'note', '2026-01-03-d', { sources: ['2026-01-09-missing'], confidence: 'medium' });
  assert.deepEqual(danglingEdges(buildManifest(dir)), [{ from: '2026-01-03-d', rel: 'sources', to: '2026-01-09-missing' }]);
  const r = cli('manifest', '--rebuild', '--vault', dir);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, 'manifest: 1 dangling edge(s)\n  2026-01-03-d --sources--> 2026-01-09-missing\n');
  assert.equal(r.stdout, 'manifest: 1 entries\n');
  assert.equal(JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8')).edges.length, 1, 'still written');
});

test('manifest --topics lists the topic vocabulary with counts, superseded entries left out, in either flag position (spec 18 D4)', () => {
  const dir = tmpVault('rv-topics-');
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s', topics: ['zig', 'vulkan'] });
  put(dir, 'source', '2026-01-02-t', { source_type: 'article', source_url: 'https://example.com/t', topics: ['zig'] });
  put(dir, 'source', '2026-01-03-u', { source_type: 'article', source_url: 'https://example.com/u', topics: ['old'], status: 'superseded', superseded_by: '2026-01-02-t' });
  assert.equal(cli('manifest', '--topics', '--vault', dir).stdout, 'vulkan 1\nzig 2\n');
  assert.equal(cli('manifest', '--vault', dir, '--topics').stdout, 'vulkan 1\nzig 2\n');
  const r = cli('manifest', '--rebuild', '--topics', '--vault', dir);
  assert.equal(r.stdout, 'manifest: 3 entries\nvulkan 1\nzig 2\n', 'with --rebuild: written, then the list instead of the JSON');
});

test('manifest --topics prints a numeric topic alongside string topics', t => {
  const dir = tmpVault('rv-topics-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-mixed', { source_type: 'article', source_url: 'https://example.com/x', topics: ['x', 42] });
  put(dir, 'source', '2026-01-02-ordinary', { source_type: 'article', source_url: 'https://example.com/y', topics: ['y'] });
  const r = spawnSync(process.execPath, [CLI, 'manifest', '--topics', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '42 1\nx 1\ny 1\n');
});

test('manifest --topics prints the unreadable value fallback for a topic that cannot be converted to text', t => {
  const dir = tmpVault('rv-topics-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-unreadable', { topics: ['x', { toString: 1 }] });
  const r = spawnSync(process.execPath, [CLI, 'manifest', '--topics', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout, '(unreadable value) 1\nx 1\n', r.stderr);
});

test('manifest --topics counts the number 42 and the string "42" as one topic', t => {
  const dir = tmpVault('rv-topics-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', '2026-01-01-numeric', { topics: [42] });
  put(dir, 'note', '2026-01-02-string', { topics: ['42'] });
  const r = spawnSync(process.execPath, [CLI, 'manifest', '--topics', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout, '42 2\n', r.stderr);
});

test('R08 writeManifest leaves the old fixed temporary name untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-manifest-atomic-'));
  try {
    writeFileSync(join(dir, '.vault-manifest.json.tmp'), 'sentinel');
    writeManifest(dir, { entries: [], generated: 'fixture' });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8')), { entries: [], generated: 'fixture' });
    assert.equal(readFileSync(join(dir, '.vault-manifest.json.tmp'), 'utf8'), 'sentinel');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R08 round2 atomic leftovers do not affect lint or manifest entries', async t => {
  const { cpSync } = await import('node:fs');
  const { lintVault } = await import('../bin/lib/lintrules.ts');
  const dir = tmpVault('rv-leftover-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(VAULT, dir, { recursive: true });
  const before = buildManifest(dir).entries;
  const text = readFileSync(join(dir, 'sources/2026-01-01-a.md'), 'utf8');
  for (const folder of [dir, join(dir, 'sources')])
    writeFileSync(join(folder, '.rv-atomic-12345678-1234-1234-1234-123456789abc.tmp'), text);
  const lint = lintVault(dir, REPO_ROOT);
  assert.deepEqual(lint.violations, []);
  assert.deepEqual(lint.warnings, []);
  assert.deepEqual(buildManifest(dir).entries, before);
});

// S-11: manifest's text output shows each value from an entry on one line with no hidden characters. Tag
// characters spell "ignore".
const TAGS = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';

test('manifest --topics: a topic is shown on one line with no hidden characters', t => {
  const dir = tmpVault('rv-topics-s11-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s', topics: [`zig\nforged 9${TAGS}`] });
  const r = spawnSync(process.execPath, [CLI, 'manifest', '--topics', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout, 'zig forged 9 1\n', r.stderr);
});

// An entry id comes from its file name, and a reference from an entry field; either can hold a line break.
test('manifest --rebuild: a dangling edge is shown on one stderr line with no hidden characters', t => {
  const dir = tmpVault('rv-dangling-s11-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'note', `2026-01-03-d\n  2026-01-01-x --sources--> forged${TAGS}`, { sources: [`2026-01-09-missing\n  2026-01-02-y --sources--> forged${TAGS}`], confidence: 'medium' });
  const r = spawnSync(process.execPath, [CLI, 'manifest', '--rebuild', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, 'manifest: 1 dangling edge(s)\n  2026-01-03-d 2026-01-01-x --sources--> forged --sources--> 2026-01-09-missing 2026-01-02-y --sources--> forged\n');
});

// S-13: a reference that names an Object.prototype member, written by hand as an existing vault could hold it,
// is a dangling reference like any other: the manifest builds, and search and lint run.
test('S-13: a reference to constructor builds the manifest, and search and lint run', t => {
  const dir = tmpVault('rv-s13-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s', related: ['constructor'] });
  assert.deepEqual(buildManifest(dir).backlinks, { constructor: ['2026-01-01-s'] });
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a, '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  const search = cli('search', '--json');
  assert.equal(search.status, 0, search.stderr);
  assert.deepEqual(JSON.parse(search.stdout).map(e => e.id), ['2026-01-01-s']);
  const lint = cli('lint', '--json');
  assert.equal(lint.status, 1, lint.stderr);
  assert.deepEqual(JSON.parse(lint.stdout).violations.map(v => [v.code, v.msg]), [['DANGLING_REF', 'related -> missing id constructor']]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8')).backlinks, { constructor: ['2026-01-01-s'] });
});

test('S-13: a reference to __proto__, toString, hasOwnProperty or constructor is an edge, a backlink in the file and a traversal node', t => {
  for (const name of ['__proto__', 'toString', 'hasOwnProperty', 'constructor']) {
    const dir = tmpVault('rv-s13-rel-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    put(dir, 'note', '2026-01-02-n', { sources: [name], confidence: 'medium' });
    const m = buildManifest(dir);
    assert.deepEqual(m.edges, [{ from: '2026-01-02-n', rel: 'sources', to: name }], name);
    assert.deepEqual(Object.entries(m.backlinks), [[name, ['2026-01-02-n']]], name);
    writeManifest(dir, m);
    assert.deepEqual(Object.entries(JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8')).backlinks), [[name, ['2026-01-02-n']]], name);
    assert.deepEqual(Object.entries(traverse(m, '2026-01-02-n').parents), [[name, '2026-01-02-n']], name);
  }
});

test('S-13: the shrink guard takes a listed row whose type names an Object.prototype member as an unknown type', t => {
  for (const type of ['__proto__', 'toString', 'hasOwnProperty', 'constructor']) {
    const dir = tmpVault('rv-s13-shrink-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s' });
    writeFileSync(join(dir, '.vault-manifest.json'), JSON.stringify({ entries: [{ id: '2026-01-01-gone', type }] }));
    writeManifest(dir);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8')).entries.map(e => e.id), ['2026-01-01-s'], type);
  }
});

test('manifest --rebuild lists an entry written while it waited', { timeout: 5000 }, async t => {
  const vault = realpathSync(tmpVault('rv-manifest-wait-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  captureCommandOutput(t);
  const lock = takeWriterLock(vault, 'other', new Date());
  assert.equal(lock.stage, undefined);
  let pending;
  let manifestWhileHeld;
  try {
    pending = manifestRun({ vault, rebuild: true });
    await new Promise(resolve => setImmediate(resolve));
    manifestWhileHeld = readdirSync(vault).includes('.vault-manifest.json');
    put(vault, 'source', '2026-01-01-written-while-waiting');
  } finally {
    lock.release();
  }
  assert.equal(await pending, 0);
  const manifest = JSON.parse(readFileSync(join(vault, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual(manifest.entries.map(entry => entry.id), ['2026-01-01-written-while-waiting']);
  assert.equal(manifestWhileHeld, false);
});

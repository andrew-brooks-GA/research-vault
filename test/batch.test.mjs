import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, cpSync, existsSync, writeFileSync, readFileSync, mkdirSync, readdirSync, realpathSync, rmSync, readlinkSync, symlinkSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { captureCommandOutput, REPO_ROOT, testEnv } from './helpers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { runBatch, run, ingest } from '../bin/commands/capture.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { main } from '../bin/research-vault.ts';
import { makeId } from '../bin/lib/ids.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';
import { lintVault } from '../bin/lib/lintrules.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { extractText } from '../bin/lib/extract.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { writeBlocklist } from './blocklist.test.mjs';

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-batch-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  mkdirSync(join(dir, '.capture-operations'));
  return dir;
}

function writePlan(entries) {
  const p = join(mkdtempSync(join(tmpdir(), 'rv-plan-')), 'plan.json');
  writeFileSync(p, JSON.stringify(entries), 'utf8');
  return p;
}

const NOW = { now: '2026-06-12', pluginRoot: REPO_ROOT };

test('batch: ingest advice retries an unhashed source with single capture', { timeout: 30000 }, async t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const url = 'https://example.org/page.html';
  const list = join(dirname(dir), 'urls.txt');
  writeFileSync(list, url);
  const page = Buffer.from('<html><body><script>tracker=1</script><p>New words</p></body></html>');
  const fetch = async () => ({ body: page });
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Pointer', url }]));
  runBatch(dir, plan, NOW);
  const before = snapshotBatchVault(dir);
  const refused = await ingest(dir, list, { ...NOW, fetch, storeBody: true, ackDataEgress: true });
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.match(refused.errors[0].error, /unhashed of .*Use single capture with --type source --url <url> --content-file <file holding the page's text> --store-body --ack-data-egress --subject-name <name> --subject-version <unused version> --title <title giving an unused id>/);
  const file = join(dirname(dir), 'page.txt');
  writeFileSync(file, extractText(page, 'page.html'));
  const retry = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'capture', '--vault', dir,
    '--type', 'source', '--url', url, '--content-file', file, '--store-body', '--ack-data-egress',
    '--subject-name', 'Page', '--subject-version', '2', '--title', 'Revised'],
  { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(retry.error);
  assert.equal(retry.status, 0, retry.stderr);
  const entry = readEntry(retry.stdout.trim().slice('created '.length));
  assert.equal(entry.data.subject.version, '2');
  assert.match(entry.body, /New words/);
  assert.doesNotMatch(entry.body, /<[^>]+>|tracker/);
});

test('batch: --continue keeps an unhashed item error before a write failure', async t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const item = { type: 'source', title: 'First', url: 'https://example.org/first' };
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([item]));
  runBatch(dir, plan, NOW);
  writeFileSync(plan, JSON.stringify([{ ...item, storeBody: true, content: 'New' },
    { type: 'source', title: 'Second', url: 'https://example.org/second' }]));
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  t.mock.method(fs, 'linkSync', () => { throw new Error('injected failure'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const before = snapshotBatchVault(dir);
  const reply = runBatch(dir, plan, { ...NOW, continue: true, ackDataEgress: true });
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(reply.errors.map(item => item.index), [0, 1]);
  assert.match(reply.errors[0].error, /^unhashed of 2026-06-12-first/);
  assert.match(reply.errors[1].error, /write failed at .*second.md.*injected failure/);
});

test('batch: reports an invalid programmatic entry id and still skips a duplicate sibling without writes', t => {
  function snapshotTree(dir) {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
      const path = join(dir, entry.name);
      return [entry.name, entry.isDirectory() ? snapshotTree(path) : readFileSync(path)];
    });
  }

  const dir = freshVault();
  const parent = dirname(dir);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const plan = join(parent, 'plan.json');
  writeFileSync(plan, JSON.stringify([
    { type: 'snippet', title: 'Probe title' },
    // The batch shares now, and this source deduplicates before making an id.
    { type: 'source', title: 'Existing source', url: 'https://example.com/a' },
  ]));
  const before = snapshotTree(parent);
  assert.deepEqual(runBatch(dir, plan, { now: '../../x' }), {
    errors: [{ index: 0, state: 'failed', error: 'invalid entry id: ../../x-probe-title: now must be a day (expected a nonempty id with no leading dot and no slash, backslash or control character)' }],
    notWritten: [], created: [],
    skipped: [{ index: 1, state: 'reused', id: '2026-01-01-a', reason: 'existing entry with same url' }],
  });
  assert.deepEqual(snapshotTree(parent), before);
});

test('batch: any invalid entry → nothing written, per-entry error report', () => {
  const dir = freshVault();
  const before = buildManifest(dir).entries.length;
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'Good one', url: 'https://ok.example.com/a' },
    { type: 'note', title: 'Bad confidence', sources: ['2026-01-01-a'], confidence: 'certain' },
    { type: 'nonsense', title: 'Bad type' },
  ]), NOW);
  assert.equal(r.created.length, 0);
  assert.equal(r.errors.length, 2);
  assert.deepEqual(r.errors.map(e => e.index), [1, 2]);
  assert.match(r.errors[0].error, /unknown confidence/);
  assert.match(r.errors[1].error, /invalid type/);
  assert.ok(!existsSync(join(dir, 'sources', '2026-06-12-good-one.md')), 'valid sibling must not be written');
  assert.equal(buildManifest(dir).entries.length, before, 'no entries written');
  assert.ok(!existsSync(join(dir, '.vault-manifest.json')), 'manifest not flushed on a failed batch');
});

test('batch: unreadable or non-array plan reports index -1 and writes nothing', () => {
  const dir = freshVault();
  const notArray = writePlan([]).replace(/plan\.json$/, 'obj.json');
  writeFileSync(notArray, JSON.stringify({ type: 'source' }), 'utf8');
  assert.equal(runBatch(dir, notArray, NOW).errors[0].index, -1);
  assert.equal(runBatch(dir, join(tmpdir(), 'rv-none', 'missing.json'), NOW).errors[0].index, -1);
});

test('batch: creates all entries, one manifest rebuild, lint-clean, JSON result', () => {
  const dir = freshVault();
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'APF concept docs', url: 'https://kubernetes.io/docs/apf', domain: ['systems-infrastructure'], topics: ['kubernetes'], authorityTier: 'primary' },
    { type: 'note', title: 'APF essentials', sources: ['2026-01-01-a'], confidence: 'high', summary: 'FlowSchemas match requests to priority levels.' },
    { type: 'question', title: 'Does the syncer share the host APF bucket?', state: 'open' },
  ]), NOW);
  assert.equal(r.errors.length, 0);
  assert.equal(r.created.length, 3);
  assert.equal(r.skipped.length, 0);
  assert.equal(r.created[0].id, '2026-06-12-apf-concept-docs');
  for (const c of r.created) assert.ok(existsSync(c.path));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.ok(manifest.entries.some(e => e.id === '2026-06-12-apf-essentials'));
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

test('batch: later entries may reference earlier batch ids; unresolved refs are errors', () => {
  const dir = freshVault();
  const ok = runBatch(dir, writePlan([
    { type: 'source', title: 'Sleep mode docs', url: 'https://docs.vcluster.com/sleep' },
    { type: 'note', title: 'Sleep mode essentials', sources: ['2026-06-12-sleep-mode-docs'], summary: 'Scales idle workloads to zero.' },
    { type: 'synthesis', title: 'Tenant idle cost posture', contributingIds: ['2026-06-12-sleep-mode-essentials'], summary: 'Sleep mode is the cost lever.' },
  ]), NOW);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.created.length, 3);
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);

  const bad = runBatch(dir, writePlan([
    { type: 'note', title: 'Dangling', sources: ['2026-06-12-no-such-entry'] },
  ]), NOW);
  assert.equal(bad.created.length, 0);
  assert.match(bad.errors[0].error, /unresolved reference: 2026-06-12-no-such-entry/);
});

test('batch: note without sources / synthesis without contributing_ids are errors', () => {
  const dir = freshVault();
  const r = runBatch(dir, writePlan([
    { type: 'note', title: 'No sources' },
    { type: 'synthesis', title: 'No contributors' },
  ]), NOW);
  assert.equal(r.created.length, 0);
  assert.match(r.errors[0].error, /note requires sources/);
  assert.match(r.errors[1].error, /synthesis requires contributingIds/);
});

test('batch: duplicate of an existing vault source is skipped, not a failure', () => {
  const dir = freshVault();
  runBatch(dir, writePlan([{ type: 'source', title: 'First', url: 'https://dup.example.com/x' }]), NOW);
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'Same again', url: 'https://dup.example.com/x/?utm_source=z' },
    { type: 'question', title: 'Still lands?', state: 'open' },
  ]), NOW);
  assert.equal(r.errors.length, 0);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].id, '2026-06-12-first');
  assert.equal(r.created.length, 1, 'non-duplicate siblings still land');
});

test('batch: intra-batch duplicate source is skipped against the pending sibling', () => {
  const dir = freshVault();
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'Original', url: 'https://intra.example.com/x' },
    { type: 'source', title: 'Same url', url: 'https://intra.example.com/x' },
  ]), NOW);
  assert.equal(r.created.length, 1);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].id, '2026-06-12-original');
});

test('batch: intra-batch dedup normalizes both sides (trailing slash vs tracking param)', () => {
  const dir = freshVault();
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'Canonical', url: 'https://normeq.example.com/page/' },
    { type: 'source', title: 'Tracked', url: 'https://normeq.example.com/page?utm_source=x' },
  ]), NOW);
  assert.equal(r.created.length, 1, 'normalization-equivalent URLs must collapse to one entry');
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].id, '2026-06-12-canonical');
});

test('batch: a mid-loop write failure reports created-so-far and rebuilds the manifest', async t => {
  const dir = freshVault();
  // Fail publication of the second entry after the first is on disk.
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('2026-06-12-second.md')) throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    return link(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'First', url: 'https://fault.example.com/a' },
    { type: 'source', title: 'Second', url: 'https://fault.example.com/b' },
  ]), NOW);
  assert.equal(r.created.length, 1, 'entries written before the failure are reported');
  assert.equal(r.created[0].id, '2026-06-12-first');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /write failed/);
  assert.ok(existsSync(join(dir, 'sources', '2026-06-12-first.md')), 'first entry persisted (exclusive publication)');
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.ok(manifest.entries.some(e => e.id === '2026-06-12-first'), 'manifest rebuilt to include the written entry');
});

test('batch: content-changed tripwire is an error, not a silent skip', () => {
  const dir = freshVault();
  runBatch(dir, writePlan([{ type: 'source', title: 'Hashed', url: 'https://trip.example.com/x', content: 'v1' }]), NOW);
  const r = runBatch(dir, writePlan([
    { type: 'source', title: 'Hashed again', url: 'https://trip.example.com/x', content: 'v2' },
  ]), NOW);
  assert.equal(r.created.length, 0);
  assert.match(r.errors[0].error, /content changed at same url\+version/);
});

test('batch: hashes string content as UTF-8', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([
    { type: 'source', title: 'String content', url: 'https://example.org/content', content: 'abc' },
  ]));
  const result = runBatch(dir, plan, NOW);
  assert.deepEqual(result.errors, []);
  const entry = readFileSync(join(dir, 'sources', '2026-06-12-string-content.md'), 'utf8');
  assert.ok(entry.includes('\ncontent_hash: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"\n'));
});

for (const [kind, content] of [['zero', 0], ['false', false], ['an empty string', '']]) {
  test(`batch: content of ${kind} uses the fallback hash and adds no body text`, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const plan = join(dirname(dir), 'plan.json');
    const hash = 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    writeFileSync(plan, JSON.stringify([
      { type: 'source', title: 'Fallback', url: 'https://example.org/content', content, contentHash: hash },
    ]));
    const result = runBatch(dir, plan, { ...NOW, ackDataEgress: true });
    assert.deepEqual(result.errors, []);
    const entry = readFileSync(join(dir, 'sources', '2026-06-12-fallback.md'), 'utf8');
    assert.ok(entry.includes(`\ncontent_hash: "${hash}"\n`));
    assert.ok(entry.endsWith('\n---\n# Fallback\n'));
  });
}

test('batch: string contentBytes take precedence over object content for hashing', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([
    { type: 'source', title: 'Explicit bytes', url: 'https://example.org/content', contentBytes: 'abc', content: { a: 1 }, storeBody: true },
  ]));
  const result = runBatch(dir, plan, { ...NOW, ackDataEgress: true });
  assert.deepEqual(result.errors, []);
  const entry = readFileSync(join(dir, 'sources', '2026-06-12-explicit-bytes.md'), 'utf8');
  assert.ok(entry.includes('\ncontent_hash: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"\n'));
  assert.ok(entry.endsWith('\n---\n# Explicit bytes\n```\n[object Object]\n```\n'));
});

test('batch: a numeric subject version is stored as a string', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([
    { type: 'source', title: 'Numeric version', url: 'https://example.org/version', subjectName: 'Example', subjectVersion: 123 },
  ]));
  const result = runBatch(dir, plan, NOW);
  assert.deepEqual(result.errors, []);
  const entry = readFileSync(join(dir, 'sources', '2026-06-12-numeric-version.md'), 'utf8');
  assert.ok(entry.includes('\nsubject:\n  name: Example\n  version: "123"\n'));
});

test('batch: null summary and series are omitted from a captured source', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([
    { type: 'source', title: 'Null scalars', url: 'https://example.org/source', summary: null, series: null },
  ]));
  const path = join(dir, 'sources', '2026-06-12-null-scalars.md');
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [], notWritten: [], created: [{ index: 0, state: 'created', id: '2026-06-12-null-scalars', path }], skipped: [],
  });
  const entry = readFileSync(path, 'utf8');
  assert.doesNotMatch(entry, /^summary:/m);
  assert.doesNotMatch(entry, /^series:/m);
  assert.equal(entry, `---
title: Null scalars
type: source
created: 2026-06-12
domain: [software-engineering]
stage: raw
topics: []
status: active
related: []
volatility: slow
verifications:
  - date: 2026-06-12
    by_type: agent
    by_id: ""
    method: captured
    result: confirmed
    notes: ""
source_type: article
source_url: "https://example.org/source"
---
# Null scalars
`);
});

test('batch: specs carry inline body prose; source body in a spec is a per-entry error', () => {
  const dir = freshVault();
  const ok = runBatch(dir, writePlan([
    { type: 'source', title: 'Body docs', url: 'https://body.example.com/x' },
    { type: 'note', title: 'Body note', sources: ['2026-06-12-body-docs'], summary: 'One claim.', body: '## Load-bearing claims\n- Real prose.' },
  ]), NOW);
  assert.equal(ok.errors.length, 0);
  assert.match(readFileSync(ok.created[1].path, 'utf8'), /- Real prose\./);

  const bad = runBatch(dir, writePlan([
    { type: 'source', title: 'Gated batch', url: 'https://body.example.com/y', body: 'pasted' },
  ]), NOW);
  assert.equal(bad.created.length, 0);
  assert.match(bad.errors[0].error, /store-body/);
});

test('capture --batch via run(): JSON to stdout, exit 0 clean / 1 on errors', async () => {
  const dir = freshVault();
  const good = writePlan([{ type: 'source', title: 'Via CLI', url: 'https://cli.example.com/x' }]);
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = s => { out.push(s); return true; };
  let code;
  try { code = await run({ batch: good, vault: dir }); }
  finally { process.stdout.write = orig; }
  assert.equal(code, 0);
  const parsed = JSON.parse(out.join(''));
  assert.equal(parsed.created[0].id, makeId(new Date().toISOString().slice(0, 10), 'Via CLI'));

  const bad = writePlan([{ type: 'note', title: 'No sources' }]);
  process.stdout.write = () => true;
  try { code = await run({ batch: bad, vault: dir }); }
  finally { process.stdout.write = orig; }
  assert.equal(code, 1);
});

const URLS = ['https://a.example.com/one', '', '# comment', 'https://b.example.com/two', 'https://c.example.com/bad'];
const BODY_A = Buffer.from('<html><head><title> One \n Page </title></head></html>');
const fakeFetch = async (url) => {
  if (url.endsWith('/one')) return { status: 200, hash: sha256Tagged(BODY_A), body: BODY_A };
  if (url.endsWith('/two')) return { status: 200, hash: sha256Tagged('plain'), body: Buffer.from('plain') };
  throw new Error('boom');
};
function writeUrls() {
  const p = join(mkdtempSync(join(tmpdir(), 'rv-urls-')), 'urls.txt');
  writeFileSync(p, URLS.join('\n') + '\n', 'utf8');
  return p;
}

test('ingest: a URL list fetches each line, fails the item on a thrown fetch, writes nothing without --continue and the rest with it (spec 31 D1)', async () => {
  const dir = freshVault();
  const file = writeUrls();
  const r = await ingest(dir, file, { ...NOW, fetch: fakeFetch });
  assert.deepEqual(r.errors, [{ index: 2, state: 'failed', error: 'fetch failed: boom' }]);
  assert.deepEqual(r.created, []);
  assert.ok(!existsSync(join(dir, 'sources', '2026-06-12-one-page.md')));
  const c = await ingest(dir, file, { ...NOW, fetch: fakeFetch, continue: true });
  assert.deepEqual(c.created.map(x => x.id), ['2026-06-12-one-page', makeId('2026-06-12', 'https://b.example.com/two')]);
  assert.deepEqual(c.errors, [{ index: 2, state: 'failed', error: 'fetch failed: boom' }]);
  const one = readFileSync(join(dir, 'sources', '2026-06-12-one-page.md'), 'utf8');
  assert.ok(one.includes(`content_hash: "${sha256Tagged(BODY_A)}"`));
  assert.ok(!one.includes('<html'), 'no body stored without --store-body');
  const dir2 = freshVault();
  const s = await ingest(dir2, file, { ...NOW, fetch: fakeFetch, continue: true, storeBody: true, ackDataEgress: true });
  assert.equal(s.created.length, 2);
  const stored = readFileSync(join(dir2, 'sources', '2026-06-12-one-page.md'), 'utf8');
  assert.ok(stored.includes('\nOne Page\n') && !stored.includes('<title>'), 'the body is the page\'s text, by the extractor of capture --fill (spec 52)');
  const noAck = await ingest(freshVault(), file, { ...NOW, fetch: fakeFetch, continue: true, storeBody: true });
  assert.equal(noAck.errors.length, 3, 'every kept line is an error');
  assert.equal(noAck.created.length, 0);
  const off = await ingest(freshVault(), file, NOW);
  assert.equal(off.errors[0].index, -1);
  assert.match(off.errors[0].error, /RESEARCH_VAULT_ALLOW_NETWORK/);
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

test('ingest reports a malformed blocklist for every URL without fetching or writing entries', async (t) => {
  const dir = freshVault();
  mkdirSync(join(dir, 'meta'), { recursive: true });
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), '[');
  const sources = join(dir, 'sources');
  const before = readdirSync(sources).sort();
  const fetch = t.mock.fn(async () => ({ status: 200, body: BODY_A }));
  const error = 'invalid meta/source-blocklist.json: not valid JSON';

  const out = await ingest(dir, writeUrls(), { ...NOW, fetch });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(readdirSync(sources).sort(), before);
  assert.deepEqual(out, {
    errors: [{ index: 0, state: 'failed', error }, { index: 1, state: 'failed', error }, { index: 2, state: 'failed', error }],
    notWritten: [], created: [], skipped: [],
  });
});

test('ingest: a Markdown directory takes the URL, title and author from frontmatter, else the first link and heading; a file with no URL fails (spec 31 D1)', async () => {
  const dir = freshVault();
  const md = mkdtempSync(join(tmpdir(), 'rv-md-'));
  writeFileSync(join(md, 'a.md'), '---\ntitle: Alpha doc\nauthor: Ada\nsource_url: https://d.example.com/a\n---\n# Alpha\n\nbody\n', 'utf8');
  writeFileSync(join(md, 'b.md'), '# Beta\n\nsee [it](https://d.example.com/b)\n', 'utf8');
  writeFileSync(join(md, 'c.md'), '# Gamma\n\nno link\n', 'utf8');
  const r = await ingest(dir, md, NOW);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].index, 2);
  assert.match(r.errors[0].error, /^no source URL/);
  assert.deepEqual(r.created, []);
  const c = await ingest(dir, md, { ...NOW, continue: true });
  assert.deepEqual(c.created.map(x => x.id), ['2026-06-12-alpha-doc', '2026-06-12-beta']);
  assert.equal(c.errors.length, 1);
  const a = readFileSync(join(dir, 'sources', '2026-06-12-alpha-doc.md'), 'utf8');
  assert.ok(a.includes(`content_hash: "${sha256Tagged(readFileSync(join(md, 'a.md')))}"`));
  assert.match(a, /^source_author: Ada$/m);
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

test('capture --batch via run(): a URL list goes to ingest, exits 1 with the failed item under --continue, and refuses without the network variable (spec 31 D1)', async () => {
  const dir = freshVault();
  const file = writeUrls();
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  const out = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = s => { out.push(s); return true; };
  let code, parsed;
  try {
    code = await run({ batch: file, vault: dir, fetch: fakeFetch, continue: true });
    parsed = JSON.parse(out.join(''));
    out.length = 0;
    const off = await run({ batch: file, vault: freshVault() });
    assert.equal(off, 1);
    assert.equal(JSON.parse(out.join('')).errors[0].index, -1);
  } finally {
    process.stdout.write = orig;
    if (saved !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved;
  }
  assert.equal(code, 1);
  assert.equal(parsed.created.length, 2);
  assert.equal(parsed.errors[0].error, 'fetch failed: boom');
});

test('batch: a blocklisted source is the item error even with force in the spec; nothing created (spec 32 D2)', () => {
  const dir = freshVault();
  writeBlocklist(dir);
  const r = runBatch(dir, writePlan([{ type: 'source', title: 'Spam', url: 'https://spam.example.com/a', force: true }]), NOW);
  assert.deepEqual(r.created, []);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].index, 0);
  assert.match(r.errors[0].error, /^blocked source: spam.example.com \(domain\): content farm/);
});

test('R08 round2 batch reclassifies publication races per item', async t => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const link = fs.linkSync;
  let conflict = false, winner;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('-racer.md')) {
      winner = fs.readFileSync(from, 'utf8');
      if (conflict) winner = winner.replace('https://example.com/race', 'https://example.com/other');
      fs.writeFileSync(to, winner);
    }
    return link(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (conflict of [false, true]) for (const keepGoing of [false, true]) {
    const dir = freshVault();
    const plan = writePlan([{ type: 'source', title: 'Racer', url: 'https://example.com/race' }, { type: 'question', title: 'Later' }]);
    const r = runBatch(dir, plan, { ...NOW, continue: keepGoing });
    assert.equal(readFileSync(join(dir, 'sources/2026-06-12-racer.md'), 'utf8'), winner);
    if (conflict) {
      assert.equal(r.errors[0].index, 0); assert.match(r.errors[0].error, /^id taken:/);
      assert.deepEqual(r.skipped, []);
    } else {
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.skipped, [{ index: 0, state: 'reused', id: '2026-06-12-racer', reason: 'existing entry with same url' }]);
    }
    assert.equal(existsSync(join(dir, 'questions/2026-06-12-later.md')), !conflict || keepGoing);
    assert.equal(r.created.length, !conflict || keepGoing ? 1 : 0);
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(plan);
  }
});

function batchFixture(t, text) {
  const dir = realpathSync(freshVault());
  const root = dirname(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = join(root, 'plan.json');
  writeFileSync(plan, text);
  return { dir, root, plan };
}

function snapshotBatchVault(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [entry.name, { link: readlinkSync(path) }];
    return [entry.name, entry.isDirectory() ? snapshotBatchVault(path) : readFileSync(path)];
  });
}

const storedBatchConflict = 'entry id 2026-06-12-batch-collision already exists in questions/ with other content; give this entry a more specific title';

test('batch: a note whose id is taken by a note with other content is an error of its item and nothing is written', t => {
  const note = { type: 'note', title: 'One two three four five six original', sources: ['2026-01-01-a'], body: 'First body.' };
  const { dir, root, plan } = batchFixture(t, JSON.stringify([note]));
  const capture = () => {
    const reply = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'capture', '--vault', dir, '--batch', plan],
      { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(reply.error);
    return reply;
  };
  const first = capture();
  assert.equal(first.status, 0, first.stderr);
  const id = JSON.parse(first.stdout).created[0].id;
  assert.match(id, /^\d{4}-\d{2}-\d{2}-one-two-three-four-five-six$/);
  writeFileSync(plan, JSON.stringify([{ ...note, title: 'One two three four five six revised', body: 'Second body.' }]));
  const before = snapshotBatchVault(dir);
  const reply = capture();
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.equal(reply.status, 1, reply.stdout);
  assert.deepEqual(JSON.parse(reply.stdout), {
    notWritten: [], created: [], skipped: [], errors: [{ index: 0, state: 'conflict', error: `entry id ${id} already exists in notes/ with other content; give this entry a more specific title` }],
  });
});

test('batch: two items of one plan with one id and other content are refused at the second', t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([
    { type: 'question', title: 'Batch collision', body: 'First body.' },
    { type: 'question', title: 'Batch collision', body: 'Second body.' },
  ]));
  const before = snapshotBatchVault(dir);
  const reply = runBatch(dir, plan, NOW);
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(reply, {
    notWritten: [{ index: 0, state: 'failed', reason: 'another item of the plan was refused' }], created: [], skipped: [],
    errors: [{ index: 1, state: 'conflict', error: 'entry id 2026-06-12-batch-collision is already taken by an earlier item of this plan with other content; give this entry a more specific title' }],
  });
});

test('batch: with --continue the other items are written and the stored entry keeps its bytes', t => {
  const stored = { type: 'question', title: 'Batch collision', body: 'First body.' };
  const { dir, plan } = batchFixture(t, JSON.stringify([stored]));
  assert.deepEqual(runBatch(dir, plan, NOW).errors, []);
  const before = snapshotBatchVault(dir);
  writeFileSync(plan, JSON.stringify([{ ...stored, body: 'Second body.' }, { type: 'question', title: 'Other question' }]));
  const reply = runBatch(dir, plan, { ...NOW, continue: true });
  const sibling = join(dir, 'questions', '2026-06-12-other-question.md');
  assert.deepEqual(reply, {
    errors: [{ index: 0, state: 'conflict', error: storedBatchConflict }], skipped: [], notWritten: [],
    created: [{ index: 1, state: 'created', id: '2026-06-12-other-question', path: sibling }],
  });
  assert.equal(readEntry(sibling).data.title, 'Other question');
  const allowedChanges = new Map([
    ['questions', '2026-06-12-other-question.md'],
    ['_index', 'manifest-stamp.json'],
  ]);
  const stableFiles = snapshot => snapshot.filter(([name]) => name !== '.vault-manifest.json').map(([name, contents]) =>
    [name, allowedChanges.has(name) ? contents.filter(([file]) => file !== allowedChanges.get(name)) : contents]);
  assert.deepEqual(stableFiles(snapshotBatchVault(dir)), stableFiles(before));
});

test('batch: a plan captured twice is skipped the second time', t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([
    { type: 'question', title: 'How steady?', body: 'The same text.' },
    { type: 'note', title: 'Steady answer', sources: ['2026-01-01-a'], related: ['2026-06-12-how-steady'] },
  ]));
  assert.deepEqual(runBatch(dir, plan, NOW).errors, []);
  const before = snapshotBatchVault(dir);
  const reply = runBatch(dir, plan, NOW);
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(reply, {
    created: [], errors: [], notWritten: [],
    skipped: [
      { index: 0, state: 'reused', id: '2026-06-12-how-steady', reason: 'entry id 2026-06-12-how-steady already exists in questions/ (supersede via verify, do not overwrite)' },
      { index: 1, state: 'reused', id: '2026-06-12-steady-answer', reason: 'entry id 2026-06-12-steady-answer already exists in notes/ (supersede via verify, do not overwrite)' },
    ],
  });
});

test('batch: an identical replay refuses a vault with a malformed entry without writes', async t => {
  const { dir, root, plan } = batchFixture(t, JSON.stringify([{ type: 'question', title: 'Replay question' }]));
  assert.match(relative(realpathSync(tmpdir()), root), /^rv-batch-[^/\\]+$/);
  assert.equal(dir, join(root, 'v'));
  const first = runBatch(dir, plan, NOW);
  assert.deepEqual(first.errors, []);
  assert.equal(first.created.length, 1);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', '2026-01-01-broken.md'), '---\ntitle: Broken\n');
  const before = snapshotBatchVault(dir);

  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW.now) });
  const argv = process.argv, exitCode = process.exitCode;
  const stdout = t.mock.method(process.stdout, 'write', () => true);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  let status;
  try {
    process.argv = [process.execPath, 'research-vault', 'capture', '--cwd', root, '--vault', dir, '--batch', plan];
    await main();
    status = process.exitCode;
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    t.mock.restoreAll();
  }
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.equal(status, 2, stdout.mock.calls.map(call => call.arguments[0]).join(''));
  assert.match(stderr.mock.calls.map(call => call.arguments[0]).join(''),
    /notes[/\\]2026-01-01-broken\.md: missing or malformed frontmatter/);
});

test('batch: a question that appears with other content during the write is an error and keeps its bytes', async t => {
  const { dir, plan } = batchFixture(t, '[{"type":"question","title":"Batch collision"}]');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const open = fs.openSync;
  const folder = join(dir, 'questions');
  mkdirSync(folder, { recursive: true });
  const destination = join(folder, '2026-06-12-batch-collision.md');
  let beforePublication;
  t.mock.method(fs, 'openSync', (name, flags, ...rest) => {
    if (!beforePublication && dirname(name) === folder && String(name).includes('.rv-atomic-') && flags === 'wx') {
      writeFileSync(destination, 'Winner bytes.');
      beforePublication = snapshotBatchVault(dir);
    }
    return open(name, flags, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const reply = runBatch(dir, plan, NOW);
  assert.ok(beforePublication);
  assert.deepEqual(snapshotBatchVault(dir), beforePublication);
  assert.deepEqual(reply, { notWritten: [], created: [], skipped: [], errors: [{ index: 0, state: 'conflict', error: storedBatchConflict }] });
});

for (const [name, linkedFolder] of [
  ['batch: an id taken by a link that leads outside the vault is an error, and the outside file is not read or changed', false],
  ['batch: an id taken in a folder that is a link leading outside the vault is an error, and the outside folder is not changed', true],
]) {
  test(name, { skip: process.platform === 'win32' && 'symlink creation can require Windows privileges' }, async t => {
    const { dir, root, plan } = batchFixture(t, '[{"type":"question","title":"Batch collision"}]');
    const outside = join(root, 'outside');
    const folder = join(dir, 'questions');
    const filename = '2026-06-12-batch-collision.md';
    const outsidePath = join(outside, filename);
    const entryPath = join(folder, filename);
    mkdirSync(outside);
    writeFileSync(outsidePath, 'Outside bytes.');
    if (linkedFolder) {
      symlinkSync(outside, folder, 'dir');
    } else {
      mkdirSync(folder, { recursive: true });
      symlinkSync(outsidePath, entryPath, 'file');
    }
    const before = snapshotBatchVault(root);
    const { default: fs } = await import('node:fs');
    const { syncBuiltinESMExports } = await import('node:module');
    const read = fs.readFileSync;
    const outsideReads = [];
    t.mock.method(fs, 'readFileSync', (path, ...options) => {
      if (path === entryPath || path === outsidePath) outsideReads.push(path);
      return read(path, ...options);
    });
    syncBuiltinESMExports();
    let reply;
    try { reply = runBatch(dir, plan, NOW); }
    finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    assert.deepEqual(snapshotBatchVault(root), before);
    assert.deepEqual(outsideReads, []);
    assert.deepEqual(reply, {
      notWritten: [], created: [], skipped: [],
      errors: [{ index: 0, state: 'failed', error: `entry id 2026-06-12-batch-collision is taken in questions/ by something that cannot be compared: ${join('questions', filename)}: path is outside the vault or cannot be resolved` }],
    });
  });
}

test('batch refuses a null second item and holds back the valid first item', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"question","title":"Good item"},null]');
  const before = snapshotBatchVault(dir);
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [{ index: 1, state: 'failed', error: 'item must be a JSON object' }], created: [], skipped: [],
    notWritten: [{ index: 0, state: 'failed', reason: 'another item of the plan was refused' }],
  });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('batch reports the JSON parse error for a malformed plan without writing', t => {
  const { dir, plan } = batchFixture(t, '[');
  const before = snapshotBatchVault(dir);
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [{ index: -1, state: 'failed', error: 'cannot read plan: Unexpected end of JSON input' }], notWritten: [], created: [], skipped: [],
  });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('batch refuses a JSON object at the root of a plan without writing', t => {
  const { dir, plan } = batchFixture(t, '{"type":"question","title":"Object plan"}');
  const before = snapshotBatchVault(dir);
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [{ index: -1, state: 'failed', error: 'plan must be a non-empty JSON array' }], notWritten: [], created: [], skipped: [],
  });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('batch reports a numeric domain using the controlled-value refusal without writing', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"question","title":"Numeric domain","domain":7}]');
  const before = snapshotBatchVault(dir);
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [{ index: 0, state: 'failed', error: 'unknown domain: 7 (allowed: software-engineering, systems-infrastructure, data-ml, security, learning, llm-assisted-dev, meta, natural-science, humanities, business-finance, health-fitness, language-learning, arts-crafts)' }],
    notWritten: [], created: [], skipped: [],
  });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('batch refuses contentFile: true without writing to the vault', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"question","title":"Boolean path","contentFile":true}]');
  const before = snapshotBatchVault(dir);
  const result = runBatch(dir, plan, NOW);
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result, {
    errors: [{ index: 0, state: 'failed', error: 'contentFile must be a path' }], notWritten: [], created: [], skipped: [],
  });
});

test('batch refuses contentFile: 7 without writing to the vault', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"question","title":"Numeric path","contentFile":7}]');
  const before = snapshotBatchVault(dir);
  const result = runBatch(dir, plan, NOW);
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result, {
    errors: [{ index: 0, state: 'failed', error: 'contentFile must be a path' }], notWritten: [], created: [], skipped: [],
  });
});

test('batch captures a source with inline content when contentFile is null', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"source","title":"Inline source","url":"https://example.org/inline","contentFile":null,"content":"Inline content.","storeBody":true}]');
  const path = join(dir, 'sources', '2026-06-12-inline-source.md');
  assert.deepEqual(runBatch(dir, plan, { ...NOW, ackDataEgress: true }), {
    errors: [], notWritten: [], created: [{ index: 0, state: 'created', id: '2026-06-12-inline-source', path }], skipped: [],
  });
  assert.match(readEntry(path).body, /Inline content\./);
});

test('URL-list ingest reports an HTTP failure status without writing', async t => {
  const dir = realpathSync(freshVault());
  const root = dirname(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const list = join(root, 'urls.txt');
  writeFileSync(list, 'https://example.org/gone\n');
  const before = snapshotBatchVault(dir);
  const result = await ingest(dir, list, { ...NOW, fetch: async () => ({ status: 410, body: BODY_A }) });
  assert.deepEqual(result, { errors: [{ index: 0, state: 'failed', error: 'fetch failed: http 410' }], notWritten: [], created: [], skipped: [] });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('batch reports every unresolved reference in one item without writing', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"note","title":"Unresolved","sources":["first-missing","second-missing"]}]');
  const before = snapshotBatchVault(dir);
  assert.deepEqual(runBatch(dir, plan, NOW), {
    errors: [
      { index: 0, state: 'failed', error: 'unresolved reference: first-missing' },
      { index: 0, state: 'failed', error: 'unresolved reference: second-missing' },
    ],
    notWritten: [], created: [],
    skipped: [],
  });
  assert.deepEqual(snapshotBatchVault(dir), before);
});

test('capture --batch uses one clock read for both entries and the manifest', { timeout: 30000 }, t => {
  const { dir, root, plan } = batchFixture(t, '[{"type":"question","title":"First"},{"type":"question","title":"Second"}]');
  const clock = join(root, 'clock.mjs');
  const reads = join(root, 'reads');
  writeFileSync(clock, `
    import { writeFileSync } from 'node:fs';
    let count = 0;
    globalThis.Date = new Proxy(Date, {
      construct(target, args) {
        return args.length ? new target(...args) : new target(Date.UTC(2026, 5, 12 + count++));
      },
    });
    process.on('exit', () => writeFileSync(${JSON.stringify(reads)}, String(count)));
  `);
  const result = spawnSync(process.execPath, ['--import', clock, join(REPO_ROOT, 'bin', 'research-vault.mjs'),
    'capture', '--vault', dir, '--batch', plan], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['first', 'second']) {
    const { data } = readEntry(join(dir, 'questions', `2026-06-12-${name}.md`));
    assert.deepEqual([data.created, data.verifications[0].date], ['2026-06-12', '2026-06-12']);
  }
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2026-06-12');
  assert.equal(readFileSync(reads, 'utf8'), '1');
});

const BATCH_SOURCE = { type: 'source', title: 'B5 batch source', url: 'https://example.org/b5-batch' };

test('a batch that waited reports a source stored meanwhile as reused', { timeout: 5000 }, async t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([BATCH_SOURCE]));
  const output = captureCommandOutput(t);
  const lock = takeWriterLock(dir, 'other-capture', new Date());
  assert.equal(lock.stage, undefined);
  const before = snapshotBatchVault(dir);
  const waiting = run({ vault: dir, batch: plan });
  try {
    await delay(20);
    assert.equal(output.stdout, '');
    assert.deepEqual(snapshotBatchVault(dir), before);
    captureEntry(dir, { ...BATCH_SOURCE, title: 'Other title', now: '2026-01-01' });
  } finally {
    lock.release();
    await waiting;
  }
  assert.equal(await waiting, 0);
  assert.deepEqual(JSON.parse(output.stdout), {
    created: [], errors: [], notWritten: [],
    skipped: [{ index: 0, state: 'reused', id: '2026-01-01-other-title', reason: 'existing entry with same url' }],
  });
  assert.equal(buildManifest(dir).entries.filter(row => row.source_url === BATCH_SOURCE.url).length, 1);
});

test('a batch whose manifest cannot be written still lists what it created', async t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([BATCH_SOURCE]));
  const output = captureCommandOutput(t);
  const id = new Date().toISOString().slice(0, 10) + '-b5-batch-source';
  const path = join(dir, 'sources', id + '.md');
  mkdirSync(join(dir, '.vault-manifest.json'));
  const status = await run({ vault: dir, batch: plan }).catch(error => {
    assert.match(error.message, /EISDIR|ENOTDIR|EPERM/);
    return 2;
  });
  assert.equal(readEntry(path).data.source_url, BATCH_SOURCE.url);
  assert.equal(status, 1);
  const result = JSON.parse(output.stdout);
  assert.deepEqual(result.created, [{ index: 0, id, path, state: 'created-needs-repair' }]);
  assert.deepEqual(result.errors.map(({ index, state }) => ({ index, state })), [{ index: -1, state: 'created-needs-repair' }]);
  assert.match(result.errors[0].error, /the change is saved, but the manifest is not/);
});

test('a repeated item is not called reused when another item stops the batch', t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([BATCH_SOURCE, BATCH_SOURCE, null]));
  const before = snapshotBatchVault(dir);
  const result = runBatch(dir, plan, NOW);
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.notWritten, [
    { index: 0, state: 'failed', reason: 'another item of the plan was refused' },
    { index: 1, state: 'failed', reason: 'item 0, which this item repeats, was not written' },
  ]);
});

function refuseBatchLink(t) {
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (String(to).endsWith('-b5-batch-source.md')) throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
    return link(from, to);
  });
  syncBuiltinESMExports();
}

test('a repeated item is not called reused when the write of its original fails', t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([BATCH_SOURCE, BATCH_SOURCE]));
  const before = snapshotBatchVault(dir);
  refuseBatchLink(t);
  let result;
  try { result = runBatch(dir, plan, NOW); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.notWritten, [{ index: 1, state: 'failed', reason: 'item 0, which this item repeats, was not written' }]);
});

test('a batch that stopped names the items it did not reach', t => {
  const { dir, plan } = batchFixture(t, JSON.stringify([BATCH_SOURCE, { type: 'question', title: 'Unreached' }]));
  const before = snapshotBatchVault(dir);
  refuseBatchLink(t);
  let result;
  try { result = runBatch(dir, plan, NOW); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result.notWritten, [{ index: 1, state: 'failed', reason: 'the batch stopped before this item' }]);
});

test('an address list is fetched with the lock free', async t => {
  const { dir, root } = batchFixture(t, '[]');
  const list = join(root, 'urls.txt');
  writeFileSync(list, BATCH_SOURCE.url);
  let heldDuringFetch;
  const result = await ingest(dir, list, { ...NOW, async fetch() {
    heldDuringFetch = existsSync(join(dir, '.capture-operations', 'writer.lock'));
    return { status: 200, body: Buffer.from('<title>B5 batch source</title>') };
  } });
  assert.equal(heldDuringFetch, false);
  assert.equal(result.created.length, 1);
});

test('capture --batch reports an invalid address as a failed item without writing', t => {
  const vault = freshVault();
  t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
  const plan = join(dirname(vault), 'bad-address.json');
  writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Rejected address', url: 'htps://example.org/page' }]));
  const before = snapshotBatchVault(vault);
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'capture',
    '--vault', vault, '--batch', plan], { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.deepEqual(snapshotBatchVault(vault), before);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).errors, [{
    index: 0, state: 'failed', error: 'invalid address htps://example.org/page: its scheme is "htps"; did you mean https?',
  }]);
});

test('a JSON capture plan requesting body storage without text writes nothing', t => {
  const { dir, plan } = batchFixture(t, '[{"type":"source","title":"Missing text","url":"https://example.org/blank","storeBody":true}]');
  const before = snapshotBatchVault(dir);
  const result = runBatch(dir, plan, { ...NOW, ackDataEgress: true });
  assert.deepEqual(snapshotBatchVault(dir), before);
  assert.deepEqual(result, {
    created: [], skipped: [], notWritten: [], errors: [{
      index: 0, state: 'failed',
      error: '--store-body needs text: pass --content-file <file> that is not empty, or capture without it and then run capture --fill <id> --ack-data-egress',
    }],
  });
});

test('URL-list ingest stores a blank page as a pointer and keeps another page’s text', async t => {
  const vault = freshVault();
  t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
  const blank = 'https://example.org/blank.html';
  const full = 'https://example.org/full.html';
  const list = join(dirname(vault), 'pages.txt');
  writeFileSync(list, `${blank}\n${full}\n`);
  const pages = new Map([
    [blank, '<html><body> </body></html>'],
    [full, '<html><head><title>Full page</title></head><body><p>Useful passage.</p></body></html>'],
  ]);
  const fetch = async url => ({ status: 200, body: Buffer.from(pages.get(url)) });
  const result = await ingest(vault, list, { ...NOW, fetch, storeBody: true, ackDataEgress: true });
  assert.deepEqual(result.errors, []);
  const stored = result.created.map(({ path }) => readEntry(path));
  assert.deepEqual(stored.map(({ data }) => data.source_url), [blank, full]);
  assert.match(stored[0].body.trim(), /^# [^\n]+$/);
  assert.match(stored[1].body, /\nUseful passage\.\n/);
});

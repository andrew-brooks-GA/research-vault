import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, cpSync, existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import net from 'node:net';
import { captureCommandOutput, REPO_ROOT, testEnv, parseArgs, lintAndReport } from './helpers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { tmpdir } from 'node:os';
import nodePath, { dirname, join } from 'node:path';
import { run, runBatch } from '../bin/commands/capture.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { entryReferences, prepareEntry } from '../bin/lib/capture-entry.ts';
import { makeId } from '../bin/lib/ids.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';
import { readEntry, writeEntry } from '../bin/lib/fsutil.ts';
import { lintVault } from '../bin/lib/lintrules.ts';
import { refreshVault } from '../bin/commands/refresh.ts';
import { writeBlocklist } from './blocklist.test.mjs';
import { loadSchema, fieldOrder } from '../bin/lib/schema.ts';
import { buildExport } from '../bin/lib/exportjsonl.ts';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const statement = { type: 'source', title: 'Statement', url: 'https://example.org/mission', subjectName: 'Mission', subjectVersion: '1' };
const missingHash = 'unhashed of 2026-01-01-statement (existing source has no content hash. Retry with --subject-name, a new --subject-version and a title giving an unused id)';

for (const [name, oldText, newText, answer] of [
  ['changed text without a stored hash', 'First', 'Second', missingHash],
  ['matching hashes', 'First', 'First', 'duplicate of 2026-01-01-statement'],
  ['pointer against a hashed entry', 'First', '', 'duplicate of 2026-01-01-statement'],
  ['two pointers', '', '', 'duplicate of 2026-01-01-statement'],
]) {
  test(`capture comparison with ${name}`, { timeout: 30000 }, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const old = captureEntry(dir, { ...statement, now: '2026-01-01', content: oldText, storeBody: oldText !== '', ackDataEgress: true });
    if (answer === missingHash) {
      const text = readFileSync(old.path, 'utf8');
      assert.match(text, /First/);
      writeFileSync(old.path, text.replace(/^content_hash:.*\n/m, ''));
    }
    const before = snapshotTree(dir);
    const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--type', 'source', '--title', 'Again',
      '--url', statement.url, '--subject-name', 'Mission', '--subject-version', '1',
      ...(newText ? ['--content', newText, '--store-body', '--ack-data-egress'] : [])],
    { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.deepEqual(snapshotTree(dir), before);
    assert.equal(result.status, 1, result.stderr);
    if (answer === missingHash) assert.equal(result.stdout, answer + '\n');
    else assert.ok(result.stdout.startsWith(answer + ' ('), result.stdout);
  });
}

for (const [result, oldText, reason] of [
  ['unhashed', '', 'existing source has no content hash. Retry with --subject-name, a new --subject-version and a title giving an unused id'],
  ['duplicate', 'Second', 'existing entry with same url + version'],
  ['ambiguous', 'First', 'content changed at same url+version — verify (edit / new version / supersede)'],
]) {
  test(`capture --json reports ${result} with the existing id and reason`, { timeout: 30000 }, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    captureEntry(dir, { ...statement, now: '2026-01-01', content: oldText });
    const before = snapshotTree(dir);
    const reply = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--json', '--type', 'source',
      '--title', 'Again', '--url', statement.url, '--subject-name', 'Mission', '--subject-version', '1',
      '--content', 'Second', '--store-body', '--ack-data-egress'],
    { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(reply.error);
    assert.deepEqual(snapshotTree(dir), before);
    assert.equal(reply.status, 1, reply.stderr);
    assert.deepEqual(JSON.parse(reply.stdout), { state: result === 'duplicate' ? 'reused' : 'conflict', result, id: '2026-01-01-statement', reason });
  });
}

for (const mode of ['single capture', 'JSON batch']) {
  test(`${mode} reports changed text against the active source when a superseded hash matches`, { timeout: 30000 }, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const active = '2026-01-01-active';
    for (const [id, status, body, hash] of [
      [active, 'active', 'new text', 'cb0208b0b1fa06bc59f85c8b2be1e45ff2ef6ddbf0cef02e9f276b8208ea48ab'],
      ['2026-01-02-old', 'superseded', 'old text', 'c9fbd865f5b1419c9e65d4381bfee26fb252a303d4cdd689aed446bf252ca847'],
    ]) {
      writeFileSync(join(dir, 'sources', id + '.md'), `---
type: source
title: ${id}
source_url: ${statement.url}
subject:
  name: Mission
  version: "1"
content_hash: sha256:${hash}
status: ${status}
${status === 'superseded' ? 'superseded_by: ' + active + '\n' : ''}---
${body}
`);
    }
    const plan = join(dirname(dir), 'plan.json');
    writeFileSync(plan, JSON.stringify([{ ...statement, content: 'old text', storeBody: true }]));
    const args = mode === 'JSON batch' ? ['--batch', plan] : ['--type', 'source', '--title', statement.title,
      '--url', statement.url, '--subject-name', 'Mission', '--subject-version', '1', '--content', 'old text', '--store-body'];
    const before = snapshotTree(dir);
    const reply = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--ack-data-egress', ...args],
      { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(reply.error);
    assert.deepEqual(snapshotTree(dir), before);
    assert.equal(reply.status, 1, reply.stderr);
    if (mode === 'JSON batch') {
      const result = JSON.parse(reply.stdout);
      assert.deepEqual(result.skipped, []);
      assert.equal(result.errors[0].index, 0);
      assert.match(result.errors[0].error, /content changed .*2026-01-01-active/);
    } else assert.match(reply.stdout, /^ambiguous of 2026-01-01-active /);
  });
}

test('capture prefers an exact hash over an unhashed match in either order', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const source = { source_url: statement.url, subject: { name: 'Mission', version: '1' } };
  const legacy = { ...source, id: 'legacy' };
  const exact = { ...source, id: 'exact', content_hash: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  const before = snapshotTree(dir);
  for (const manifestEntries of [[legacy, exact], [exact, legacy]]) {
    const { dedup } = prepareEntry(dir, { ...statement, content: 'abc', storeBody: true, ackDataEgress: true }, { manifestEntries });
    assert.deepEqual(snapshotTree(dir), before);
    assert.equal(dedup.kind, 'duplicate');
    assert.equal(dedup.id, 'exact');
  }
});

const planError = 'unhashed of 2026-01-01-statement (existing source has no content hash. Edit the JSON item: set subjectName, an unused subjectVersion and a title giving an unused id)';

test('capture --batch retries an unhashed item with the advised JSON fields', { timeout: 30000 }, t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  captureEntry(dir, { ...statement, now: '2026-01-01' });
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([{ ...statement, storeBody: true, content: 'Second' }]));
  const before = snapshotTree(dir);
  const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--batch', plan, '--ack-data-egress'],
    { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.deepEqual(snapshotTree(dir), before);
  assert.deepEqual(JSON.parse(result.stdout), { errors: [{ index: 0, state: 'conflict', error: planError }], created: [], skipped: [], notWritten: [] });
  assert.equal(result.status, 1);
  const [item] = JSON.parse(readFileSync(plan, 'utf8'));
  writeFileSync(plan, JSON.stringify([{ ...item, subjectName: 'Mission', subjectVersion: '2', title: 'Revised' }]));
  const retry = runBatch(dir, plan, { now: '2026-01-01', ackDataEgress: true });
  assert.deepEqual(retry.errors, []);
  assert.equal(retry.created[0].id, '2026-01-01-revised');
  const entry = readEntry(retry.created[0].path);
  assert.equal(entry.data.subject.version, '2');
  assert.match(entry.body, /Second/);
});

test('capture --batch reports a missing hash after losing publication', async t => {
  const { default: fs } = await import('node:fs');
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const plan = join(dirname(dir), 'plan.json');
  writeFileSync(plan, JSON.stringify([{ ...statement, storeBody: true, content: 'Second' }]));
  const open = fs.openSync;
  let before;
  t.mock.method(fs, 'openSync', (name, flags, ...rest) => {
    if (!before && String(name).includes('.rv-atomic-') && flags === 'wx') {
      before = [];
      handWrite(dir, 'sources', 'source', '2026-01-01-statement', {
        source_url: statement.url, subject: { name: 'Mission', version: '1' },
      });
      before = snapshotTree(dir);
    }
    return open(name, flags, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = runBatch(dir, plan, { now: '2026-01-01', ackDataEgress: true });
  assert.deepEqual(snapshotTree(dir), before);
  assert.deepEqual(result, { errors: [{ index: 0, state: 'conflict', error: planError }], created: [], skipped: [], notWritten: [] });
});

// Hand-write an entry to disk (mimicking a non-tooling writer that bypasses fail-fast
// capture) so the detective floor can be exercised on bad controlled values.
function handWrite(dir, folder, type, id, extra) {
  const schema = loadSchema(REPO_ROOT);
  const data = {
    title: id, type, created: '2026-01-01',
    domain: ['software-engineering'], stage: schema.taxonomy.stage_by_folder[folder].default,
    topics: ['x'], status: 'active', related: [], volatility: 'slow',
    verifications: [{ date: '2026-01-01', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
    ...extra,
  };
  mkdirSync(join(dir, folder), { recursive: true });
  writeEntry(join(dir, folder, `${id}.md`), data, `# ${id}\n`, fieldOrder(schema, type));
}

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  mkdirSync(join(dir, '.capture-operations'));
  return dir;
}

function snapshotTree(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const path = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshotTree(path) : readFileSync(path)];
  });
}

const invalidIdReason = 'now must be a day (expected a nonempty id with no leading dot and no slash, backslash or control character)';

for (const [description, now, displayedId] of [
  ['a slash that escapes the vault', '../../x', '../../x-probe-title'],
  ['a slash within the type folder', 'a/b', 'a/b-probe-title'],
  ['a leading dot', '.hidden', '.hidden-probe-title'],
  ['a backslash', 'a\\b', 'a\\b-probe-title'],
  ['a line break', 'a\nb', 'a b-probe-title'],
]) {
  test(`prepareEntry refuses an id with ${description} before building an entry path`, t => {
    const dir = freshVault();
    const parent = dirname(dir);
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    writeFileSync(join(parent, 'outside.txt'), 'outside the vault\n');
    const before = snapshotTree(parent);
    const joined = t.mock.method(nodePath, 'join');
    syncBuiltinESMExports();
    try {
      assert.throws(() => prepareEntry(dir, { type: 'snippet', title: 'Probe title', now }), {
        message: `invalid entry id: ${displayedId}: ${invalidIdReason}`,
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(snapshotTree(parent), before);
    const entryJoins = joined.mock.calls.filter(({ arguments: [root, , name] }) =>
      root === dir && typeof name === 'string' && name.endsWith('.md'));
    assert.deepEqual(entryJoins, [], 'no entry path should be built');
  });
}

test('captureEntry refuses an invalid id from programmatic now without changing the vault or its parent', t => {
  const dir = freshVault();
  const parent = dirname(dir);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const before = snapshotTree(parent);
  assert.throws(() => captureEntry(dir, { type: 'snippet', title: 'Probe title', now: '../../x' }), {
    message: `invalid entry id: ../../x-probe-title: ${invalidIdReason}`,
  });
  assert.deepEqual(snapshotTree(parent), before);
});

test('prepareEntry keeps the dated slug and type-folder path for an ordinary now and title', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const { id, path } = prepareEntry(dir, { type: 'snippet', title: 'Probe title', now: '2026-05-27' });
  assert.equal(id, '2026-05-27-probe-title');
  assert.equal(path, join(dir, 'snippets', '2026-05-27-probe-title.md'));
});

for (const [kind, content] of [['numeric', 5], ['object', { a: 1 }]]) {
  test(`prepareEntry refuses ${kind} content without changing the vault`, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const before = snapshotTree(dir);
    assert.throws(() => prepareEntry(dir, { type: 'source', title: 'Invalid content', url: 'https://example.org/content', content }),
      { message: 'content must be a string' });
    assert.deepEqual(snapshotTree(dir), before);
  });

  test(`capture --batch reports ${kind} content as the item's error and leaves the vault unchanged`, { timeout: 30000 }, t => {
    const dir = freshVault();
    t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
    const plan = join(dirname(dir), 'plan.json');
    writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Invalid content', url: 'https://example.org/content', content }]));
    const before = snapshotTree(dir);
    const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--batch', plan],
      { cwd: dirname(dir), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(r.error);
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { errors: [{ index: 0, state: 'failed', error: 'content must be a string' }], created: [], skipped: [], notWritten: [] });
    assert.deepEqual(snapshotTree(dir), before);
  });
}

test('prepareEntry refuses array contentBytes without changing the vault', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const before = snapshotTree(dir);
  assert.throws(() => prepareEntry(dir, { type: 'source', title: 'Invalid bytes', url: 'https://example.org/content', contentBytes: [97] }),
    { message: 'contentBytes must be a string or bytes' });
  assert.deepEqual(snapshotTree(dir), before);
});

const abcHash = 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const hashSource = { type: 'source', title: 'Hash content', url: 'https://example.org/content' };

test('prepareEntry hashes string content as UTF-8', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const prep = prepareEntry(dir, { ...hashSource, content: 'abc' });
  assert.equal(prep.data.content_hash, abcHash);
});

test('prepareEntry hashes Buffer contentBytes as the same bytes supplied by a string', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const prep = prepareEntry(dir, { ...hashSource, content: 'ignored', contentBytes: Buffer.from('abc') });
  assert.equal(prep.data.content_hash, abcHash);
});

test('prepareEntry hashes only the bytes in a Uint8Array view', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const contentBytes = new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4);
  const prep = prepareEntry(dir, { ...hashSource, contentBytes });
  assert.equal(prep.data.content_hash, abcHash);
});

test('prepareEntry derives the id and created day from ctx.now', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const prep = prepareEntry(dir, { type: 'snippet', title: 'Clock probe' }, { now: new Date('2020-01-02T00:00:00Z') });
  assert.equal(prep.id, '2020-01-02-clock-probe');
  assert.equal(prep.data.created, '2020-01-02');
});

test('prepareEntry uses opts.now as the entry day when ctx.now is also supplied', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const prep = prepareEntry(dir, { type: 'snippet', title: 'Clock probe', now: '2021-03-04' }, { now: new Date('2020-01-02T00:00:00Z') });
  assert.equal(prep.id, '2021-03-04-clock-probe');
  assert.equal(prep.data.created, '2021-03-04');
});

test('prepareEntry passes ctx.now to the manifest when opts.now supplies the entry day', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  const before = snapshotTree(dir);
  assert.throws(() => prepareEntry(dir, { ...hashSource, now: '2021-03-04' }, { now: new Date(NaN) }),
    { message: 'buildManifest: now must be a Date' });
  assert.deepEqual(snapshotTree(dir), before);
});

test('entryReferences returns sources, contributing_ids and related in that order', () => {
  assert.deepEqual(entryReferences({ sources: ['source-a', 'source-b'], contributing_ids: ['contributor'], related: ['related'] }),
    ['source-a', 'source-b', 'contributor', 'related']);
});

test('entryReferences returns an empty list when all reference fields are absent', () => {
  assert.deepEqual(entryReferences({}), []);
});

test('entryReferences returns a new array each call', () => {
  const data = {};
  assert.notStrictEqual(entryReferences(data), entryReferences(data));
});

test('capture produces lint-clean entries for ALL six types', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'note', title: 'N', sources: '2026-01-01-a', confidence: 'high', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'synthesis', title: 'S', contributingIds: '2026-01-01-a', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'snippet', title: 'Sn', language: 'python', tested: true, now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'experiment', title: 'E', provider: 'anthropic', modelId: 'claude-opus-4-7', task: 't', outcome: 'success', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'question', title: 'Does X hold?', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.equal(violations.length, 0, 'expected 0 violations, got: ' + JSON.stringify(violations));
});

test('Kubernetes-ecosystem entry: broad domain + tech in topics is lint-clean', () => {
  const dir = freshVault();
  const r = captureEntry(dir, {
    type: 'source', title: 'vcluster config docs', url: 'https://docs.vcluster.com/config',
    domain: 'systems-infrastructure', topics: 'kubernetes,vcluster,multi-tenancy',
    subjectName: 'vcluster', subjectVersion: '0.19', series: 'vcluster-config',
    now: '2026-05-27', pluginRoot: REPO_ROOT,
  });
  assert.equal(r.dedup, null);
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.equal(violations.length, 0, 'expected 0 violations, got: ' + JSON.stringify(violations));
});

test('creates a conformant source entry and is lint-clean', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'source', title: 'New Article', url: 'https://new.example.com/post', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.equal(r.dedup, null);
  assert.ok(existsSync(r.path));
  assert.match(r.id, /^2026-05-27-new-article$/);
});

test('dedup: same normalized url + same subject.version returns existing', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'Dup', url: 'https://dup.example.com/x', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const r2 = captureEntry(dir, { type: 'source', title: 'Dup Again', url: 'https://dup.example.com/x/?utm_source=z', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(r2.dedup);
  assert.match(r2.dedup.reason, /url/);
});

test('dedup bypassed for distinct subject.version (version succession)', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'vc 19', url: 'https://docs.vcluster.com/config', subjectName: 'vcluster', subjectVersion: '0.19', series: 'vcluster-config', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const r2 = captureEntry(dir, { type: 'source', title: 'vc 20', url: 'https://docs.vcluster.com/config', subjectName: 'vcluster', subjectVersion: '0.20', series: 'vcluster-config', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.equal(r2.dedup, null);
});

test('stores content_hash and normalizes topics through aliases', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'source', title: 'Hashed', url: 'https://h.example.com/x', content: 'hello world', topics: 'tdd,go', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const e = readEntry(r.path);
  assert.equal(e.data.content_hash, sha256Tagged('hello world'));
  assert.ok(e.data.topics.includes('test-driven-development')); // 'tdd' alias-normalized
  assert.ok(e.data.topics.includes('go'));
});

test('content-file hashes the local file bytes, matching inline content', async () => {
  const dir = freshVault();
  const tmp = join(mkdtempSync(join(tmpdir(), 'rv-cf-')), 'src.txt');
  writeFileSync(tmp, 'hello world', 'utf8');
  const code = await run({ type: 'source', title: 'CF', url: 'https://cf.example.com/x', 'content-file': tmp, vault: dir });
  assert.equal(code, 0);
  const e = readEntry(join(dir, 'sources', makeId(new Date().toISOString().slice(0, 10), 'CF') + '.md'));
  assert.equal(e.data.content_hash, sha256Tagged('hello world'));
});

test('captured_via persists and stays lint-clean', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'source', title: 'CV', url: 'https://cv.example.com/x', capturedVia: 'manual paste 2026-05-27', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.equal(readEntry(r.path).data.captured_via, 'manual paste 2026-05-27');
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.equal(violations.length, 0, 'expected 0 violations, got: ' + JSON.stringify(violations));
});

test('store-body without ack throws and writes nothing', () => {
  const dir = freshVault();
  assert.throws(
    () => captureEntry(dir, { type: 'source', title: 'B', url: 'https://b.example.com/x', content: 'BODY TEXT', storeBody: true, now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /ack.*egress|egress.*ack/i,
  );
  const id = makeId('2026-05-27', 'B');
  assert.ok(!existsSync(join(dir, 'sources', `${id}.md`)), 'no entry file should be written on rejection');
});

test('store-body with ack appends content to body; default keeps it out', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'source', title: 'B', url: 'https://b.example.com/x', content: 'BODY TEXT', storeBody: true, ackDataEgress: true, now: '2026-05-27', pluginRoot: REPO_ROOT });
  const { body } = readEntry(r.path);
  assert.ok(body.startsWith('# B'), 'body should start with H1');
  assert.ok(body.includes('BODY TEXT'), 'body should include the stored content');

  const dir2 = freshVault();
  const r2 = captureEntry(dir2, { type: 'source', title: 'B2', url: 'https://b2.example.com/x', content: 'BODY TEXT', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(!readEntry(r2.path).body.includes('BODY TEXT'), 'default capture body must not include the content');
});

test('tripwire: same url+version but different content surfaces ambiguity', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'V1', url: 'https://t.example.com/p', content: 'AAA', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const r2 = captureEntry(dir, { type: 'source', title: 'V2', url: 'https://t.example.com/p', content: 'BBB', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(r2.dedup);
  assert.equal(r2.dedup.kind, 'ambiguous');
  assert.match(r2.dedup.reason, /content/);
});

test('exact duplicate: same url+version+content is a plain (non-ambiguous) dup', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'V1', url: 'https://e2.example.com/p', content: 'SAME', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const r2 = captureEntry(dir, { type: 'source', title: 'V1b', url: 'https://e2.example.com/p', content: 'SAME', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(r2.dedup);
  assert.equal(r2.dedup.kind, 'duplicate');
});

test('captures source with authority_tier and authority_basis, lint-clean', () => {
  const dir = freshVault();
  const r = captureEntry(dir, {
    type: 'source', title: 'Auth K8s', url: 'https://kubernetes.io/docs/x',
    authorityTier: 'primary', authorityBasis: 'official-docs',
    now: '2026-05-27', pluginRoot: REPO_ROOT,
  });
  const e = readEntry(r.path);
  assert.equal(e.data.authority_tier, 'primary');
  assert.equal(e.data.authority_basis, 'official-docs');
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.equal(violations.length, 0, 'expected 0 violations, got: ' + JSON.stringify(violations));
});

test('captures synthesis with synthesis_basis: primary-rollup', () => {
  const dir = freshVault();
  const r = captureEntry(dir, {
    type: 'synthesis', title: 'Version diff', contributingIds: '2026-01-01-a',
    synthesisBasis: 'primary-rollup', now: '2026-05-27', pluginRoot: REPO_ROOT,
  });
  const e = readEntry(r.path);
  assert.equal(e.data.synthesis_basis, 'primary-rollup');
});

test('lint rejects unknown synthesis_basis / authority_tier / authority_basis values', () => {
  const dir = freshVault();
  // Fail-fast capture would refuse these, so hand-write the bogus entries (a non-tooling
  // writer) and assert the detective floor still surfaces them.
  handWrite(dir, 'synthesis', 'synthesis', '2026-01-01-bad-sb', { contributing_ids: ['2026-01-01-a'], synthesis_basis: 'nonsense' });
  handWrite(dir, 'sources', 'source', '2026-01-01-bad-tier', { source_type: 'article', source_url: 'https://bt.example.com/x', authority_tier: 'mid' });
  handWrite(dir, 'sources', 'source', '2026-01-01-bad-ab', { source_type: 'article', source_url: 'https://bb.example.com/x', authority_basis: 'tweet' });
  const { violations } = lintVault(dir, REPO_ROOT);
  const codes = violations.map(v => v.code);
  assert.ok(codes.includes('ENUM_SYNTHESIS_BASIS'), 'expected ENUM_SYNTHESIS_BASIS: ' + codes.join(','));
  assert.ok(codes.includes('ENUM_AUTHORITY_TIER'), 'expected ENUM_AUTHORITY_TIER: ' + codes.join(','));
  assert.ok(codes.includes('ENUM_AUTHORITY_BASIS'), 'expected ENUM_AUTHORITY_BASIS: ' + codes.join(','));
});

test('capture rejects unknown controlled values up front and writes nothing', () => {
  const dir = freshVault();
  assert.throws(
    () => captureEntry(dir, { type: 'note', title: 'Bad conf', sources: '2026-01-01-a', confidence: 'certain', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /unknown confidence: certain/,
  );
  const id = makeId('2026-05-27', 'Bad conf');
  assert.ok(!existsSync(join(dir, 'notes', `${id}.md`)), 'no entry file should be written on rejection');
});

const SECTIONS = {
  source: ['## What it says', '## Authority & scope', '## Open questions'],
  note: ['## Load-bearing claims', '## Caveats / scope', "## How I'd use this"],
  synthesis: ['## Question', '## Cross-source claims', '## Tensions', '## What would change my mind'],
  snippet: ['## Usage context', '## Code', '## Caveats'],
  experiment: ['## Task', '## Setup', '## Result', '## Interpretation'],
  question: ['## Why it matters', '## What would answer it', '## Leads'],
};

const SCAFFOLD_ARGS = {
  source: { type: 'source', title: 'Src', url: 'https://sc.example.com/x' },
  note: { type: 'note', title: 'N', sources: '2026-01-01-a', confidence: 'high' },
  synthesis: { type: 'synthesis', title: 'S', contributingIds: '2026-01-01-a' },
  snippet: { type: 'snippet', title: 'Sn', language: 'python', tested: true },
  experiment: { type: 'experiment', title: 'E', provider: 'anthropic', modelId: 'm', task: 't', outcome: 'success' },
  question: { type: 'question', title: 'Does X hold?' },
};

for (const [type, sections] of Object.entries(SECTIONS)) {
  test(`capture --scaffold seeds ${type} body skeleton, lint-clean`, () => {
    const dir = freshVault();
    const r = captureEntry(dir, { ...SCAFFOLD_ARGS[type], scaffold: true, now: '2026-05-27', pluginRoot: REPO_ROOT });
    const { body, data } = readEntry(r.path);
    assert.ok(body.startsWith(`# ${data.title}`), `body should start with H1: ${body.slice(0, 40)}`);
    for (const s of sections) assert.ok(body.includes(s), `missing section ${s} in ${type} body`);
    const bodyAfterH1 = body.slice(body.indexOf('\n') + 1);
    assert.ok(!/^---/m.test(bodyAfterH1), 'no frontmatter should leak into the body');
    const { violations } = lintVault(dir, REPO_ROOT);
    assert.equal(violations.length, 0, 'expected 0 violations, got: ' + JSON.stringify(violations));
  });
}

test('capture without --scaffold keeps body as bare H1', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'note', title: 'N', sources: '2026-01-01-a', confidence: 'high', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const { body } = readEntry(r.path);
  assert.equal(body, '# N\n');
});

test('capture (all six types) leaves the vault lint-clean under --check', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://s.example.com/x', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'note', title: 'N', sources: '2026-01-01-a', confidence: 'high', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'synthesis', title: 'S', contributingIds: '2026-01-01-a', synthesisBasis: 'primary-rollup', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'snippet', title: 'Sn', language: 'python', tested: true, now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'experiment', title: 'E', provider: 'anthropic', modelId: 'm', task: 't', outcome: 'success', now: '2026-05-27', pluginRoot: REPO_ROOT });
  captureEntry(dir, { type: 'question', title: 'Does X hold?', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const { violations } = lintAndReport(dir, { check: true });
  assert.equal(violations.length, 0, 'expected clean --check after captures: ' + JSON.stringify(violations));
});

test('capture refuses a colliding id and leaves the first entry intact', () => {
  const dir = freshVault();
  const opts = { type: 'note', title: 'Same Title', sources: '2026-01-01-a', confidence: 'high', now: '2026-05-27', pluginRoot: REPO_ROOT };
  const r1 = captureEntry(dir, opts);
  assert.equal(r1.dedup, null);
  const before = readFileSync(r1.path);
  const r2 = captureEntry(dir, opts);
  assert.ok(r2.dedup && r2.dedup.kind === 'duplicate', 'second capture of same id must refuse');
  assert.match(r2.dedup.reason, /already exists/);
  assert.ok(readFileSync(r1.path).equals(before), 'first entry must be byte-identical');
  assert.ok(!lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'), 'manifest not clobbered by the refusal');
});

test('dedup: same url + integer subject.version dedups on recapture', () => {
  const dir = freshVault();
  captureEntry(dir, { type: 'source', title: 'v20', url: 'https://int.example.com/d', subjectName: 'thing', subjectVersion: '20', series: 'thing-rel', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const r2 = captureEntry(dir, { type: 'source', title: 'v20 again', url: 'https://int.example.com/d', subjectName: 'thing', subjectVersion: '20', series: 'thing-rel', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(r2.dedup, 'integer version must still dedup (string/number mismatch fixed)');
  assert.equal(r2.dedup.kind, 'duplicate');
});

test('content-file hashes raw bytes (non-UTF-8) and matches what refresh computes', async () => {
  const dir = freshVault();
  const tmp = join(mkdtempSync(join(tmpdir(), 'rv-bin-')), 'src.bin');
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0x81]);
  writeFileSync(tmp, bytes);
  const code = await run({ type: 'source', title: 'BIN', url: 'https://bin.example.com/x', 'content-file': tmp, vault: dir });
  assert.equal(code, 0);
  const e = readEntry(join(dir, 'sources', makeId(new Date().toISOString().slice(0, 10), 'BIN') + '.md'));
  assert.equal(e.data.content_hash, sha256Tagged(bytes), 'hash must be over raw bytes');
  assert.notEqual(e.data.content_hash, sha256Tagged(bytes.toString('utf8')), 'must not hash the lossy UTF-8 decode');
  const results = await refreshVault(dir, {
    targets: [{ id: e.id, type: 'source', source_url: e.data.source_url, content_hash: e.data.content_hash }],
    fetch: async () => ({ status: 200, hash: sha256Tagged(bytes) }),
  });
  assert.equal(results[0].result, 'confirmed', 'capture and refresh hashing must agree');
});

test('capture seeds an honest `captured` verification, not a fake existence-check', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'source', title: 'Seed', url: 'https://seed.example.com/x', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const v = readEntry(r.path).data.verifications;
  assert.equal(v.length, 1);
  assert.equal(v[0].method, 'captured');
  assert.equal(v[0].result, 'confirmed');
});

test('capture --summary persists on note and synthesis and stays lint-clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-sum-'));
  captureEntry(dir, { type: 'source', title: 'Sock pinning', url: 'https://example.com/pin', now: '2026-01-01' });
  const note = captureEntry(dir, {
    type: 'note', title: 'Pin sockets', sources: '2026-01-01-sock-pinning',
    summary: 'Pin the socket to the validated IP to defeat DNS rebinding.', now: '2026-01-02',
  });
  const syn = captureEntry(dir, {
    type: 'synthesis', title: 'SSRF posture', contributingIds: '2026-01-02-pin-sockets',
    summary: 'Allowlist global-unicast only; pin and re-validate every hop.', now: '2026-01-03',
  });
  assert.equal(readEntry(note.path).data.summary, 'Pin the socket to the validated IP to defeat DNS rebinding.');
  assert.equal(readEntry(syn.path).data.summary, 'Allowlist global-unicast only; pin and re-validate every hop.');
  // Without --summary the field is absent, not empty.
  const bare = captureEntry(dir, { type: 'note', title: 'Bare note', sources: '2026-01-01-sock-pinning', now: '2026-01-04' });
  assert.ok(!('summary' in readEntry(bare.path).data));
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

test('capture body: author prose lands in the body for authored types; source body is gated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-body-'));
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://example.com/b', now: '2026-01-01' });
  const note = captureEntry(dir, {
    type: 'note', title: 'Pinning', sources: '2026-01-01-src',
    body: '## Load-bearing claims\n- Baselines floor versions.\n\n## How I\'d use this\n- Pin via overrides.',
    now: '2026-01-02',
  });
  const text = readFileSync(note.path, 'utf8');
  assert.match(text, /# Pinning\n\n## Load-bearing claims\n- Baselines floor versions\./);
  assert.throws(
    () => captureEntry(dir, { type: 'source', title: 'Gated', url: 'https://example.com/g', body: 'pasted text', now: '2026-01-03' }),
    /store-body/,
  );
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

test('capture --answer-summary writes an answered question the default export emits', () => {
  const dir = freshVault();
  const r = captureEntry(dir, {
    type: 'question', title: 'Does X hold?', state: 'answered',
    answerSummary: 'Yes, under contention the syncer shares the bucket.',
    now: '2026-05-27', pluginRoot: REPO_ROOT,
  });
  const e = readEntry(r.path);
  assert.equal(e.data.state, 'answered');
  assert.equal(e.data.answer_summary, 'Yes, under contention the syncer shares the bucket.');
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
  const recs = buildExport(dir);
  assert.ok(recs.some(x => x.input === 'Does X hold?' && x.output === 'Yes, under contention the syncer shares the bucket.'),
    'default export must emit the answered question: ' + JSON.stringify(recs));
  // Without the flag the field is absent (export would drop the question).
  const bare = captureEntry(dir, { type: 'question', title: 'Open one?', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.ok(!('answer_summary' in readEntry(bare.path).data));
});

test('capture without a title is refused and writes nothing (spec 31, found by its REFERENCE gate)', () => {
  const dir = freshVault();
  assert.throws(() => captureEntry(dir, { type: 'source', url: 'https://notitle.example.com/a' }), /title required/);
  assert.ok(!existsSync(join(dir, 'sources', '2026-06-12-undefined.md')));
});

test('single capture enforces the batch requirements: note/synthesis/source', () => {
  const dir = freshVault();
  assert.throws(
    () => captureEntry(dir, { type: 'note', title: 'No sources', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /note requires sources/,
  );
  assert.throws(
    () => captureEntry(dir, { type: 'synthesis', title: 'No contributors', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /synthesis requires contributingIds/,
  );
  assert.throws(
    () => captureEntry(dir, { type: 'source', title: 'No url', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /source requires url/,
  );
  assert.ok(!existsSync(join(dir, 'sources', makeId('2026-05-27', 'No url') + '.md')), 'nothing written on rejection');
});

test('capture consumes .research-vault.json defaults; explicit flags win; no config unchanged', async () => {
  const cfgDir = mkdtempSync(join(tmpdir(), 'rv-cfgd-'));
  const vault = mkdtempSync(join(tmpdir(), 'rv-cfgv-'));
  writeFileSync(join(cfgDir, '.research-vault.json'), JSON.stringify({
    vault, defaults: { domain: 'security', topics: ['ssrf', 'pinning'], volatility: 'fast' },
  }), 'utf8');
  const today = new Date().toISOString().slice(0, 10);

  // Flags absent → defaults fill domain / topics / volatility.
  await run({ type: 'source', title: 'Cfg src', url: 'https://example.com/cfg', vault, cwd: cfgDir });
  const d = readEntry(join(vault, 'sources', makeId(today, 'Cfg src') + '.md')).data;
  assert.deepEqual(d.domain, ['security']);
  assert.equal(d.volatility, 'fast');
  assert.ok(d.topics.includes('ssrf') && d.topics.includes('pinning'));

  // Explicit flags override the defaults; topics are NOT merged.
  await run({ type: 'source', title: 'Cfg override', url: 'https://example.com/o', domain: 'learning', volatility: 'slow', topics: 'go', vault, cwd: cfgDir });
  const o = readEntry(join(vault, 'sources', makeId(today, 'Cfg override') + '.md')).data;
  assert.deepEqual(o.domain, ['learning']);
  assert.equal(o.volatility, 'slow');
  assert.deepEqual(o.topics, ['go']);

  // No project config → hardcoded fallbacks unchanged.
  const plainVault = mkdtempSync(join(tmpdir(), 'rv-plainv-'));
  const plainCwd = mkdtempSync(join(tmpdir(), 'rv-plainc-'));
  await run({ type: 'source', title: 'Plain', url: 'https://example.com/p', vault: plainVault, cwd: plainCwd });
  const p = readEntry(join(plainVault, 'sources', makeId(today, 'Plain') + '.md')).data;
  assert.deepEqual(p.domain, ['software-engineering']);
  assert.equal(p.volatility, 'slow');
});

test('capture --body-file reads the body from disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-bodyf-'));
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://example.com/bf', now: '2026-01-01' });
  const bf = join(mkdtempSync(join(tmpdir(), 'rv-bf-')), 'body.md');
  writeFileSync(bf, '## Load-bearing claims\n- From a file.', 'utf8');
  const code = await run({ type: 'note', title: 'From File', sources: '2026-01-01-src', 'body-file': bf, vault: dir });
  assert.equal(code, 0);
  const id = makeId(new Date().toISOString().slice(0, 10), 'From File');
  assert.match(readFileSync(join(dir, 'notes', `${id}.md`), 'utf8'), /- From a file\./);
});

test('capture persists a source summary and a synthesis confidence; synthesis confidence has no default (spec 08)', () => {
  const dir = freshVault();
  const s = captureEntry(dir, { type: 'source', title: 'Src with summary', url: 'https://example.com/ss', summary: 'The one claim.', now: '2026-05-28', pluginRoot: REPO_ROOT });
  assert.equal(readEntry(s.path).data.summary, 'The one claim.');
  const y = captureEntry(dir, { type: 'synthesis', title: 'Y conf', contributingIds: '2026-01-01-a', confidence: 'high', now: '2026-05-28', pluginRoot: REPO_ROOT });
  assert.equal(readEntry(y.path).data.confidence, 'high');
  const z = captureEntry(dir, { type: 'synthesis', title: 'Z no conf', contributingIds: '2026-01-01-a', now: '2026-05-28', pluginRoot: REPO_ROOT });
  assert.ok(!('confidence' in readEntry(z.path).data));
  assert.throws(() => captureEntry(dir, { type: 'synthesis', title: 'Bad', contributingIds: '2026-01-01-a', confidence: 'certain', now: '2026-05-28', pluginRoot: REPO_ROOT }), /confidence/);
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.equal(violations.length, 0, JSON.stringify(violations));
});

test('comma lists are trimmed: --topics "tdd, go" aliases and stores go, --sources "a, b" stores b (spec 13)', () => {
  const dir = freshVault();
  const r = captureEntry(dir, { type: 'note', title: 'Trimmed', topics: 'tdd, go', sources: '2026-01-01-a, 2026-01-02-b', related: '2026-01-01-a, ', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const e = readEntry(r.path);
  assert.deepEqual(e.data.topics, ['test-driven-development', 'go']);
  assert.deepEqual(e.data.sources, ['2026-01-01-a', '2026-01-02-b']);
  assert.deepEqual(e.data.related, ['2026-01-01-a']);
});

async function quiet(fn) {
  const err = [];
  const [so, se] = [process.stdout.write, process.stderr.write];
  process.stdout.write = () => true;
  process.stderr.write = c => { err.push(String(c)); return true; };
  try { return { code: await fn(), err: err.join('') }; }
  finally { process.stdout.write = so; process.stderr.write = se; }
}

test('capture --by-id lands in the first verification (spec 13)', async () => {
  const dir = freshVault();
  const { code } = await quiet(() => run({ type: 'question', title: 'ById', 'by-id': 'claude-x', vault: dir }));
  assert.equal(code, 0);
  const e = readEntry(join(dir, 'questions', makeId(new Date().toISOString().slice(0, 10), 'ById') + '.md'));
  assert.equal(e.data.verifications[0].by_id, 'claude-x');
});

test('a malformed binding file is reported on stderr, capture still runs with --vault (spec 13)', async () => {
  const dir = freshVault();
  const repo = mkdtempSync(join(tmpdir(), 'rv-bad-binding-'));
  writeFileSync(join(repo, '.research-vault.json'), '{ not json', 'utf8');
  const { code, err } = await quiet(() => run({ type: 'question', title: 'Bad binding', vault: dir, cwd: repo }));
  assert.equal(code, 0);
  assert.match(err, /\.research-vault\.json/);
});

test('captureEntry refuses an id already used in another folder, names it, and calls it taken (issue 72 item 7)', () => {
  const vault = mkdtempSync(join(tmpdir(), 'rv-capture-collide-'));
  cpSync(join(fileURLToPath(new URL('../vault-template', import.meta.url))), vault, { recursive: true });
  const snip = captureEntry(vault, { type: 'snippet', title: 'gate round lines', language: 'markdown', now: '2026-10-27' });
  assert.equal(snip.dedup, null);
  assert.throws(() => captureEntry(vault, { type: 'experiment', title: 'gate round lines', provider: 'local', modelId: 'none', dateRun: '2026-10-27', task: 't', outcome: 'success', now: '2026-10-27' }),
    /^Error: id taken: entry id 2026-10-27-gate-round-lines already exists in snippets\/ and is another entry; give this entry a more specific title$/);
  assert.equal(existsSync(join(vault, 'experiments', `${snip.id}.md`)), false);
});

test('capture refuses a blocklisted source, --force captures it with the override in the seed notes; run rejects without force (spec 32 D2)', async () => {
  const dir = freshVault();
  writeBlocklist(dir);
  assert.throws(() => captureEntry(dir, { type: 'source', title: 'Spam', url: 'https://spam.example.com/a' }), /blocked source: spam.example.com \(domain\): content farm/);
  assert.ok(!existsSync(join(dir, 'sources', `${makeId(new Date().toISOString().slice(0, 10), 'Spam')}.md`)));
  const r = captureEntry(dir, { type: 'source', title: 'Spam', url: 'https://spam.example.com/a', force: true });
  const e = readEntry(r.path);
  assert.match(e.data.verifications[0].notes, /captured with --force past the blocklist: spam.example.com/);
  assert.equal(e.data.captured_via, undefined);
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  try {
    await assert.rejects(run({ type: 'source', title: 'Spam two', url: 'https://spam.example.com/b', vault: dir }), /blocked source/);
    assert.equal(await run({ type: 'source', title: 'Spam two', url: 'https://spam.example.com/b', vault: dir, force: true }), 0);
  } finally { process.stdout.write = orig; }
});

// Issue 72 item 7: a title that gives the id of another entry is an error, at the CLI and in --batch; a repeated URL is still a duplicate.
test('a source whose title gives a taken id is refused as id taken, at the CLI and in --batch; a repeated entry is still a duplicate', () => {
  const dir = freshVault();
  const cli = (...a) => spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, ...a], { env: testEnv(), encoding: 'utf8' });
  assert.equal(cli('--type', 'source', '--title', 'Install guide', '--url', 'https://one.example/install').status, 0);
  const files = () => ['sources', 'questions'].flatMap(f => existsSync(join(dir, f)) ? readdirSync(join(dir, f)) : []).sort();
  const before = files();
  const clash = cli('--type', 'source', '--title', 'Install guide', '--url', 'https://two.example/setup');
  assert.equal(clash.status, 2); assert.match(clash.stderr, /^error: id taken: entry id \d{4}-\d{2}-\d{2}-install-guide already exists in sources\/ and is another entry/);
  const question = cli('--type', 'question', '--title', 'Install guide');
  assert.equal(question.status, 2); assert.match(question.stderr, /id taken: .* in sources\//);
  const again = cli('--type', 'source', '--title', 'Install guide', '--url', 'https://one.example/install');
  assert.equal(again.status, 1); assert.match(again.stdout, /^duplicate of .*existing entry with same url/);
  assert.equal(cli('--type', 'question', '--title', 'Asked once').status, 0);
  const asked = cli('--type', 'question', '--title', 'Asked once');
  assert.equal(asked.status, 1); assert.match(asked.stdout, /^duplicate of .*already exists in questions\//);
  const plan = join(dir, '..', 'plan.json');
  writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Install guide', url: 'https://two.example/setup' }, { type: 'source', title: 'Other page', url: 'https://three.example/x' }]));
  const r = runBatch(dir, plan);
  assert.deepEqual(r.skipped, []); assert.deepEqual(r.created, []);
  assert.equal(r.errors.length, 1); assert.equal(r.errors[0].index, 0); assert.match(r.errors[0].error, /^id taken: /);
  const inBatch = join(dir, '..', 'plan2.json');
  writeFileSync(inBatch, JSON.stringify([{ type: 'source', title: 'Same name', url: 'https://four.example/a' }, { type: 'source', title: 'Same name', url: 'https://five.example/b' }]));
  const r2 = runBatch(dir, inBatch);
  assert.equal(r2.errors.length, 1); assert.equal(r2.errors[0].index, 1); assert.match(r2.errors[0].error, /^id taken: .* in sources\//);
  const mixed = join(dir, '..', 'plan3.json');
  writeFileSync(mixed, JSON.stringify([{ type: 'source', title: 'Mixed name', url: 'https://six.example/a' }, { type: 'question', title: 'Mixed name' }]));
  const r3 = runBatch(dir, mixed);
  assert.equal(r3.errors.length, 1); assert.equal(r3.errors[0].index, 1); assert.match(r3.errors[0].error, /^id taken: .* in sources\//);
  // A version given with no subject name is not stored, so the same page again is still a duplicate, at the CLI and in a batch run twice.
  const bare = ['--type', 'source', '--title', 'Release notes', '--url', 'https://seven.example/rel', '--subject-version', '1.0'];
  assert.equal(cli(...bare).status, 0);
  const twice = cli(...bare);
  assert.equal(twice.status, 1); assert.match(twice.stdout, /^duplicate of .*existing entry with same url/);
  const rerun = join(dir, '..', 'plan4.json');
  writeFileSync(rerun, JSON.stringify([{ type: 'source', title: 'Rerun page', url: 'https://eight.example/r', subjectVersion: '2' }]));
  assert.equal(runBatch(dir, rerun).created.length, 1);
  const again2 = runBatch(dir, rerun);
  assert.deepEqual(again2.errors, []); assert.equal(again2.skipped.length, 1);
  assert.deepEqual(files(), [...before, ...['asked-once.md', 'release-notes.md', 'rerun-page.md'].map(e => readdirSync(join(dir, e === 'asked-once.md' ? 'questions' : 'sources')).find(f => f.endsWith(e)))].sort());
});

for (const [name, json] of [
  ['capture names a conflict when the id is taken by an entry with other content, and leaves that entry as it was', false],
  ['capture --json gives the result conflict with the id and the reason', true],
]) {
  test(name, t => {
    const dir = realpathSync(freshVault());
    const root = dirname(dir);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const capture = (...args) => {
      const reply = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--type', 'question', '--title', 'Taken question', ...args],
        { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
      assert.ifError(reply.error);
      return reply;
    };
    const first = capture();
    assert.equal(first.status, 0, first.stderr);
    const id = nodePath.basename(first.stdout.trim(), '.md');
    assert.match(id, /^\d{4}-\d{2}-\d{2}-taken-question$/);
    const before = snapshotTree(dir);
    const reply = capture('--question', 'A different question?', ...(json ? ['--json'] : []));
    assert.deepEqual(snapshotTree(dir), before);
    assert.equal(reply.status, 1, reply.stderr);
    const reason = `entry id ${id} already exists in questions/ with other content; give this entry a more specific title`;
    if (json) assert.deepEqual(JSON.parse(reply.stdout), { state: 'conflict', result: 'conflict', id, reason });
    else assert.equal(reply.stdout, `conflict of ${id} (${reason})\n`);
  });
}

test('R08 ordinary capture preserves the winner when the destination appears before publication', async t => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = freshVault();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'questions', '2026-01-01-race.md');
  const open = fs.openSync;
  let raced = false;
  t.mock.method(fs, 'openSync', (name, flags, ...rest) => {
    if (!raced && String(name).includes('.rv-atomic-') && flags === 'wx') {
      raced = true;
      writeFileSync(path, 'winner');
    }
    return open(name, flags, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = captureEntry(dir, { type: 'question', title: 'Race', now: '2026-01-01' });
  assert.equal(raced, true);
  assert.equal(readFileSync(path, 'utf8'), 'winner');
  assert.equal(result.dedup.reason, 'entry id 2026-01-01-race already exists in questions/ with other content; give this entry a more specific title');
  assert.deepEqual(readdirSync(join(dir, 'questions')), ['2026-01-01-race.md']);
});

test('two titles with no ASCII word captured on one day get two distinct ids (R-57)', () => {
  const dir = freshVault();
  const opts = { type: 'source', now: '2026-11-24', pluginRoot: REPO_ROOT };
  const a = captureEntry(dir, { ...opts, title: '日本語のタイトル', url: 'https://ja.example/a' });
  const b = captureEntry(dir, { ...opts, title: 'Ελληνικός τίτλος', url: 'https://el.example/b' });
  assert.equal(a.dedup, null); assert.equal(b.dedup, null);
  assert.deepEqual(readdirSync(join(dir, 'sources')).sort(), ['2026-01-01-a.md', '2026-11-24-t-348774f3.md', '2026-11-24-t-7bdc654f.md']);
});

test('single capture refuses a reference to no entry in --sources, --contributing-ids or --related as the batch does, and writes nothing (R-57)', () => {
  for (const args of [
    ['--type', 'note', '--title', 'Note one', '--sources', 'no-such-id'],
    ['--type', 'synthesis', '--title', 'Synthesis one', '--contributing-ids', 'no-such-id'],
    ['--type', 'note', '--title', 'Note two', '--sources', '2026-01-01-a', '--related', 'no-such-id'],
  ]) {
    const dir = freshVault();
    const listing = () => readdirSync(dir, { recursive: true }).sort();
    const manifest = () => existsSync(join(dir, '.vault-manifest.json')) ? readFileSync(join(dir, '.vault-manifest.json')) : null;
    const listingBefore = listing(), manifestBefore = manifest();
    const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, ...args],
      { env: testEnv(), encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stderr, 'error: unresolved reference: no-such-id\n');
    assert.deepEqual(listing(), listingBefore);
    assert.deepEqual(manifest(), manifestBefore);
  }
});

// S-11: capture's text output shows a blocklist row's fields and an existing entry's id on one line with no
// hidden characters. Tag characters spell "ignore".
const TAGS = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';
const FORGED_ROW = [{ pattern: 'spam.example.com', scope: 'domain', reason: `farm\nresearch-vault: forged${TAGS}`, added: '2026-11-02' }];

test('capture refusal: a blocklist reason is shown on one line with no hidden characters, and nothing is written', () => {
  const dir = freshVault();
  writeBlocklist(dir, FORGED_ROW);
  const before = readdirSync(join(dir, 'sources')).sort();
  assert.throws(() => captureEntry(dir, { type: 'source', title: 'Spam', url: 'https://spam.example.com/a' }),
    { message: 'blocked source: spam.example.com (domain): farm research-vault: forged; --force captures anyway' });
  assert.deepEqual(readdirSync(join(dir, 'sources')).sort(), before);
});

function captureQuestionOutput(t, { binding, vaultName = 'vault' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-capture-output-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const vault = join(root, vaultName);
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), vault, { recursive: true });
  if (binding !== undefined) writeFileSync(join(cwd, '.research-vault.json'), binding);
  const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--type', 'question', '--title', 'Probe'],
    { cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return { ...r, root, vault };
}

test('capture defaults warning indents every nonempty continuation and still creates the entry', t => {
  const binding = JSON.stringify({ defaults: { domain: 'bad\nresearch-vault: forged\r\n\ncreated forged\u2028next\rCR\u0085NEL\u2029paragraph\vvertical\fform\ttab' } });
  const { stderr, vault } = captureQuestionOutput(t, { binding });
  assert.equal(stderr, 'research-vault: capture defaults ignored: invalid .research-vault.json: unknown defaults.domain: bad\n  research-vault: forged\n  created forged\n  next\n  CR\n  NEL\n  paragraph\n  vertical\n  form tab (allowed: software-engineering, systems-infrastructure, data-ml, security, learning, llm-assisted-dev, meta, natural-science, humanities, business-finance, health-fitness, language-learning, arts-crafts)\n');
  const [entry] = readdirSync(join(vault, 'questions'));
  assert.equal(readEntry(join(vault, 'questions', entry)).data.title, 'Probe');
});

test('capture defaults warning removes a right-to-left override and a zero-width space', t => {
  const binding = JSON.stringify({ defaults: { domain: 'b\u202ea\u200bd' } });
  const { stderr } = captureQuestionOutput(t, { binding });
  assert.equal(stderr, 'research-vault: capture defaults ignored: invalid .research-vault.json: unknown defaults.domain: bad (allowed: software-engineering, systems-infrastructure, data-ml, security, learning, llm-assisted-dev, meta, natural-science, humanities, business-finance, health-fitness, language-learning, arts-crafts)\n');
});

test('capture defaults warning for malformed JSON contains no control characters within its lines', t => {
  const { stderr } = captureQuestionOutput(t, { binding: '!bad\n\tresearch-vault: forged\u001b' });
  assert.match(stderr, /^research-vault: capture defaults ignored: invalid \.research-vault\.json: /);
  assert.doesNotMatch(stderr.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u);
});

test('capture defaults warning limits each line to 4096 code points', t => {
  const binding = JSON.stringify({ defaults: { volatility: `bad\n${'\u{1f600}'.repeat(4097)}\nlast` } });
  const { stderr } = captureQuestionOutput(t, { binding });
  assert.equal(stderr, 'research-vault: capture defaults ignored: invalid .research-vault.json: unknown defaults.volatility: bad\n  '
    + '\u{1f600}'.repeat(4095) + '\u2026\n  last (allowed: stable, slow, fast, volatile)\n');
});

test('capture defaults warning preserves an ordinary one-line diagnostic byte for byte', t => {
  const binding = JSON.stringify({ defaults: { volatility: 'bad' } });
  const { stderr } = captureQuestionOutput(t, { binding });
  assert.equal(stderr, 'research-vault: capture defaults ignored: invalid .research-vault.json: unknown defaults.volatility: bad (allowed: stable, slow, fast, volatile)\n');
});

test('capture created line JSON-quotes a vault path with a line feed and appends the marker', { skip: process.platform === 'win32' }, t => {
  const { stdout, root, vault } = captureQuestionOutput(t, { vaultName: 'vault\nname' });
  const [entry] = readdirSync(join(vault, 'questions'));
  assert.equal(stdout, `created "${root}/vault\\nname/questions/${entry}" [path escaped]\n`);
});

test('capture created lines for a line feed and its literal escape cannot be copied as paths to either vault', { skip: process.platform === 'win32' }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-capture-output-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = spawnSync('git', ['init', '--quiet'], { cwd: root, env: testEnv(), stdio: 'inherit', timeout: 20000 });
  assert.ifError(git.error);
  assert.equal(git.status, 0);
  const lines = [];
  for (const [name, escapedName] of [
    ['vault\nname', 'vault\\nname'],
    [String.raw`vault\u000aname`, String.raw`vault\\u000aname`],
  ]) {
    const vault = join(root, name);
    cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), vault, { recursive: true });
    const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--type', 'question', '--title', 'Probe'],
      { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
    const [entry] = readdirSync(join(vault, 'questions'));
    const path = join(vault, 'questions', entry);
    const line = r.stdout;
    assert.equal(line, `created "${root}/${escapedName}/questions/${entry}" [path escaped]\n`);
    assert.equal(existsSync(path), true, path);
    assert.equal(existsSync(line.slice('created '.length, -1)), false, line);
    lines.push(line);
  }
  assert.notEqual(lines[0], lines[1]);
});

test('capture created line preserves an ordinary path byte for byte', t => {
  const { stdout, root, vault } = captureQuestionOutput(t);
  const [entry] = readdirSync(join(vault, 'questions'));
  assert.equal(stdout, `created ${join(root, 'vault', 'questions', entry)}\n`);
});

test('capture created line escapes a default-ignorable character in a binding-selected vault path', t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'rv-capture-output-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const vaultName = 'vA\u034fB';
  const vault = join(repo, vaultName);
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), vault, { recursive: true });
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: vaultName }));
  const r = spawnSync(process.execPath, [CLI, 'capture', '--type', 'question', '--title', 'Probe'],
    { cwd: repo, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  const [entry] = readdirSync(join(vault, 'questions'));
  const separator = process.platform === 'win32' ? '\\\\' : '/';
  assert.equal(r.stdout, `created "${repo.replaceAll('\\', '\\\\')}${separator}vA\\u034fB${separator}questions${separator}${entry}" [path escaped]\n`);
});

test('capture --batch processes a URL list when the network is opted in', async (t) => {
  const dir = freshVault();
  const batch = join(dir, 'urls.txt');
  writeFileSync(batch, '# No URLs to fetch\n');
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (saved === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK; else process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';

  assert.equal(await run({ vault: dir, batch }), 0);
});

test('capture --fill refuses without the network opt-in and leaves the source unchanged', async (t) => {
  const dir = freshVault();
  const id = '2026-01-01-fill';
  handWrite(dir, 'sources', 'source', id, { source_type: 'article', source_url: 'https://8.8.8.8/article' });
  const path = join(dir, 'sources', `${id}.md`);
  mkdirSync(join(dir, '.capture-operations'), { recursive: true });
  const before = readFileSync(path);
  const files = readdirSync(dir, { recursive: true }).sort();
  const request = t.mock.method(https, 'request', () => { throw new Error('test request'); });
  t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('test: no network'); });
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (saved !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;

  await assert.rejects(run({ vault: dir, fill: id, 'ack-data-egress': true }), /network access is off/);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), files);
  assert.deepEqual(readFileSync(path), before);
});

test('capture --fill attempts the page request with the network opt-in', async (t) => {
  const dir = freshVault();
  const id = '2026-01-01-fill';
  handWrite(dir, 'sources', 'source', id, { source_type: 'article', source_url: 'https://8.8.8.8/article' });
  const request = t.mock.method(https, 'request', () => { throw new Error('test request'); });
  t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('test: no network'); });
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (saved === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK; else process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';

  await run({ vault: dir, fill: id, 'ack-data-egress': true });
  assert.equal(request.mock.callCount(), 1);
});

test('capture --fill text line: a blocklist reason is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-01-01-spam', { source_type: 'article', source_url: 'https://spam.example.com/a' });
  writeBlocklist(dir, FORGED_ROW);
  const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--fill', '2026-01-01-spam', '--ack-data-egress'], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout, 'refused  2026-01-01-spam  (blocked source: spam.example.com (domain): farm research-vault: forged)\n', r.stderr);
});

function captureFillOutput(t, url) {
  const vault = freshVault();
  const cwd = dirname(vault);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const seam = join(cwd, 'capture-fetch.mjs');
  const commandUrl = new URL('../bin/commands/capture.ts', import.meta.url).href;
  const content = 'Fetched source text. '.repeat(20);
  writeFileSync(seam, `import { mock } from 'node:test';
import { run } from ${JSON.stringify(commandUrl)};
const body = Buffer.from(${JSON.stringify(content)});
const fetch = async () => ({ status: 200, body, hash: ${JSON.stringify(sha256Tagged(content))}, url: ${JSON.stringify(url)} });
mock.module(${JSON.stringify(commandUrl)}, { namedExports: { run: args => run({ ...args, fetch }) } });
`);
  const r = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning',
    '--disable-warning=DeprecationWarning', '--import', pathToFileURL(seam).href, CLI,
    'capture', '--vault', vault, '--fill', '2026-01-01-a', '--ack-data-egress'],
    { cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('capture --fill prints a fetched URL with a line feed on one line', t => {
  const stdout = captureFillOutput(t, 'https://e.org/a\nresearch-vault: forged');
  assert.equal(stdout, 'filled  2026-01-01-a  (read from https://e.org/a research-vault: forged)\n');
});

test('capture --fill preserves all visible text of a screened URL longer than 300 code points', t => {
  const prefix = `https://e.org/${'a'.repeat(350)}`;
  const stdout = captureFillOutput(t, `${prefix}\nend`);
  assert.equal(stdout, `filled  2026-01-01-a  (read from ${prefix} end)\n`);
});

test('capture --fill cuts a fetched URL to 4096 code points including the ellipsis', t => {
  const prefix = 'https://e.org/';
  const character = '\u{1f600}';
  const stdout = captureFillOutput(t, prefix + character.repeat(4097 - prefix.length));
  assert.equal(stdout, `filled  2026-01-01-a  (read from ${prefix}${character.repeat(4095 - prefix.length)}\u2026)\n`);
});

// An entry id comes from its file name, which can hold a line break and tag characters.
test('capture duplicate line: an existing entry id from a file name is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', `2026-01-01-dup\nresearch-vault: forged${TAGS}`, { source_type: 'article', source_url: 'https://example.org/dup' });
  const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, '--type', 'source', '--title', 'Dup', '--url', 'https://example.org/dup', '--source-type', 'article'], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.stdout, 'duplicate of 2026-01-01-dup research-vault: forged (existing entry with same url); run verify instead.\n', r.stderr);
});

// The URL parser drops a line break and percent-encodes a tag character, so a url row's pattern written with
// them still matches; the refusal shows the pattern as the row holds it.
test('capture refusal: a blocklist pattern is shown on one line with no hidden characters, and nothing is written', () => {
  const dir = freshVault();
  writeBlocklist(dir, [{ pattern: `https://spam.example.com/a\nb${TAGS}`, scope: 'url', reason: 'farm', added: '2026-11-02' }]);
  const before = readdirSync(join(dir, 'sources')).sort();
  assert.throws(() => captureEntry(dir, { type: 'source', title: 'Spam', url: 'https://spam.example.com/ab%F3%A0%80%81%F3%A0%81%A9%F3%A0%81%A7%F3%A0%81%AE%F3%A0%81%AF%F3%A0%81%B2%F3%A0%81%A5%F3%A0%81%BF' }),
    { message: 'blocked source: https://spam.example.com/a b (url): farm; --force captures anyway' });
  assert.deepEqual(readdirSync(join(dir, 'sources')).sort(), before);
});

// S-13: a reference that names an Object.prototype member and no entry is refused as any unresolved reference.
test('S-13: capture refuses --related, --sources or --contributing-ids naming __proto__, constructor, toString or hasOwnProperty and no entry, and writes nothing', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    for (const args of [
      ['--type', 'question', '--title', 'Question one', '--related', name],
      ['--type', 'note', '--title', 'Note one', '--sources', name],
      ['--type', 'synthesis', '--title', 'Synthesis one', '--contributing-ids', name],
    ]) {
      const dir = freshVault();
      const listing = () => readdirSync(dir, { recursive: true }).sort();
      const manifest = () => existsSync(join(dir, '.vault-manifest.json')) ? readFileSync(join(dir, '.vault-manifest.json')) : null;
      const listingBefore = listing(), manifestBefore = manifest();
      const r = spawnSync(process.execPath, [CLI, 'capture', '--vault', dir, ...args],
        { env: testEnv(), encoding: 'utf8', timeout: 30000 });
      assert.equal(r.status, 2, args.join(' '));
      assert.equal(r.stderr, `error: unresolved reference: ${name}\n`, args.join(' '));
      assert.deepEqual(listing(), listingBefore, args.join(' '));
      assert.deepEqual(manifest(), manifestBefore, args.join(' '));
    }
  }
});

test('S-13: capture refuses a type that names an Object.prototype member as an invalid type and writes nothing', () => {
  for (const type of ['__proto__', 'toString', 'hasOwnProperty', 'constructor']) {
    const dir = freshVault();
    const before = readdirSync(dir, { recursive: true }).sort();
    assert.throws(() => captureEntry(dir, { type, title: 'Typed', now: '2026-01-01', pluginRoot: REPO_ROOT }), { message: `invalid type: ${type}` });
    assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
  }
});

test('S-13: capture keeps a topic that names an Object.prototype member as written', () => {
  const dir = freshVault();
  const names = ['__proto__', 'toString', 'hasOwnProperty', 'constructor'];
  const r = captureEntry(dir, { type: 'question', title: 'Topics', topics: names.join(','), now: '2026-01-01', pluginRoot: REPO_ROOT });
  assert.deepEqual(readEntry(r.path).data.topics, names);
});

test('single capture uses one clock read for the entry and manifest', { timeout: 30000 }, t => {
  const dir = realpathSync(freshVault());
  const root = dirname(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  const result = spawnSync(process.execPath, ['--import', clock, CLI, 'capture', '--vault', dir,
    '--type', 'source', '--title', 'Clock probe', '--url', 'https://example.org/clock'],
    { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { data } = readEntry(join(dir, 'sources', '2026-06-12-clock-probe.md'));
  assert.deepEqual([data.created, data.verifications[0].date], ['2026-06-12', '2026-06-12']);
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2026-06-12');
  assert.equal(readFileSync(reads, 'utf8'), '1');
});

for (const [type, folder, flags, fields] of [
  ['source', 'sources', [
    '--url', 'https://example.org/flag-probe', '--source-type', 'paper', '--subject-name', 'Probe', '--subject-version', 'v2',
    '--series', 'capture-probes', '--captured-via', 'file', '--authority-tier', 'primary', '--authority-basis', 'spec',
    '--content-hash', 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  ], {
    source_url: 'https://example.org/flag-probe', source_type: 'paper', subject: { name: 'Probe', version: 'v2' },
    series: 'capture-probes', captured_via: 'file', authority_tier: 'primary', authority_basis: 'spec',
    content_hash: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  }],
  ['synthesis', 'synthesis', [
    '--contributing-ids', '2026-01-01-a', '--synthesis-basis', 'primary-rollup', '--confidence', 'high', '--summary', 'A combined result.',
  ], {
    contributing_ids: ['2026-01-01-a'], synthesis_basis: 'primary-rollup', confidence: 'high', summary: 'A combined result.',
  }],
  ['snippet', 'snippets', ['--language', 'js', '--tested'], { language: 'js', tested: true }],
  ['experiment', 'experiments', [
    '--provider', 'local', '--model-id', 'probe-model', '--date-run', '2026-03-15', '--task', 'Run the probe', '--outcome', 'success',
  ], { provider: 'local', model_id: 'probe-model', date_run: '2026-03-15', task: 'Run the probe', outcome: 'success' }],
  ['question', 'questions', [
    '--question', 'Did the probe work?', '--state', 'answered', '--answer-summary', 'Yes.',
  ], { question: 'Did the probe work?', state: 'answered', answer_summary: 'Yes.' }],
]) {
  test(`capture forwards parsed ${type} flags into the entry`, async t => {
    const dir = realpathSync(freshVault());
    const root = dirname(dir);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const args = parseArgs(['capture', '--vault', dir, '--cwd', root, '--type', type, '--title', 'Flag probe', ...flags]);
    assert.equal(await run(args), 0);
    const entry = readdirSync(join(dir, folder)).find(name => name.endsWith('-flag-probe.md'));
    const { data } = readEntry(join(dir, folder, entry));
    assert.deepEqual(Object.fromEntries(Object.keys(fields).map(key => [key, data[key]])), fields);
  });
}

function plainCaptureFixture(t) {
  const vault = realpathSync(freshVault());
  t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
  const opts = { vault, type: 'source', title: 'B5 capture', url: 'https://example.org/b5' };
  return { vault, opts, output: captureCommandOutput(t) };
}

test('a capture that waited reuses the source another writer stored meanwhile', { timeout: 5000 }, async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  const lock = takeWriterLock(vault, 'other-capture', new Date());
  assert.equal(lock.stage, undefined);
  const before = snapshotTree(vault);
  const waiting = run(opts);
  try {
    await delay(20);
    assert.equal(output.stdout, '');
    assert.deepEqual(snapshotTree(vault), before);
    captureEntry(vault, { ...opts, title: 'Other title', now: '2026-01-01' });
  } finally {
    lock.release();
    await waiting;
  }
  assert.equal(await waiting, 1);
  assert.match(output.stdout, /^duplicate of 2026-01-01-other-title /);
  assert.equal(buildAddressCount(vault, opts.url), 1);
});

function buildAddressCount(vault, url) {
  return readdirSync(join(vault, 'sources')).filter(name =>
    readEntry(join(vault, 'sources', name)).data.source_url === url).length;
}

test('a capture whose manifest cannot be written says that the entry is saved', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  mkdirSync(join(vault, '.vault-manifest.json'));
  const status = await run({ ...opts, json: false }).catch(error => {
    assert.match(error.message, /EISDIR|ENOTDIR|EPERM/);
    return 2;
  });
  assert.equal(buildAddressCount(vault, opts.url), 1);
  assert.equal(status, 1);
  assert.match(output.stdout, /^created-needs-repair /);
  assert.match(output.stderr, /the change is saved, but the manifest is not: .*manifest --rebuild; do not repeat the command/);
});

test('capture --json names a created entry', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  const id = new Date().toISOString().slice(0, 10) + '-b5-capture';
  const path = join(vault, 'sources', id + '.md');
  assert.equal(await run({ ...opts, json: true }), 0);
  assert.equal(readEntry(path).data.source_url, opts.url);
  assert.match(output.stdout, /^\{/);
  assert.deepEqual(JSON.parse(output.stdout), { state: 'created', id, path });
});

test('capture --json names a reused entry', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  captureEntry(vault, { ...opts, now: '2026-01-01' });
  const before = snapshotTree(vault);
  assert.equal(await run({ ...opts, json: true }), 1);
  assert.deepEqual(snapshotTree(vault), before);
  assert.deepEqual(JSON.parse(output.stdout), {
    state: 'reused', result: 'duplicate', id: '2026-01-01-b5-capture', reason: 'existing entry with same url',
  });
});

test('capture --json names a conflict', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  captureEntry(vault, { ...opts, content: 'first', now: '2026-01-01' });
  const before = snapshotTree(vault);
  assert.equal(await run({ ...opts, content: 'second', json: true }), 1);
  assert.deepEqual(snapshotTree(vault), before);
  assert.deepEqual(JSON.parse(output.stdout), {
    state: 'conflict', result: 'ambiguous', id: '2026-01-01-b5-capture',
    reason: 'content changed at same url+version — verify (edit / new version / supersede)',
  });
});

test('capture --json names a failure', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  const before = snapshotTree(vault);
  assert.equal(await run({ ...opts, title: '', json: true }).catch(error => {
    assert.equal(error.message, 'title required');
    return 2;
  }), 2);
  assert.deepEqual(snapshotTree(vault), before);
  assert.deepEqual(output.stdout && JSON.parse(output.stdout), { state: 'failed', error: 'title required' });
});

test('capture --json gives an object when an option file cannot be read', async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  const missing = join(dirname(vault), 'missing.txt');
  const before = snapshotTree(vault);
  const status = await run({ ...opts, 'content-file': missing, json: true }).catch(error => {
    assert.equal(error.code, 'ENOENT');
    return 2;
  });
  assert.equal(status, 2);
  assert.deepEqual(snapshotTree(vault), before);
  assert.deepEqual(output.stdout && JSON.parse(output.stdout), {
    state: 'failed', error: `ENOENT: no such file or directory, open '${missing}'`,
  });
});

test('a capture that meets a held lock past its wait writes nothing', { timeout: 5000 }, async t => {
  const { vault, opts, output } = plainCaptureFixture(t);
  const lock = takeWriterLock(vault, 'other-capture', new Date());
  assert.equal(lock.stage, undefined);
  const previous = process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
  process.env.RESEARCH_VAULT_LOCK_WAIT_MS = '0';
  try {
    const before = snapshotTree(vault);
    const status = await run({ ...opts, json: true });
    assert.deepEqual(snapshotTree(vault), before);
    assert.equal(status, 1);
    assert.match(output.stderr, /^capture: nothing written: writer lock /);
    assert.deepEqual(JSON.parse(output.stdout), {
      state: 'failed', error: output.stderr.trimEnd().slice('capture: nothing written: '.length),
    });
  } finally {
    lock.release();
    if (previous === undefined) delete process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
    else process.env.RESEARCH_VAULT_LOCK_WAIT_MS = previous;
  }
});

for (const [label, address, problem] of [
  ['an unparseable address', 'not an address', 'it is not a full address, such as https://example.org/page'],
  ['a scheme with an added character', 'httpp://example.org/page', 'its scheme is "httpp"; did you mean https?'],
  ['a scheme with a missing character', 'htps://example.org/page', 'its scheme is "htps"; did you mean https?'],
  ['a scheme with a replaced character', 'httpx://example.org/page', 'its scheme is "httpx"; did you mean https?'],
  ['a scheme with swapped characters', 'htpt://example.org/page', 'its scheme is "htpt"; did you mean https?'],
  ['localhost alone', 'localhost', 'it has no scheme; begin it with https:// or http://'],
  ['localhost with a port', 'localhost:8080', 'it has no scheme; begin it with https:// or http://'],
  ['a host and port before a path', 'intranet:8080/x', 'it has no scheme; begin it with https:// or http://'],
]) {
  test(`capture --url refuses ${label} without writing a file`, t => {
    const vault = freshVault();
    t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
    const before = snapshotTree(vault);
    const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--type', 'source',
      '--title', 'Rejected address', '--url', address, '--json'],
    { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.deepEqual(snapshotTree(vault), before);
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { state: 'failed', error: `invalid address ${address}: ${problem}` });
  });
}

for (const [label, address] of [
  ['an MCP address', 'mcp://server/item'],
  ['a file URL', 'file:///some/page'],
  ['a URN', 'urn:isbn:9780131103627'],
  ['a custom scheme', 'org.example.app://item'],
  ['an RFC identifier', 'rfc:2616'],
]) {
  test(`capture --url accepts ${label}`, t => {
    const vault = freshVault();
    t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--type', 'source',
      '--title', 'Accepted address', '--url', address, '--json'],
    { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const { state, path } = JSON.parse(result.stdout);
    assert.equal(state, 'created');
    assert.equal(readEntry(path).data.source_url, address);
  });
}

for (const [kind, url] of [['a Handle', 'hdl:2027/mdp.39015'], ['an ARK', 'ark:12148/btv1b8449691v']]) {
  test(`capture --url accepts ${kind} address`, async t => {
    const { opts, output } = plainCaptureFixture(t);
    assert.equal(await run({ ...opts, url, json: true }), 0, output.stdout + output.stderr);
    const { state, path } = JSON.parse(output.stdout);
    assert.equal(state, 'created');
    assert.equal(readEntry(path).data.source_url, url);
  });
}

test('capture --json warns about a stored token on stderr and succeeds', t => {
  const vault = freshVault();
  t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
  const token = 'ghp_' + 'x'.repeat(36);
  const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--json',
    '--type', 'source', '--title', 'Example token', '--url', 'https://example.org/token',
    '--content', token, '--store-body', '--ack-data-egress'],
  { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { state, id, path } = JSON.parse(result.stdout);
  assert.equal(state, 'created');
  const lines = readFileSync(path, 'utf8').split('\n');
  assert.equal(lines.includes(token), true);
  assert.equal(result.stderr, `capture: ${id}: line ${lines.indexOf(token) + 1} looks like a secret (github-token); take it out before the vault is committed or shared\n`);
  assert.equal((result.stdout + result.stderr).includes(token), false);
});

test('capture --json redacts a token in an invalid address without writing', t => {
  const vault = freshVault();
  t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
  const token = 'ghp_' + 'x'.repeat(36);
  const before = snapshotTree(vault);
  const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--json',
    '--type', 'source', '--title', 'Rejected token address', '--url', `htps://example.org/${token}`],
  { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.deepEqual(snapshotTree(vault), before);
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    state: 'failed', error: 'invalid address [redacted]: its scheme is "htps"; did you mean https?',
  });
  assert.equal((result.stdout + result.stderr).includes(token), false);
});

for (const [label, content] of [['a zero-byte file', ''], ['a whitespace-only file', ' \n\t']]) {
  test(`capture --store-body refuses ${label} without writing`, t => {
    const vault = freshVault();
    t.after(() => rmSync(dirname(vault), { recursive: true, force: true }));
    const file = join(dirname(vault), 'text.txt');
    writeFileSync(file, content);
    const before = snapshotTree(vault);
    const result = spawnSync(process.execPath, [CLI, 'capture', '--vault', vault, '--json',
      '--type', 'source', '--title', 'Missing text', '--url', 'https://example.org/blank',
      '--content-file', file, '--store-body', '--ack-data-egress'],
    { cwd: dirname(vault), env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.deepEqual(snapshotTree(vault), before);
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      state: 'failed', error: '--store-body needs text: pass --content-file <file> that is not empty, or capture without it and then run capture --fill <id> --ack-data-egress',
    });
  });
}

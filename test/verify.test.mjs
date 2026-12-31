import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { realpathSync, statSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyVerification, answerQuestion, run as verifyRun } from '../bin/commands/verify.ts';
import { advise } from '../bin/lib/advise.ts';
import { REPO_ROOT, tmpVault, put, testEnv, captureCommandOutput, lintAndReport } from './helpers.mjs';
import { listStale, staleness } from '../bin/lib/stale.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { lintVault } from '../bin/lib/lintrules.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  return dir;
}

test('verify --quotes refuses a source without stored text when the network is off', async (t) => {
  const dir = tmpVault();
  const id = put(dir, 'source', '2026-01-01-page', { source_type: 'article', source_url: 'https://8.8.8.8/article' });
  const quotes = join(dir, 'quotes.json');
  writeFileSync(quotes, '["The page says this whole sentence."]');
  const entry = join(dir, 'sources', `${id}.md`);
  const before = readFileSync(entry);
  const files = readdirSync(dir, { recursive: true }).sort();
  const request = t.mock.method(https, 'request', () => { throw new Error('test request'); });
  t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('test: no network'); });
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (saved !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;

  await assert.rejects(verifyRun({ vault: dir, id, quotes }), /network access is off/);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), files);
  assert.deepEqual(readFileSync(entry), before);
});

test('verify --quotes attempts the page request with the network opt-in', async (t) => {
  const dir = tmpVault();
  const id = put(dir, 'source', '2026-01-01-page', { source_type: 'article', source_url: 'https://8.8.8.8/article' });
  const quotes = join(dir, 'quotes.json');
  writeFileSync(quotes, '["The page says this whole sentence."]');
  const request = t.mock.method(https, 'request', () => { throw new Error('test request'); });
  t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('test: no network'); });
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (saved === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK; else process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';

  await verifyRun({ vault: dir, id, quotes });
  assert.equal(request.mock.callCount(), 1);
});

// Hand-write a source with an arbitrary verification log (and volatility) so the freshness
// boundary cases can be pinned without going through capture/verify.
function writeSource(dir, id, { volatility = 'slow', verifications = [] } = {}) {
  const vlog = verifications.length
    ? 'verifications:\n' + verifications.map(v => `  - date: ${v.date}
    by_type: human
    by_id: ""
    method: ${v.method || 'human-spot-check'}
    result: ${v.result}
    notes: ""`).join('\n') + '\n'
    : 'verifications: []\n';
  writeFileSync(join(dir, 'sources', `${id}.md`), `---
title: "${id}"
type: source
created: 2026-01-01
domain: [software-engineering]
stage: raw
topics: [x]
status: active
related: []
volatility: ${volatility}
${vlog}source_type: article
source_url: https://example.com/${id}
---
# ${id}
`, 'utf8');
}

test('confirmed appends a verification and bumps updated', () => {
  const dir = freshVault();
  applyVerification(dir, { id: '2026-01-01-a', method: 'refetched-source', result: 'confirmed', now: '2026-05-27', byId: 'claude-opus-4-7', pluginRoot: REPO_ROOT });
  const e = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(e.data.verifications.length, 2);
  assert.equal(e.data.updated, '2026-05-27');
});

test('self-confirmation refused: inferred-stable on slow entry throws', () => {
  const dir = freshVault();
  assert.throws(() => applyVerification(dir, { id: '2026-01-01-a', method: 'inferred-stable', result: 'confirmed', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /inferred-stable/);
});

test('listStale flags entries past their volatility window', () => {
  const dir = freshVault();
  const stale = listStale(dir, { now: '2030-01-01', pluginRoot: REPO_ROOT });
  assert.ok(stale.some(s => s.id === '2026-01-01-a'));
});

const outdatedFlags = ['--id', '2026-01-01-a', '--method', 'cross-referenced', '--result', 'outdated'];

test('verify outdated without a replacement marks the entry superseded', t => {
  const dir = verifyCliFixture(t);
  const path = join(dir, 'sources', '2026-01-01-a.md');
  const before = readEntry(path);
  const result = runVerifyCli(dir, outdatedFlags);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'verify: superseded\n');
  const entry = readEntry(path);
  assert.equal(entry.data.status, 'superseded');
  assert.equal(Object.hasOwn(entry.data, 'superseded_by'), false);
  assert.equal(entry.data.verifications.length, before.data.verifications.length + 1);
  assert.equal(entry.data.verifications.at(-1).result, 'outdated');
  assert.equal(entry.body, before.body);
});

test('verify outdated can add a replacement later', t => {
  const dir = verifyCliFixture(t);
  const first = runVerifyCli(dir, outdatedFlags);
  assert.ifError(first.error);
  assert.equal(first.status, 0, first.stderr);
  const replacement = put(dir, 'source', '2026-02-01-replacement', { source_type: 'article', source_url: 'https://example.org/new' });
  const second = runVerifyCli(dir, [...outdatedFlags, '--superseded-by', replacement]);
  assert.ifError(second.error);
  assert.equal(second.status, 0, second.stderr);
  const { data } = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(data.superseded_by, replacement);
});

test('verify outdated without a replacement keeps the existing replacement', t => {
  const dir = verifyCliFixture(t);
  const replacement = put(dir, 'source', '2026-02-01-replacement', { source_type: 'article', source_url: 'https://example.org/new' });
  const first = runVerifyCli(dir, [...outdatedFlags, '--superseded-by', replacement]);
  assert.ifError(first.error);
  assert.equal(first.status, 0, first.stderr);
  const second = runVerifyCli(dir, outdatedFlags);
  assert.ifError(second.error);
  assert.equal(second.status, 0, second.stderr);
  const { data } = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(data.superseded_by, replacement);
});

for (const { name, flags, message } of [
  { name: 'an empty replacement', flags: ['--superseded-by='], message: '--superseded-by needs an entry id' },
  { name: 'a blank replacement', flags: ['--superseded-by', ' '], message: '--superseded-by needs an entry id' },
  { name: 'succession without a replacement', flags: ['--succession'], message: '--succession keeps an entry active and cannot go with outdated' },
]) {
  test(`verify outdated refuses ${name} without writing to the vault`, t => {
    const dir = verifyCliFixture(t);
    const before = vaultContents(dir);
    const result = runVerifyCli(dir, [...outdatedFlags, ...flags]);
    assert.deepEqual(vaultContents(dir), before);
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stderr, `error: ${message}\n`);
    assert.equal(result.stdout, '');
  });
}

test('verify with a bogus result throws', () => {
  const dir = freshVault();
  assert.throws(
    () => applyVerification(dir, { id: '2026-01-01-a', method: 'cross-referenced', result: 'bogus', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /invalid result: bogus/,
  );
});

test('a successful verify leaves the vault lint-clean under --check', () => {
  const dir = freshVault();
  applyVerification(dir, { id: '2026-01-01-a', method: 'refetched-source', result: 'confirmed', now: '2026-05-27', byId: 'claude-opus-4-7', pluginRoot: REPO_ROOT });
  const { violations } = lintAndReport(dir, { check: true });
  assert.equal(violations.length, 0, 'expected clean --check after verify: ' + JSON.stringify(violations));
});

test('version succession keeps the entry active and does NOT supersede', () => {
  const dir = freshVault();
  const r = applyVerification(dir, { id: '2026-01-01-a', method: 'cross-referenced', result: 'confirmed', succession: true, byId: 'claude-opus-4-7', now: '2026-05-27', pluginRoot: REPO_ROOT });
  const e = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(e.data.status, 'active');          // NOT superseded
  assert.equal(e.data.verifications.length, 2);   // verification recorded
  assert.equal(r.action, 'version-succeeded');
});

test('verify --succession prints the required sibling capture arguments', t => {
  const vault = verifyCliFixture(t);
  const result = runVerifyCli(vault, ['--id', '2026-01-01-a', '--succession', '--method', 'cross-referenced', '--result', 'confirmed']);
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.equal(result.stdout.split('\n').find(line => line.startsWith('Entry kept active.')),
    'Entry kept active. Capture the new version as a sibling: research-vault capture --type source --title "<a title giving an unused id>" --url <address> --subject-name <same-name> --subject-version <new> --series <same-series>');
});

test('verify refuses the capture-time `captured` method', () => {
  const dir = freshVault();
  assert.throws(
    () => applyVerification(dir, { id: '2026-01-01-a', method: 'captured', result: 'confirmed', now: '2026-05-27', pluginRoot: REPO_ROOT }),
    /captured is a capture-time seed/,
  );
});

test('unreachable does NOT clear staleness and does not bump last_verified', () => {
  const dir = freshVault();
  // 2026-01-01-a is slow (window 365), last confirming = 2026-01-01. At 2027-06-01 it is stale.
  assert.ok(listStale(dir, { now: '2027-06-01', pluginRoot: REPO_ROOT }).some(s => s.id === '2026-01-01-a'), 'stale before');
  const r = applyVerification(dir, { id: '2026-01-01-a', method: 'refetched-source', result: 'unreachable', now: '2027-06-01', pluginRoot: REPO_ROOT });
  assert.equal(r.action, 'recorded');
  const e = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(e.data.verifications.length, 2, 'unreachable is recorded for audit');
  assert.equal(e.data.updated, undefined, 'a failed check must not bump updated');
  const row = buildManifest(dir).entries.find(x => x.id === '2026-01-01-a');
  assert.equal(row.last_verified, '2026-01-01', 'last_verified unchanged by unreachable');
  assert.ok(listStale(dir, { now: '2027-06-01', pluginRoot: REPO_ROOT }).some(s => s.id === '2026-01-01-a'), 'still stale after unreachable');
});

test('inconclusive is recorded in the log but does not bump last_verified', () => {
  const dir = freshVault();
  const r = applyVerification(dir, { id: '2026-01-01-a', method: 'cross-referenced', result: 'inconclusive', now: '2026-05-27', pluginRoot: REPO_ROOT });
  assert.equal(r.action, 'recorded');
  const e = readEntry(join(dir, 'sources', '2026-01-01-a.md'));
  assert.equal(e.data.verifications.length, 2, 'inconclusive is no longer silently discarded');
  assert.equal(e.data.updated, undefined);
  const row = buildManifest(dir).entries.find(x => x.id === '2026-01-01-a');
  assert.equal(row.last_verified, '2026-01-01', 'last_verified unchanged by inconclusive');
});

test('confirmed does bump manifest last_verified', () => {
  const dir = freshVault();
  applyVerification(dir, { id: '2026-01-01-a', method: 'refetched-source', result: 'confirmed', now: '2026-05-27', byId: 'claude-opus-4-7', pluginRoot: REPO_ROOT });
  const row = buildManifest(dir).entries.find(x => x.id === '2026-01-01-a');
  assert.equal(row.last_verified, '2026-05-27');
});

test('a source whose only log entry is non-confirming has last_verified null and IS stale', () => {
  const dir = freshVault();
  writeSource(dir, '2026-01-01-nc', { verifications: [{ date: '2027-01-01', method: 'refetched-source', result: 'unreachable' }] });
  const row = buildManifest(dir).entries.find(x => x.id === '2026-01-01-nc');
  assert.equal(row.last_verified, null, 'no confirming verification → null');
  const hit = listStale(dir, { now: '2027-06-01', pluginRoot: REPO_ROOT }).find(s => s.id === '2026-01-01-nc');
  assert.equal(hit?.reason, 'never verified', 'null last_verified is stale with a reason, not an Infinity age');
});

test('freshness boundary: at exactly the window is NOT stale (strict >), one day past is', () => {
  const dir = freshVault();
  // 2026-01-01-a: slow window 365, last confirming 2026-01-01. 2027-01-01 is exactly 365 days.
  assert.ok(!listStale(dir, { now: '2027-01-01', pluginRoot: REPO_ROOT }).some(s => s.id === '2026-01-01-a'), 'ageDays === win is not stale');
  assert.ok(listStale(dir, { now: '2027-01-02', pluginRoot: REPO_ROOT }).some(s => s.id === '2026-01-01-a'), 'one day past window is stale');
});

test('a never-verified entry (empty log) is stale', () => {
  const dir = freshVault();
  writeSource(dir, '2026-01-01-never', { verifications: [] });
  const row = buildManifest(dir).entries.find(x => x.id === '2026-01-01-never');
  assert.equal(row.last_verified, null);
  assert.ok(listStale(dir, { now: '2026-01-02', pluginRoot: REPO_ROOT }).some(s => s.id === '2026-01-01-never'), 'never-verified is stale even one day after creation');
});

test('a volatile entry (window 0) is always flagged regardless of last_verified', () => {
  const dir = freshVault();
  writeSource(dir, '2026-01-01-vol', { volatility: 'volatile', verifications: [{ date: '2030-01-01', result: 'confirmed' }] });
  const hit = listStale(dir, { now: '2030-01-02', pluginRoot: REPO_ROOT }).find(s => s.id === '2026-01-01-vol');
  assert.ok(hit, 'volatile is always stale');
  assert.equal(hit.reason, 'always re-check');
});

test('verify --answered-by closes a question: state, the answering entry summary, contributing, updated, no verification row (spec 25 D2)', () => {
  const dir = tmpVault();
  put(dir, 'question', '2026-01-01-q', { question: 'Q?', state: 'open' });
  put(dir, 'synthesis', '2026-02-01-s', { summary: 'The answer.', contributing_ids: ['2026-01-01-q'] });
  assert.deepEqual(answerQuestion(dir, { id: '2026-01-01-q', answeredBy: '2026-02-01-s', now: '2026-03-01', pluginRoot: REPO_ROOT }), { action: 'answered' });
  const { data } = readEntry(join(dir, 'questions', '2026-01-01-q.md'));
  assert.equal(data.state, 'answered');
  assert.equal(data.answer_summary, 'The answer.');
  assert.deepEqual(data.contributing, ['2026-02-01-s']);
  assert.equal(data.updated, '2026-03-01');
  assert.equal(data.verifications.length, 1);
  const m = buildManifest(dir);
  assert.equal(m.entries.find(e => e.id === '2026-01-01-q').state, 'answered');
  assert.ok(m.edges.some(e => e.from === '2026-01-01-q' && e.rel === 'contributing' && e.to === '2026-02-01-s'));
  const r = lintVault(dir, REPO_ROOT);
  const codes = [...r.violations, ...r.warnings].map(v => v.code);
  assert.ok(!codes.includes('DANGLING_REF') && !codes.includes('WARN_ANSWERED_NO_SUMMARY'), codes.join(','));
  assert.deepEqual(advise(dir, REPO_ROOT, { now: '2026-06-01' }).openQuestions, []);
});

test('verify --answered-by: the flag summary wins, a non-question and a missing answering id are refused, run returns 0 (spec 25 D2, D4)', async () => {
  const dir = tmpVault();
  put(dir, 'question', '2026-01-01-q', { question: 'Q?', state: 'open' });
  put(dir, 'synthesis', '2026-02-01-s', { summary: 'The answer.', contributing_ids: ['2026-01-01-q'] });
  put(dir, 'source', '2026-01-01-src', { source_type: 'article', source_url: 'https://example.com/s' });
  assert.throws(() => answerQuestion(dir, { id: '2026-01-01-src', answeredBy: '2026-02-01-s' }), /not a question/);
  assert.throws(() => answerQuestion(dir, { id: '2026-01-01-q', answeredBy: '2026-02-01-missing' }), /entry not found/);
  assert.equal(readEntry(join(dir, 'questions', '2026-01-01-q.md')).data.state, 'open');
  answerQuestion(dir, { id: '2026-01-01-q', answeredBy: '2026-02-01-s', answerSummary: 'Given.', now: '2026-03-01' });
  assert.equal(readEntry(join(dir, 'questions', '2026-01-01-q.md')).data.answer_summary, 'Given.');
  const dir2 = tmpVault();
  put(dir2, 'question', '2026-01-01-q', { question: 'Q?', state: 'open' });
  put(dir2, 'synthesis', '2026-02-01-s', { summary: 'The answer.', contributing_ids: ['2026-01-01-q'] });
  assert.equal(await verifyRun({ vault: dir2, id: '2026-01-01-q', 'answered-by': '2026-02-01-s' }), 0);
  assert.equal(readEntry(join(dir2, 'questions', '2026-01-01-q.md')).data.state, 'answered');
});


test('verify CLI stores a two-line note without corrupting the entry', () => {
  const dir = freshVault();
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url)), 'verify', '--vault', dir, '--id', '2026-01-01-a', '--method', 'refetched-source', '--result', 'confirmed', '--notes', 'first\nsecond'], { env: testEnv(), timeout: 30000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readEntry(join(dir, 'sources', '2026-01-01-a.md')).data.verifications.at(-1).notes, 'first\nsecond');
});


test('verify CLI reports a refused serialization once and preserves the entry bytes', t => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'sources', '2026-01-01-a.md');
  const before = readFileSync(entry);
  const names = readdirSync(join(dir, 'sources'));
  const seam = join(mkdtempSync(join(tmpdir(), 'rv-write-refusal-')), 'serializer.mjs');
  t.after(() => rmSync(fileURLToPath(new URL('.', pathToFileURL(seam))), { recursive: true, force: true }));
  const moduleUrl = new URL('../bin/lib/frontmatter.ts', import.meta.url).href;
  // Inject a lossy writer through its module seam, without adding a production test flag.
  writeFileSync(seam, `import { mock } from 'node:test';
import * as original from ${JSON.stringify(moduleUrl)};
mock.module(${JSON.stringify(moduleUrl)}, { namedExports: {
  ...original,
  serializeFrontmatter: (data, ...args) => original.serializeFrontmatter({ ...data, title: 'lost title' }, ...args),
} });
`);
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--disable-warning=DeprecationWarning', '--import', pathToFileURL(seam).href, fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url)), 'verify', '--vault', dir, '--id', '2026-01-01-a', '--method', 'refetched-source', '--result', 'confirmed'], { env: testEnv(), timeout: 30000, encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^error: frontmatter write refused .* at "title": value does not round-trip\n$/);
  assert.deepEqual(readFileSync(entry), before);
  assert.deepEqual(readdirSync(join(dir, 'sources')), names);
});

// S-11: a --stale text line shows an entry id from a file name on one line with no hidden characters. Tag
// characters spell "ignore".
test('verify --stale text output: an entry id from a file name cannot add a line or hide text', t => {
  const dir = tmpVault('rv-verify-s11-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tags = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';
  put(dir, 'source', `2026-01-01-live\n2026-01-09-fake  slow  1d${tags}`, { source_type: 'article', source_url: 'https://example.org/live', volatility: 'volatile' });
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'verify', '--stale', '--vault', dir], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '2026-01-01-live 2026-01-09-fake slow 1d  volatile  always re-check\n');
});

test('listStale passes an unparseable day to manifest validation when it builds the manifest', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'source', '2026-01-01-a');
  const entry = join(dir, 'sources', `${id}.md`);
  const before = readFileSync(entry);

  assert.throws(() => listStale(dir, { now: 'tomorrow' }),
    { name: 'Error', message: 'buildManifest: now must be a Date' });
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), ['sources', join('sources', '2026-01-01-a.md')]);
  assert.deepEqual(readFileSync(entry), before);
});

test('listStale uses a supplied manifest without building one for an unparseable day', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = { entries: [{ id: 'in-memory', volatility: 'volatile', last_verified: '2026-01-01' }] };

  assert.deepEqual(listStale(dir, { now: 'tomorrow', manifest }),
    [{ id: 'in-memory', volatility: 'volatile', reason: 'always re-check' }]);
});

test('listStale returns the same stale row for a day string and a Date', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-a');
  const day = '2027-01-02';
  const expected = [{ id: '2026-01-01-a', volatility: 'slow', ageDays: 366 }];

  assert.deepEqual(listStale(dir, { now: day }), expected);
  assert.deepEqual(listStale(dir, { now: new Date(day) }), expected);
});

test('listStale looks up an array volatility by its coerced property key', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-a', { volatility: ['slow'] });

  assert.deepEqual(listStale(dir, { now: '2027-01-02' }),
    [{ id: '2026-01-01-a', volatility: ['slow'], ageDays: 366 }]);
});

test('staleness returns null for an unreadable volatility', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'source', '2026-01-01-a', { volatility: { toString: 1 } });
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));

  assert.equal(staleness(data, loadSchema(REPO_ROOT), new Date('2027-01-02')), null);
});

test('listStale omits an unreadable volatility and keeps the ordinary stale entry', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-a', { volatility: { toString: 1 } });
  put(dir, 'source', '2026-01-01-b');

  assert.deepEqual(listStale(dir, { now: '2027-01-02' }),
    [{ id: '2026-01-01-b', volatility: 'slow', ageDays: 366 }]);
});

test('listStale treats a true verification date as one millisecond after the epoch', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '1970-01-01-a', { verifications: [{ date: true, result: 'confirmed' }] });

  assert.deepEqual(listStale(dir, { now: new Date('1971-01-01T00:00:00.001Z') }), []);
  assert.deepEqual(listStale(dir, { now: new Date('1971-01-01T00:00:00.002Z') }),
    [{ id: '1970-01-01-a', volatility: 'slow', ageDays: 365 }]);
});

function verifyCliFixture(t) {
  const dir = realpathSync(freshVault());
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  return dir;
}

function runVerifyCli(dir, flags, nodeFlags = []) {
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  return spawnSync(process.execPath, [...nodeFlags, cli, 'verify', '--vault', dir, ...flags], {
    cwd: dir, env: testEnv(), encoding: 'utf8', timeout: 20000,
  });
}

function vaultContents(dir) {
  return readdirSync(dir, { recursive: true }).sort().map(name => {
    const path = join(dir, name);
    return [name, statSync(path).isFile() ? readFileSync(path) : null];
  });
}

function verifyClock(dir) {
  const clock = join(dir, 'clock.mjs');
  const count = join(dir, 'clock-reads');
  writeFileSync(clock, `import { writeFileSync } from 'node:fs';
const RealDate = globalThis.Date;
const first = RealDate.parse('2027-01-01T23:59:59Z');
let reads = 0;
const read = () => first + reads++ * 86400000;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [read()])); }
  static now() { return read(); }
};
process.on('exit', () => writeFileSync(${JSON.stringify(count)}, String(reads)));
`);
  return { count, nodeFlags: ['--import', pathToFileURL(clock).href] };
}

test('verify CLI uses one clock reading for the verification, updated field and manifest', t => {
  const dir = verifyCliFixture(t);
  const { count, nodeFlags } = verifyClock(dir);
  const id = '2026-01-01-a';
  const r = runVerifyCli(dir, ['--id', id, '--method', 'refetched-source', '--result', 'confirmed'], nodeFlags);
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual({
    reads: readFileSync(count, 'utf8'),
    updated: data.updated,
    verification: data.verifications.at(-1).date,
    generated: manifest.generated,
    lastVerified: manifest.entries.find(entry => entry.id === id).last_verified,
  }, {
    reads: '1', updated: '2027-01-01', verification: '2027-01-01', generated: '2027-01-01', lastVerified: '2027-01-01',
  });
});

test('verify CLI --answered-by uses one clock reading for the question and manifest', t => {
  const dir = verifyCliFixture(t);
  const id = put(dir, 'question', '2026-01-01-q', { question: 'Q?', state: 'open' });
  const answer = put(dir, 'synthesis', '2026-02-01-s', { summary: 'The answer.', contributing_ids: [id] });
  const { count, nodeFlags } = verifyClock(dir);
  const r = runVerifyCli(dir, ['--id', id, '--answered-by', answer], nodeFlags);
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const { data } = readEntry(join(dir, 'questions', `${id}.md`));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual({ reads: readFileSync(count, 'utf8'), updated: data.updated, generated: manifest.generated },
    { reads: '1', updated: '2027-01-01', generated: '2027-01-01' });
});

test('verify CLI --succession uses one clock reading for the entry and manifest', t => {
  const dir = verifyCliFixture(t);
  const id = '2026-01-01-a';
  const { count, nodeFlags } = verifyClock(dir);
  const r = runVerifyCli(dir, ['--id', id, '--succession', '--method', 'cross-referenced', '--result', 'confirmed'], nodeFlags);
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual({ reads: readFileSync(count, 'utf8'), updated: data.updated, generated: manifest.generated },
    { reads: '1', updated: '2027-01-01', generated: '2027-01-01' });
});

for (const { name, contents, stderr } of [
  { name: 'malformed JSON', contents: '[', stderr: 'error: Unexpected end of JSON input\n' },
  { name: 'JSON null', contents: 'null', stderr: 'error: --quotes takes a file holding a JSON array of quotes\n' },
]) {
  test(`verify CLI refuses ${name} in --quotes without writing to the vault`, t => {
    const dir = verifyCliFixture(t);
    const quotes = join(dir, 'quotes.json');
    writeFileSync(quotes, contents);
    const before = vaultContents(dir);
    const r = runVerifyCli(dir, ['--id', '2026-01-01-a', '--quotes', quotes]);
    assert.equal(r.status, 2, r.error ?? r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, stderr);
    assert.deepEqual(vaultContents(dir), before);
  });
}

test('inferred-stable accepts a stable source with a durable source type', t => {
  const dir = verifyCliFixture(t);
  const id = put(dir, 'source', '2026-01-01-book', { source_type: 'book', volatility: 'stable' });
  applyVerification(dir, { id, method: 'inferred-stable', result: 'confirmed', now: '2027-01-01' });
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));
  assert.equal(data.verifications.at(-1).method, 'inferred-stable');
});

test('verify refuses a missing method without changing the vault', t => {
  const dir = verifyCliFixture(t);
  const before = vaultContents(dir);
  assert.throws(() => applyVerification(dir, { id: '2026-01-01-a', result: 'confirmed' }),
    { message: 'invalid method: undefined' });
  assert.deepEqual(vaultContents(dir), before);
});

function verifyQuoteFetch(dir) {
  const quotes = join(dir, 'quotes.json');
  writeFileSync(quotes, '["The page says this whole sentence."]');
  const seam = join(dir, 'fetch.mjs');
  const argsModule = new URL('../bin/lib/args.ts', import.meta.url).href;
  writeFileSync(seam, `import { mock } from 'node:test';
import * as original from ${JSON.stringify(argsModule)};
mock.module(${JSON.stringify(argsModule)}, { namedExports: {
  ...original,
  parseArgs: (...args) => ({
    ...original.parseArgs(...args),
    fetch: async () => ({ status: 200, body: Buffer.from('The page says this whole sentence.') }),
  }),
} });
`);
  return { quotes, nodeFlags: [
    '--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--disable-warning=DeprecationWarning',
    '--import', pathToFileURL(seam).href,
  ] };
}

test('verify CLI forwards the injected quote fetch function', t => {
  const dir = verifyCliFixture(t);
  const { quotes, nodeFlags } = verifyQuoteFetch(dir);
  const id = '2026-01-01-a';
  const r = runVerifyCli(dir, ['--id', id, '--quotes', quotes], nodeFlags);
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));
  assert.equal(data.verifications.at(-1).method, 'quote-matched');
});

test('verify CLI --quotes writes the same day to the row, entry and manifest', t => {
  const dir = verifyCliFixture(t);
  const { nodeFlags: clockFlags } = verifyClock(dir);
  const { quotes, nodeFlags } = verifyQuoteFetch(dir);
  const id = '2026-01-01-a';
  const r = runVerifyCli(dir, ['--id', id, '--quotes', quotes], [...clockFlags, ...nodeFlags]);
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const { data } = readEntry(join(dir, 'sources', `${id}.md`));
  const manifest = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual({ verification: data.verifications.at(-1).date, updated: data.updated, generated: manifest.generated },
    { verification: '2027-01-01', updated: '2027-01-01', generated: '2027-01-01' });
});

test('a verification that waited keeps the row another writer added', { timeout: 5000 }, async t => {
  const vault = realpathSync(tmpVault('rv-verify-wait-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  captureCommandOutput(t);
  const id = put(vault, 'source', '2026-01-01-shared', { verifications: [] });
  const entry = join(vault, 'sources', id + '.md');
  const lock = takeWriterLock(vault, 'other', new Date());
  assert.equal(lock.stage, undefined);
  let pending;
  try {
    pending = verifyRun({ vault, id, method: 'human-spot-check', result: 'confirmed', notes: 'waiting writer' });
    await new Promise(resolve => setImmediate(resolve));
    put(vault, 'source', id, { verifications: [{
      date: '2026-01-02', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: 'first writer',
    }] });
  } finally {
    lock.release();
  }
  assert.equal(await pending, 0);
  assert.deepEqual(readEntry(entry).data.verifications.map(row => row.notes), ['first writer', 'waiting writer']);
});

test('closing a question waits for the lock', { timeout: 5000 }, async t => {
  const vault = realpathSync(tmpVault('rv-answer-wait-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  captureCommandOutput(t);
  const id = put(vault, 'question', '2026-01-01-question', { question: 'Why?', state: 'open' });
  const answering = put(vault, 'source', '2026-01-02-answer');
  const entry = join(vault, 'questions', id + '.md');
  const lock = takeWriterLock(vault, 'other', new Date());
  assert.equal(lock.stage, undefined);
  let pending;
  let stateWhileHeld;
  try {
    pending = verifyRun({ vault, id, 'answered-by': answering });
    await new Promise(resolve => setImmediate(resolve));
    stateWhileHeld = readEntry(entry).data.state;
  } finally {
    lock.release();
  }
  assert.equal(await pending, 0);
  assert.equal(stateWhileHeld, 'open');
  assert.equal(readEntry(entry).data.state, 'answered');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { writeEntry, walkEntries } from '../bin/lib/fsutil.ts';
import { loadSchema, fieldOrder } from '../bin/lib/schema.ts';
import { buildExport, toJsonl } from '../bin/lib/exportjsonl.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { applyVerification } from '../bin/commands/verify.ts';
import { run } from '../bin/commands/export.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, testEnv, tmpVault, parseArgs, lintAndReport, vaultSnapshot } from './helpers.mjs';

// Hand-write an entry directly to disk (mirroring capture/lint tests) so we can build
// question entries with controlled state/answer_summary the fixture vault lacks.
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
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-export-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  return dir;
}

function seedQuestions(dir) {
  handWrite(dir, 'questions', 'question', '2026-01-01-q-answered', { question: 'Does X hold?', state: 'answered', answer_summary: 'Yes, under condition Y.' });
  handWrite(dir, 'questions', 'question', '2026-01-01-q-empty', { question: 'Is Z true?', state: 'answered', answer_summary: '' });
  handWrite(dir, 'questions', 'question', '2026-01-01-q-open', { question: 'What about W?', state: 'open' });
}

function runExport(dir, ...args) {
  return spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'export', '--vault', dir, ...args], { env: testEnv(), encoding: 'utf8', timeout: 15000 });
}

const exportedIds = ({ stdout }) => stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line).meta.id);

test('export leaves out the private evidence chain through a cycle', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  handWrite(vault, 'sources', 'source', '2026-01-01-secret', { private: true, source_url: 'https://example.test/item' });
  handWrite(vault, 'sources', 'source', '2026-01-01-excerpt', { excerpt_of: '2026-01-01-secret' });
  handWrite(vault, 'notes', 'note', '2026-01-01-note', { sources: ['2026-01-01-excerpt'], summary: 'Private summary' });
  handWrite(vault, 'questions', 'question', '2026-01-01-answer', { contributing: ['2026-01-01-note', '2026-01-01-cycle'], state: 'answered', answer_summary: 'Private summary' });
  handWrite(vault, 'synthesis', 'synthesis', '2026-01-01-cycle', { contributing_ids: ['2026-01-01-answer'] });
  handWrite(vault, 'snippets', 'snippet', '2026-01-01-snippet', { source_id: '2026-01-01-secret' });
  handWrite(vault, 'questions', 'question', '2026-01-01-public', { related: ['2026-01-01-secret'], state: 'answered', answer_summary: 'Public answer' });
  const args = ['--scope', 'source,note,question,synthesis,snippet'];
  const masked = runExport(vault, ...args);
  assert.equal(masked.status, 0, masked.stderr);
  assert.deepEqual(exportedIds(masked), ['2026-01-01-public']);
  assert.match(masked.stderr, /export: skipped 5 private entries/);
  const included = runExport(vault, ...args, '--include-private');
  assert.equal(included.status, 0, included.stderr);
  assert.deepEqual(exportedIds(included), ['2026-01-01-answer', '2026-01-01-cycle', '2026-01-01-note', '2026-01-01-public', '2026-01-01-secret', '2026-01-01-snippet']);
});

test('export applies a later private label from the live vault', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const source = { source_url: 'https://example.test/item' };
  handWrite(vault, 'sources', 'source', '2026-01-01-source', source);
  handWrite(vault, 'questions', 'question', '2026-01-01-answer', { contributing: ['2026-01-01-source'], state: 'answered', answer_summary: 'An answer' });
  writeFileSync(join(vault, '.vault-manifest.json'), JSON.stringify(buildManifest(vault)));
  const before = runExport(vault);
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(exportedIds(before), ['2026-01-01-answer']);
  handWrite(vault, 'sources', 'source', '2026-01-01-source', { ...source, private: true });
  const after = runExport(vault);
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(exportedIds(after), []);
  assert.match(after.stderr, /export: skipped 1 private entry\n/);
});

test('export refuses a non-Boolean private label before writing', t => {
  const root = tmpVault();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  handWrite(vault, 'questions', 'question', '2026-01-01-answer', { private: 'yes', state: 'answered', answer_summary: 'An answer' });
  const before = vaultSnapshot(vault);
  const out = join(root, 'copy.jsonl');
  const result = runExport(vault, '--out', out);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /private must be a Boolean/);
  assert.equal(existsSync(out), false);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('default export emits only answered questions with a non-empty answer_summary', () => {
  const dir = freshVault();
  seedQuestions(dir);
  const records = buildExport(dir);
  assert.equal(records.length, 1, 'exactly one record expected');
  const r = records[0];
  assert.equal(r.meta.id, '2026-01-01-q-answered');
  assert.equal(r.input, 'Does X hold?');
  assert.equal(r.output, 'Yes, under condition Y.');
  assert.equal(r.meta.type, 'question');
  assert.ok('last_verified' in r.meta);

  const out = toJsonl(records);
  const lines = out.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'one JSONL line');
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(parsed, r, 'line round-trips through JSON');
  assert.ok(!out.includes('# 2026-01-01-q-answered'), 'no entry-body text in output');
  assert.ok(!out.includes('q-empty') && !out.includes('q-open'), 'skipped questions absent');
});

test('answered questions export numeric and unreadable answers as text alongside text answers', () => {
  const dir = freshVault();
  handWrite(dir, 'questions', 'question', '2026-01-01-numeric', { question: 'How many?', state: 'answered', answer_summary: 42 });
  handWrite(dir, 'questions', 'question', '2026-01-01-unreadable', { question: 'What value?', state: 'answered', answer_summary: { toString: 1 } });
  handWrite(dir, 'questions', 'question', '2026-01-01-ordinary', { question: 'Does X hold?', state: 'answered', answer_summary: '  Yes, under condition Y.  ' });
  let records;
  assert.doesNotThrow(() => { records = buildExport(dir, { scope: ['question'] }); });
  assert.equal(records.find(r => r.meta.id === '2026-01-01-numeric')?.output, '42');
  assert.equal(records.find(r => r.meta.id === '2026-01-01-unreadable')?.output, '(unreadable value)');
  assert.equal(records.find(r => r.meta.id === '2026-01-01-ordinary')?.output, '  Yes, under condition Y.  ');
});

test('chunked export windows a numeric answer as text', () => {
  const dir = freshVault();
  handWrite(dir, 'questions', 'question', '2026-01-01-numeric', { question: 'How many?', state: 'answered', answer_summary: 42 });
  const records = buildExport(dir, { scope: ['question'], chunk: 1 });
  assert.deepEqual(records.map(r => r.output), ['4', '2']);
});

test('answered questions with missing, empty or whitespace-only answers produce no records', () => {
  const dir = freshVault();
  const question = { question: 'Does X hold?', state: 'answered' };
  handWrite(dir, 'questions', 'question', '2026-01-01-missing', question);
  handWrite(dir, 'questions', 'question', '2026-01-01-empty', { ...question, answer_summary: '' });
  handWrite(dir, 'questions', 'question', '2026-01-01-spaces', { ...question, answer_summary: '   ' });
  const records = buildExport(dir, { scope: ['question'] });
  for (const id of ['2026-01-01-missing', '2026-01-01-empty', '2026-01-01-spaces']) {
    assert.ok(!records.some(r => r.meta.id === id), id);
  }
});

test('answered questions with falsy non-text answer summaries produce no records', () => {
  const dir = freshVault();
  const question = { question: 'Does X hold?', state: 'answered' };
  handWrite(dir, 'questions', 'question', '2026-01-01-zero', { ...question, answer_summary: 0 });
  handWrite(dir, 'questions', 'question', '2026-01-01-false', { ...question, answer_summary: false });
  handWrite(dir, 'questions', 'question', '2026-01-01-ordinary', { ...question, answer_summary: 'Yes.' });
  assert.equal(readEntry(join(dir, 'questions', '2026-01-01-zero.md')).data.answer_summary, 0);
  assert.equal(readEntry(join(dir, 'questions', '2026-01-01-false.md')).data.answer_summary, false);
  const records = buildExport(dir, { scope: ['question'] });
  assert.deepEqual(records.map(r => r.meta.id), ['2026-01-01-ordinary']);
});

test('export is deterministic (byte-identical across runs, stable id sort)', () => {
  const dir = freshVault();
  seedQuestions(dir);
  handWrite(dir, 'questions', 'question', '2026-01-01-a-answered', { question: 'A?', state: 'answered', answer_summary: 'A.' });
  const a = toJsonl(buildExport(dir));
  const b = toJsonl(buildExport(dir));
  assert.equal(a, b, 'two runs are byte-identical');
  const ids = a.split('\n').filter(Boolean).map(l => JSON.parse(l).meta.id);
  assert.deepEqual(ids, [...ids].sort((x, y) => x.localeCompare(y)), 'records are id-sorted');
});

test('--include-bodies without --ack-data-egress refuses', () => {
  const dir = freshVault();
  seedQuestions(dir);
  assert.throws(
    () => buildExport(dir, { includeBodies: true }),
    /ack.*egress|egress.*ack/i,
  );
});

test('--include-bodies --ack-data-egress includes note/synthesis bodies and reports counts', () => {
  const dir = freshVault();
  seedQuestions(dir);
  handWrite(dir, 'notes', 'note', '2026-01-01-n', { sources: ['2026-01-01-a'], confidence: 'high' });
  const records = buildExport(dir, { scope: ['question', 'note', 'synthesis'], includeBodies: true, ackDataEgress: true });
  const note = records.find(r => r.meta.type === 'note');
  assert.ok(note, 'a note record is present');
  assert.ok(note.output.length > 0, 'note body is emitted');

  const typeCounts = {};
  for (const r of records) typeCounts[r.meta.type] = (typeCounts[r.meta.type] || 0) + 1;
  assert.ok(typeCounts.note >= 1 && typeCounts.question >= 1, 'type counts cover scope');
  const bytes = Buffer.byteLength(toJsonl(records), 'utf8');
  assert.ok(bytes > 0, 'report has a byte size');
});

test('export is read-only: vault unchanged and lint-clean afterward', () => {
  const dir = freshVault();
  seedQuestions(dir);
  // Baseline manifest so --check has something to compare against.
  assert.equal(lintAndReport(dir, { check: false }).violations.length, 0, 'fresh hand-built vault is clean');

  const before = walkEntries(dir).map(f => [f, readFileSync(f)]);
  buildExport(dir, { scope: ['question', 'note', 'synthesis'], includeBodies: true, ackDataEgress: true });
  buildExport(dir);

  for (const [f, bytes] of before) assert.ok(readFileSync(f).equals(bytes), `entry unchanged: ${f}`);
  assert.equal(lintAndReport(dir, { check: true }).violations.length, 0, 'vault still lint-clean after export');
});

test('export --out refuses a path inside the vault and writes nothing; outside works', async () => {
  const dir = freshVault();
  seedQuestions(dir);
  const inside = join(dir, 'sources', 'leak.jsonl');
  const code = await run({ out: inside, vault: dir });
  assert.equal(code, 1, 'in-vault --out must refuse');
  assert.ok(!existsSync(inside), 'nothing written inside the vault');
  const outside = join(mkdtempSync(join(tmpdir(), 'rv-out-')), 'train.jsonl');
  assert.equal(await run({ out: outside, vault: dir }), 0, 'external --out still works');
  assert.ok(existsSync(outside), 'external file written');
});

test('export --out refuses a path that reaches the vault through a link and a parent step, and writes nothing', async () => {
  const dir = freshVault();
  seedQuestions(dir);
  const outsideDir = mkdtempSync(join(tmpdir(), 'rv-out-'));
  symlinkSync(join(dir, 'sources'), join(outsideDir, 'link'), 'dir');
  // Built by hand: join() would remove the parent step, and the system follows the link before it.
  const out = [outsideDir, 'link', '..', 'leak.jsonl'].join(sep);
  const vaultBefore = readdirSync(dir).sort();
  const outsideBefore = readdirSync(outsideDir).sort();
  assert.equal(await run({ out, vault: dir }), 1, 'an --out that resolves into the vault must refuse');
  assert.ok(!existsSync(join(dir, 'leak.jsonl')), 'nothing written at the place the path reaches');
  assert.deepEqual(readdirSync(dir).sort(), vaultBefore, 'the vault folder holds the same names');
  assert.deepEqual(readdirSync(outsideDir).sort(), outsideBefore, 'the outside folder holds the same names');
});

test('export --out refuses a path whose folder does not exist, and creates nothing', async () => {
  const dir = freshVault();
  seedQuestions(dir);
  const outsideDir = mkdtempSync(join(tmpdir(), 'rv-out-'));
  const out = join(outsideDir, 'missing', 'train.jsonl');
  assert.equal(await run({ out, vault: dir }), 1, 'an --out in a missing folder must refuse, not throw');
  assert.deepEqual(readdirSync(outsideDir), [], 'no folder or file created');
});

test('export --out refusals print the path on one line with a control character escaped', () => {
  const dir = freshVault();
  seedQuestions(dir);
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const out = join(dir, 'sources', 'a\x1b[2Jb.jsonl');
  const result = spawnSync(process.execPath, [cli, 'export', '--vault', dir, '--out', out], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(!result.stderr.includes('\x1b'), JSON.stringify(result.stderr));
  assert.match(result.stderr, /^export refused: --out must be outside the vault \(got "[^\r\n]+\\u001b\[2Jb\.jsonl" \[path escaped\]\)\n$/);
  assert.ok(!existsSync(out), 'nothing written');
});

test("export meta.last_verified matches the manifest and ignores a non-confirming verify", () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-elv-'));
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://example.com/lv', now: '2026-01-01' });
  captureEntry(dir, { type: 'note', title: 'Claim', sources: '2026-01-01-src', summary: 'x', now: '2026-01-02' });
  const noteId = buildManifest(dir).entries.find(e => e.type === 'note').id;
  // A failed check must not move either surface's clock off the capture seed.
  applyVerification(dir, { id: noteId, method: 'refetched-source', result: 'unreachable', now: '2027-01-01', pluginRoot: REPO_ROOT });
  const rec = buildExport(dir, { scope: ['note'] }).find(r => r.meta.id === noteId);
  const row = buildManifest(dir).entries.find(e => e.id === noteId);
  assert.equal(rec.meta.last_verified, row.last_verified, 'export meta matches manifest row');
  assert.equal(rec.meta.last_verified, '2026-01-02', 'stays on the capture seed, not the unreachable date');
});

test('note summary exports as output without the body gate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-esum-'));
  captureEntry(dir, { type: 'source', title: 'Src', url: 'https://example.com/w', now: '2026-01-01' });
  captureEntry(dir, { type: 'note', title: 'Crisp', sources: '2026-01-01-src', summary: 'A claim.', now: '2026-01-02' });
  captureEntry(dir, { type: 'note', title: 'Bare', sources: '2026-01-01-src', now: '2026-01-03' });
  const recs = buildExport(dir, { scope: ['note'] });   // no includeBodies, no ack
  assert.equal(recs.find(r => r.input === 'Crisp').output, 'A claim.');
  assert.equal(recs.find(r => r.input === 'Bare').output, '');   // unchanged: metadata-only
});

test('a note with an unreadable summary exports a placeholder alongside an ordinary note', () => {
  const dir = freshVault();
  handWrite(dir, 'notes', 'note', '2026-01-01-ordinary', { summary: 'A claim.' });
  handWrite(dir, 'notes', 'note', '2026-01-01-odd', { summary: { toString: 1 } });
  let records;
  assert.doesNotThrow(() => { records = buildExport(dir, { scope: ['note'] }); });
  assert.equal(records.find(r => r.meta.id === '2026-01-01-odd')?.output, '(unreadable value)');
  assert.equal(records.find(r => r.meta.id === '2026-01-01-ordinary')?.output, 'A claim.');
});

test('numeric and list note summaries export as their literal text', () => {
  const dir = freshVault();
  handWrite(dir, 'notes', 'note', '2026-01-01-numeric', { summary: 42 });
  handWrite(dir, 'notes', 'note', '2026-01-01-list', { summary: ['alpha', 'beta'] });
  const records = buildExport(dir, { scope: ['note'] });
  assert.equal(records.find(r => r.meta.id === '2026-01-01-numeric')?.output, '42');
  assert.equal(records.find(r => r.meta.id === '2026-01-01-list')?.output, 'alpha,beta');
});

test('export --scope "question, note" trims the list and exports both types (spec 13)', async () => {
  const dir = freshVault();
  seedQuestions(dir);
  handWrite(dir, 'notes', 'note', '2026-01-01-n', { sources: ['2026-01-01-a'], confidence: 'high' });
  const outFile = join(mkdtempSync(join(tmpdir(), 'rv-out-')), 'scope.jsonl');
  const so = process.stdout.write;
  process.stdout.write = () => true;
  try { assert.equal(await run({ out: outFile, vault: dir, scope: 'question, note' }), 0); }
  finally { process.stdout.write = so; }
  const types = new Set(readFileSync(outFile, 'utf8').trim().split('\n').map(l => JSON.parse(l).meta.type));
  assert.deepEqual([...types].sort(), ['note', 'question']);
});

test('export meta carries topics, authority_tier, volatility and source_url on every record (spec 33 D0)', () => {
  const dir = freshVault();
  seedQuestions(dir);
  for (const r of buildExport(dir)) for (const k of ['topics', 'authority_tier', 'volatility', 'source_url']) assert.ok(k in r.meta, `${k} on ${r.meta.id}`);
  handWrite(dir, 'sources', 'source', '2026-01-01-tiered', { source_type: 'article', source_url: 'https://t.example.com/a', authority_tier: 'primary', topics: ['x', 'y'] });
  const m = buildExport(dir, { scope: ['source'] }).find(r => r.meta.id === '2026-01-01-tiered').meta;
  assert.deepEqual([m.topics, m.authority_tier, m.volatility, m.source_url], [['x', 'y'], 'primary', 'slow', 'https://t.example.com/a']);
});

test('export --chunk round-trips: windows step by chunk minus overlap and reassemble to the body; without bodies the summary is windowed (spec 33 D1)', () => {
  const dir = freshVault();
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const { id, path } = captureEntry(dir, { type: 'note', title: 'Long', sources: ['2026-01-01-a'], summary: 'a short summary', body: letters });
  const body = readEntry(path).body;
  const ws = buildExport(dir, { scope: ['note'], includeBodies: true, ackDataEgress: true, chunk: 10, overlap: 3 }).filter(r => r.meta.id === id);
  assert.ok(ws.length > 1);
  ws.forEach((w, i) => {
    assert.deepEqual([w.meta.chunk.index, w.meta.chunk.start, w.meta.chunk.total], [i, i * 7, ws.length]);
    assert.equal(w.meta.chunk.end, w.meta.chunk.start + w.output.length);
  });
  const rebuilt = ws[0].output + ws.slice(1).map(w => w.output.slice(3)).join('');
  assert.equal(rebuilt, body);
  const sw = buildExport(dir, { scope: ['note'], chunk: 10, overlap: 3 }).filter(r => r.meta.id === id);
  assert.equal(sw[0].output, 'a short su');
  assert.equal(sw[0].output + sw.slice(1).map(w => w.output.slice(3)).join(''), 'a short summary');
});

test('export refuses a bad --chunk or --overlap and a bad --min-authority (spec 33 D1)', async () => {
  const dir = freshVault();
  const origOut = process.stdout.write.bind(process.stdout), origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = () => true; process.stderr.write = () => true;
  try {
    assert.equal(await run({ vault: dir, chunk: '5', overlap: '5' }), 1);
    assert.equal(await run({ vault: dir, chunk: '0' }), 1);
    assert.equal(await run({ vault: dir, chunk: 'x' }), 1);
    assert.equal(await run({ vault: dir, chunk: '5', overlap: '2' }), 0);
  } finally { process.stdout.write = origOut; process.stderr.write = origErr; }
  assert.throws(() => buildExport(dir, { minAuthority: 'gold' }), /min-authority/);
});

for (const [name, flags, message] of [
  ['unsupported --format before checking --chunk', ['--format=yaml', '--chunk=x'], 'unsupported --format: yaml (only jsonl)\n'],
  ['unknown --min-authority', ['--min-authority=gold'], 'export refused: --min-authority must be one of primary, secondary, tertiary\n'],
]) {
  test(`export refuses ${name} without writing`, async t => {
    const root = tmpVault('rv-export-refusal-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vault = join(root, 'vault');
    mkdirSync(vault);
    const out = join(root, 'train.jsonl');
    writeFileSync(out, 'sentinel\n');
    const args = parseArgs(['export', '--vault', vault, '--out', out, ...flags]);
    const stdout = t.mock.method(process.stdout, 'write', () => true);
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    let result;
    try { result = run(args); }
    finally {
      stdout.mock.restore();
      stderr.mock.restore();
    }

    assert.equal(await result, 1);
    assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]), [message]);
    assert.deepEqual(stdout.mock.calls, []);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), ['train.jsonl', 'vault']);
    assert.equal(readFileSync(out, 'utf8'), 'sentinel\n');
  });
}

for (const [name, flag, ids] of [
  ['uses the supplied --now for freshness', '--now=2026-04-02', []],
  ['uses today for freshness with an empty --now=', '--now=', ['2026-01-01-boundary']],
]) {
  test(`export ${name}`, async t => {
    const root = tmpVault('rv-export-now-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vault = join(root, 'vault');
    handWrite(vault, 'questions', 'question', '2026-01-01-boundary', {
      question: 'Does X hold?', state: 'answered', answer_summary: 'Yes.', volatility: 'fast',
    });
    const out = join(root, 'train.jsonl');
    const args = parseArgs(['export', '--vault', vault, '--out', out, '--fresh-only', flag]);
    const RealDate = globalThis.Date;
    const firstDay = RealDate.UTC(2026, 3, 1);
    let reads = 0, result;
    globalThis.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [firstDay + reads++ * 86400000]));
      }
    };
    try { result = run(args); }
    finally { globalThis.Date = RealDate; }

    assert.equal(await result, 0);
    const records = readFileSync(out, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(records.map(line => JSON.parse(line).meta.id), ids);
  });
}

test('export --fresh-only drops a stale source and a superseded note, keeps a fresh note (spec 33 D1)', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-01-01-stale-src', { source_type: 'article', source_url: 'https://s.example.com/a', volatility: 'fast' });
  handWrite(dir, 'notes', 'note', '2026-01-01-gone', { sources: ['2026-01-01-a'], confidence: 'medium', status: 'superseded', superseded_by: '2026-01-01-kept' });
  handWrite(dir, 'notes', 'note', '2026-01-01-kept', { sources: ['2026-01-01-a'], confidence: 'medium', verifications: [{ date: '2026-11-02', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }] });
  const ids = o => buildExport(dir, { scope: ['source', 'note'], ...o }).map(r => r.meta.id);
  const all = ids({});
  for (const id of ['2026-01-01-stale-src', '2026-01-01-gone', '2026-01-01-kept']) assert.ok(all.includes(id));
  const fresh = ids({ freshOnly: true, now: '2026-11-02' });
  assert.ok(fresh.includes('2026-01-01-kept'));
  assert.ok(!fresh.includes('2026-01-01-stale-src'));
  assert.ok(!fresh.includes('2026-01-01-gone'));
});

test('export --min-authority secondary drops a tertiary source and keeps primary, untiered and a question (spec 33 D1)', () => {
  const dir = freshVault();
  seedQuestions(dir);
  handWrite(dir, 'sources', 'source', '2026-01-01-third', { source_type: 'article', source_url: 'https://3.example.com/a', authority_tier: 'tertiary' });
  handWrite(dir, 'sources', 'source', '2026-01-01-first', { source_type: 'article', source_url: 'https://1.example.com/a', authority_tier: 'primary' });
  handWrite(dir, 'sources', 'source', '2026-01-01-untiered', { source_type: 'article', source_url: 'https://0.example.com/a' });
  const ids = buildExport(dir, { scope: ['source', 'question'], minAuthority: 'secondary' }).map(r => r.meta.id);
  assert.ok(!ids.includes('2026-01-01-third'));
  for (const id of ['2026-01-01-first', '2026-01-01-untiered', '2026-01-01-q-answered']) assert.ok(ids.includes(id), id);
});

// SECURITY.md, Data export: --ack-data-egress alone is inert. The CLI's output with it is byte-identical to the
// output with neither flag, over a scope whose notes have bodies; with --include-bodies too, the bodies appear.
test('export --ack-data-egress without --include-bodies writes the same bytes as without either flag', { timeout: 120000 }, () => {
  const dir = freshVault();
  seedQuestions(dir);
  handWrite(dir, 'notes', 'note', '2026-01-01-n', { sources: ['2026-01-01-a'], confidence: 'high', summary: 'The note summary.' });
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'rv-export-cwd-'));
  const exp = (...flags) => spawnSync(process.execPath, [cli, 'export', '--vault', dir, '--scope', 'question,note,synthesis', ...flags], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 30000,
  });
  const plain = exp();
  const acked = exp('--ack-data-egress');
  const bodies = exp('--include-bodies', '--ack-data-egress');
  for (const r of [plain, acked, bodies]) assert.equal(r.status, 0, r.stderr);
  assert.ok(plain.stdout.includes('The note summary.'));
  assert.equal(acked.stdout, plain.stdout);
  assert.ok(!plain.stdout.includes('# 2026-01-01-n'));
  assert.ok(bodies.stdout.includes('# 2026-01-01-n'), 'with both flags the note body is exported');
});

test('export warns with up to five entry ids and leaves the token in the exported text', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const token = 'ghp_' + 'x'.repeat(36);
  for (const suffix of ['a', 'b', 'c', 'd', 'e', 'f']) {
    handWrite(vault, 'questions', 'question', `2026-01-01-token-${suffix}`, {
      question: 'What does an example token look like?', state: 'answered', answer_summary: token,
    });
  }
  const result = runExport(vault);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.split('\n')[0], 'export: 6 entries look as if a secret stands in it: 2026-01-01-token-a, 2026-01-01-token-b, 2026-01-01-token-c, 2026-01-01-token-d, 2026-01-01-token-e and 1 more; research-vault lint --check names the line');
  assert.equal(result.stderr.includes(token), false);
  assert.equal(JSON.parse(result.stdout.split('\n')[0]).output, token);
});

test('export --min-authority drops sources whose present tier is outside the taxonomy', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  for (const [name, fields] of [
    ['misspelled', { authority_tier: 'primry' }],
    ['empty', { authority_tier: '' }],
    ['primary', { authority_tier: 'primary' }],
    ['untiered', {}],
  ]) {
    handWrite(vault, 'sources', 'source', `2026-01-01-${name}`, {
      source_type: 'article', source_url: `https://e.com/${name}`, ...fields,
    });
  }
  const result = runExport(vault, '--scope', 'source', '--min-authority', 'primary');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(exportedIds(result), ['2026-01-01-primary', '2026-01-01-untiered']);
});

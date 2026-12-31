import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, put, testEnv, tmpVault } from './helpers.mjs';
import { lintVault } from '../bin/lib/lintrules.ts';
import { advise } from '../bin/lib/advise.ts';

const WARN = fileURLToPath(new URL('./fixtures/warn', import.meta.url));
const GOOD = fileURLToPath(new URL('./fixtures/vault', import.meta.url));

test('warns on fast docs missing subject.version and un-aliased topics', () => {
  const { warnings } = lintVault(WARN, REPO_ROOT);
  const codes = warnings.map(w => w.code);
  assert.ok(codes.includes('WARN_MISSING_VERSION'));
  assert.ok(codes.includes('WARN_TOPIC_ALIAS'));
});

test('lint warns WARN_MISSING_VERSION for fast docs with a named subject missing its version', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'source', '2026-01-01-docs-named-subject', {
    volatility: 'fast', source_type: 'docs', source_url: 'https://example.org/docs',
    subject: { name: 'vcluster' },
  });
  const file = join(dir, 'sources', `${id}.md`);
  const { warnings } = lintVault(dir, REPO_ROOT);
  assert.deepEqual(warnings.filter(w => w.file === file && w.code === 'WARN_MISSING_VERSION'), [
    { file, code: 'WARN_MISSING_VERSION', msg: 'fast docs source without subject.version' },
  ]);
});

test('warns on synthesis citing only sources with no contributing note', () => {
  const { warnings, violations } = lintVault(WARN, REPO_ROOT);
  assert.equal(violations.length, 0, 'fixture should be lint-clean: ' + JSON.stringify(violations));
  const codes = warnings.map(w => w.code);
  assert.ok(codes.includes('WARN_SYNTHESIS_NO_NOTE_COVERAGE'), 'expected WARN_SYNTHESIS_NO_NOTE_COVERAGE: ' + codes.join(','));
});

test('synthesis_basis: primary-rollup exempts source-only synthesis from note-coverage warn', () => {
  // The GOOD fixture's synthesis cites only a source but declares primary-rollup; should not warn.
  const { warnings } = lintVault(GOOD, REPO_ROOT);
  const codes = warnings.map(w => w.code);
  assert.ok(!codes.includes('WARN_SYNTHESIS_NO_NOTE_COVERAGE'), 'primary-rollup should exempt: ' + codes.join(','));
});

test('warns on monolithic synthesis (>1500 words, no note contributors, no primary-rollup)', () => {
  const { warnings } = lintVault(WARN, REPO_ROOT);
  const codes = warnings.map(w => w.code);
  assert.ok(codes.includes('WARN_SYNTHESIS_MONOLITHIC'), 'expected WARN_SYNTHESIS_MONOLITHIC: ' + codes.join(','));
});

const longSynthesisBody = 'claim '.repeat(1501);

function synthesisWarnings(dir, file) {
  const { warnings } = lintVault(dir, REPO_ROOT);
  return warnings.filter(w => w.file === file && w.code.startsWith('WARN_SYNTHESIS_')).map(w => w.code);
}

test('a contributing note keeps a long synthesis from being flagged as monolithic', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = put(dir, 'source', '2026-01-01-source', { source_type: 'article', source_url: 'https://example.org/source' });
  const note = put(dir, 'note', '2026-01-02-note', { sources: [source], confidence: 'medium', summary: 'A note.' });
  const id = put(dir, 'synthesis', '2026-01-03-synthesis', { contributing_ids: [note], summary: 'A synthesis.' }, longSynthesisBody);
  const codes = synthesisWarnings(dir, join(dir, 'synthesis', `${id}.md`));
  assert.ok(!codes.includes('WARN_SYNTHESIS_MONOLITHIC'), codes.join(','));
});

test('a synthesis citing a source and a note gets neither synthesis warning', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = put(dir, 'source', '2026-01-01-source', { source_type: 'article', source_url: 'https://example.org/source' });
  const note = put(dir, 'note', '2026-01-02-note', { sources: [source], confidence: 'medium', summary: 'A note.' });
  const id = put(dir, 'synthesis', '2026-01-03-synthesis', { contributing_ids: [source, note], summary: 'A synthesis.' }, longSynthesisBody);
  assert.deepEqual(synthesisWarnings(dir, join(dir, 'synthesis', `${id}.md`)), []);
});

test('a synthesis citing only a question has no note-coverage warning', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const question = put(dir, 'question', '2026-01-01-question', { question: 'What changed?', state: 'open' });
  const id = put(dir, 'synthesis', '2026-01-02-synthesis', { contributing_ids: [question], summary: 'A synthesis.' });
  const codes = synthesisWarnings(dir, join(dir, 'synthesis', `${id}.md`));
  assert.ok(!codes.includes('WARN_SYNTHESIS_NO_NOTE_COVERAGE'), codes.join(','));
});

test('a long synthesis with no contributing ids warns that it is monolithic', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'synthesis', '2026-01-01-synthesis', { summary: 'A synthesis.' }, longSynthesisBody);
  assert.deepEqual(synthesisWarnings(dir, join(dir, 'synthesis', `${id}.md`)), ['WARN_SYNTHESIS_MONOLITHIC']);
});

test('a short synthesis citing only a source has no monolithic warning', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = put(dir, 'source', '2026-01-01-source', { source_type: 'article', source_url: 'https://example.org/source' });
  const id = put(dir, 'synthesis', '2026-01-02-synthesis', { contributing_ids: [source], summary: 'A synthesis.' });
  const codes = synthesisWarnings(dir, join(dir, 'synthesis', `${id}.md`));
  assert.ok(!codes.includes('WARN_SYNTHESIS_MONOLITHIC'), codes.join(','));
});

test('a contributing note counts even when its synthesis is read first', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = put(dir, 'source', '2026-01-01-source', { source_type: 'article', source_url: 'https://example.org/source' });
  const note = put(dir, 'note', '2026-01-03-note', { sources: [source], confidence: 'medium', summary: 'A note.' });
  const id = put(dir, 'synthesis', '2026-01-02-synthesis', { contributing_ids: [source, note], summary: 'A synthesis.' });
  // The walk visits notes before synthesis by folder. Put both in notes, where the
  // synthesis's earlier filename sorts before the note's filename.
  const file = join(dir, 'notes', `${id}.md`);
  renameSync(join(dir, 'synthesis', `${id}.md`), file);
  const codes = synthesisWarnings(dir, file);
  assert.ok(!codes.includes('WARN_SYNTHESIS_NO_NOTE_COVERAGE'), codes.join(','));
});

test('clean vault has no warnings', () => {
  const { warnings } = lintVault(GOOD, REPO_ROOT);
  assert.equal(warnings.length, 0);
});

test('warns on a source whose only provenance is capture (never independently verified)', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  mkdirSync(join(dir, 'sources'), { recursive: true });
  const entry = (slug, method) =>
    `---\ntitle: ${slug}\ntype: source\ncreated: 2026-01-01\ndomain: [meta]\nstage: raw\ntopics: []\nstatus: active\nrelated: []\nvolatility: slow\n` +
    `verifications:\n  - date: 2026-01-01\n    by_type: agent\n    by_id: ""\n    method: ${method}\n    result: confirmed\n    notes: ""\n` +
    `source_type: article\nsource_url: https://e.com/${slug}\n---\n# ${slug}\n`;
  writeFileSync(join(dir, 'sources', '2026-01-01-cap.md'), entry('cap', 'captured'), 'utf8');
  writeFileSync(join(dir, 'sources', '2026-01-01-ver.md'), entry('ver', 'refetched-source'), 'utf8');
  // spec 53 point 4: a quote found on the page by a program is not an independent check either
  const row = m => `  - date: 2026-01-01\n    by_type: agent\n    by_id: ""\n    method: ${m}\n    result: confirmed\n    notes: ""\n`;
  writeFileSync(join(dir, 'sources', '2026-01-01-quo.md'), entry('quo', 'captured').replace('source_type:', row('quote-matched') + 'source_type:'), 'utf8');
  const { warnings } = lintVault(dir, REPO_ROOT);
  const flagged = warnings.filter(w => w.code === 'WARN_SOURCE_UNVERIFIED').map(w => w.file).sort();
  assert.equal(flagged.length, 2, 'two unverified-source warnings: ' + JSON.stringify(warnings));
  assert.ok(flagged[0].includes('2026-01-01-cap') && flagged[1].includes('2026-01-01-quo'), 'the captured-only source and the captured plus quote-matched one, not the refetched one');
  assert.deepEqual(advise(dir, REPO_ROOT).unverifiedSources.sort(), ['2026-01-01-cap', '2026-01-01-quo']);
});

const UNVERIFIED = 'WARN_SOURCE_UNVERIFIED';
const EXPLANATION = 'no check has confirmed this source; a fill, a found quote or a failed check does not count. Use the research-verify skill';
const SOURCE = '2026-01-01-captured-source';

function capturedSource(vault, id = SOURCE, extra = {}) {
  return put(vault, 'source', id, {
    source_type: 'article', source_url: `https://example.org/${id}`, ...extra,
    verifications: [{ date: '2026-01-01', by_type: 'human', by_id: '', method: 'captured', result: 'confirmed', notes: '' }],
  });
}

function unverifiedFixture(t, folder = 'test vault') {
  const cwd = tmpVault();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, folder);
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), ...args, '--vault', vault], {
      cwd, env: testEnv(), encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout;
  };
  return { vault, cli, cwd };
}

function sourceReport(cli) {
  const { warnings } = JSON.parse(cli('lint', '--check', '--json'));
  const { unverifiedSources } = JSON.parse(cli('advise', '--json'));
  const { rows: [row] } = JSON.parse(cli('check', '--check', '--json', '--now', '2026-01-02', 'draft.md'));
  return { lint: warnings.filter(warning => warning.code === UNVERIFIED), advise: unverifiedSources, check: [row.id, row.status, row.unverified] };
}

function capturedFixture(t) {
  const { vault, cli, cwd } = unverifiedFixture(t);
  capturedSource(vault);
  writeFileSync(join(cwd, 'draft.md'), `See ${SOURCE}.\n`);
  const expectedWarning = { code: UNVERIFIED, file: join(vault, 'sources', `${SOURCE}.md`), msg: EXPLANATION };
  const verify = (result) => cli('verify', '--id', SOURCE, '--method', 'refetched-source', '--result', result);
  return { vault, cli, cwd, expectedWarning, verify };
}

test('lint, advise and check still flag a captured source after a fill', t => {
  const { cli, cwd, expectedWarning } = capturedFixture(t);
  const contentFile = join(cwd, 'page.txt');
  writeFileSync(contentFile, 'The fixture page describes the command and its defaults. '.repeat(8));
  const fill = JSON.parse(cli('capture', '--fill', SOURCE, '--content-file', contentFile, '--ack-data-egress', '--json'));
  assert.equal(fill.result, 'filled');
  assert.deepEqual(sourceReport(cli), { lint: [expectedWarning], advise: [SOURCE], check: [SOURCE, 'ok', true] });
  assert.ok(cli('advise').split('\n').includes(`unverified sources (no confirming check) (1): ${SOURCE}`));
});

test('lint, advise and check still flag a captured source after an unreachable check', t => {
  const { cli, expectedWarning, verify } = capturedFixture(t);
  assert.equal(verify('unreachable'), 'verify: recorded\n');
  assert.deepEqual(sourceReport(cli), { lint: [expectedWarning], advise: [SOURCE], check: [SOURCE, 'ok', true] });
});

test('a confirming check clears the unverified flag', t => {
  const { cli, verify } = capturedFixture(t);
  assert.equal(verify('confirmed'), 'verify: updated\n');
  assert.deepEqual(sourceReport(cli), { lint: [], advise: [], check: [SOURCE, 'ok', undefined] });
});

test('an unreachable check leaves an earlier confirmation in force', t => {
  const { cli, verify } = capturedFixture(t);
  verify('confirmed');
  verify('unreachable');
  assert.deepEqual(sourceReport(cli), { lint: [], advise: [], check: [SOURCE, 'ok', undefined] });
});

test('a superseded source with no confirmation is not flagged as unverified', t => {
  const { vault, cli } = unverifiedFixture(t);
  const replacement = put(vault, 'source', '2026-01-02-replacement', { source_type: 'article', source_url: 'https://example.org/replacement' });
  capturedSource(vault, SOURCE, { status: 'superseded', superseded_by: replacement });
  const { warnings } = JSON.parse(cli('lint', '--json'));
  const { unverifiedSources } = JSON.parse(cli('advise', '--json'));
  const stamp = JSON.parse(readFileSync(join(vault, '_index', 'manifest-stamp.json'), 'utf8'));
  assert.deepEqual({ lint: warnings.filter(warning => warning.code === UNVERIFIED), advise: unverifiedSources, stamp: stamp.unverifiedSources },
    { lint: [], advise: [], stamp: [] });
});

test('lint prints five unverified sources as individual warnings', t => {
  const { vault, cli } = unverifiedFixture(t);
  const ids = ['one', 'two', 'three', 'four', 'five'].map((name, index) => capturedSource(vault, `2026-01-0${index + 1}-${name}`));
  cli('lint', '--json');
  const warnings = cli('lint', '--check').split('\n').filter(line => line.startsWith(`warning ${UNVERIFIED}`));
  assert.deepEqual(warnings, ids.map(id => `warning ${UNVERIFIED}  ${join(vault, 'sources', `${id}.md`)}: ${EXPLANATION}`));
});

test('lint groups six unverified sources in text and lists all six in JSON', t => {
  const { vault, cli } = unverifiedFixture(t);
  const ids = ['one', 'two', 'three', 'four', 'five', 'six'].map((name, index) => capturedSource(vault, `2026-01-0${index + 1}-${name}`));
  cli('lint', '--json');
  const lines = cli('lint', '--check').split('\n').filter(line => line.startsWith(`warning ${UNVERIFIED}`));
  assert.deepEqual(lines, [`warning ${UNVERIFIED}  6 sources (${ids.slice(0, 5).join(', ')}): ${EXPLANATION}. To see all, run research-vault lint --check --json --vault '${vault}'`]);
  const { warnings } = JSON.parse(cli('lint', '--check', '--json'));
  assert.deepEqual(warnings.filter(warning => warning.code === UNVERIFIED).map(warning => warning.file), ids.map(id => join(vault, 'sources', `${id}.md`)));
});

test('the grouped lint warning omits a command that cannot be printed as written', t => {
  const { vault, cli } = unverifiedFixture(t, 'test  vault');
  for (const [index, name] of ['one', 'two', 'three', 'four', 'five', 'six'].entries()) capturedSource(vault, `2026-01-0${index + 1}-${name}`);
  cli('lint', '--json');
  const [line] = cli('lint', '--check').split('\n').filter(text => text.startsWith(`warning ${UNVERIFIED}`));
  assert.ok(line.endsWith('To see all, run lint --check --json on this vault'), line);
});

test('warns on note/synthesis without a one-line summary', () => {
  const { warnings } = lintVault(WARN, REPO_ROOT);
  const codes = warnings.map(w => w.code);
  assert.ok(codes.includes('WARN_MISSING_SUMMARY'), 'expected WARN_MISSING_SUMMARY: ' + codes.join(','));
});

test('lint counts a note summary with an uncoercible map as present', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'note', '2026-03-01-unreadable-summary', { summary: { toString: 1 } });
  const file = join(dir, 'notes', `${id}.md`);
  const { violations, warnings } = lintVault(dir, REPO_ROOT);
  assert.deepEqual(violations.filter(v => v.file === file && (v.code === 'PARSE' || v.code === 'FIELD_SHAPE')), []);
  assert.deepEqual(warnings.filter(w => w.file === file && w.code === 'WARN_MISSING_SUMMARY'), []);
});

for (const [description, summary] of [['an empty', ''], ['a whitespace-only', '   '], ['no', undefined]]) {
  test(`lint warns on a note with ${description} summary`, t => {
    const dir = tmpVault();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const id = put(dir, 'note', '2026-03-01-blank-summary', { summary });
    const file = join(dir, 'notes', `${id}.md`);
    const { warnings } = lintVault(dir, REPO_ROOT);
    assert.deepEqual(warnings.filter(w => w.file === file && w.code === 'WARN_MISSING_SUMMARY'), [
      { file, code: 'WARN_MISSING_SUMMARY', msg: 'no summary: one-line claim; add it so search/advise/export can use the entry without a body read' },
    ]);
  });
}

test('warns on an answered question with no answer_summary (silently exports nothing)', () => {
  const { warnings, violations } = lintVault(WARN, REPO_ROOT);
  assert.equal(violations.length, 0, 'fixture should be lint-clean: ' + JSON.stringify(violations));
  const flagged = warnings.filter(w => w.code === 'WARN_ANSWERED_NO_SUMMARY').map(w => w.file);
  assert.equal(flagged.length, 1, 'exactly one answered-no-summary warning: ' + JSON.stringify(warnings));
  assert.ok(flagged[0].includes('2026-03-01-answered-no-summary'), 'warning is on the answered question');
});

test('lint counts an answered question answer_summary with an uncoercible map as present', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'question', '2026-03-01-unreadable-answer', {
    question: 'What changed?', state: 'answered', answer_summary: { toString: 1 },
  });
  const file = join(dir, 'questions', `${id}.md`);
  const { violations, warnings } = lintVault(dir, REPO_ROOT);
  assert.deepEqual(violations.filter(v => v.file === file && (v.code === 'PARSE' || v.code === 'FIELD_SHAPE')), []);
  assert.deepEqual(warnings.filter(w => w.file === file && w.code === 'WARN_ANSWERED_NO_SUMMARY'), []);
});

test('lint flags mojibake (runtime fixture, never committed)', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  mkdirSync(join(dir, 'sources'), { recursive: true });
  // Build the mojibake sequence from \u escapes so this SOURCE file stays mojibake-free.
  const moji = 'em dash mojibake: \u00C3\u00A2\u00E2\u201A\u00AC here';
  const entry = `---\ntitle: m\ntype: source\ncreated: 2026-01-01\ndomain: [meta]\nstage: raw\ntopics: []\nstatus: active\nrelated: []\nvolatility: slow\nverifications: []\nsource_type: article\nsource_url: https://e.com\n---\n${moji}\n`;
  writeFileSync(join(dir, 'sources', '2026-01-01-m.md'), entry, 'utf8');
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.ok(violations.map(v => v.code).includes('ENCODING_MOJIBAKE'));
});

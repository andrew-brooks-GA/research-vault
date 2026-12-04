import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, put, tmpVault } from './helpers.mjs';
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

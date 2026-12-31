import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lintVault, fixVault, lintAndRebuild } from '../bin/lib/lintrules.ts';
import { writeEntry } from '../bin/lib/fsutil.ts';
import { loadSchema, fieldOrder } from '../bin/lib/schema.ts';
import { CONTROLLED_FIELDS, VERIFICATION_CONTROLLED_FIELDS } from '../bin/lib/validate.ts';
import { writeBlocklist } from './blocklist.test.mjs';
import { BLOCKLIST } from '../bin/lib/blocklist.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { REPO_ROOT, tmpVault, put, testEnv, vaultSnapshot, lintAndReport, editStored } from './helpers.mjs';
import { run } from '../bin/commands/lint.ts';
import { takeWriterLock, tryWriterLock } from '../bin/lib/writer-lock.ts';
import { readEntry } from '../bin/lib/fsutil.ts';

const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
const badId = '2026-01-01-bad';
function damagedVault(t, extra = {}) {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-good', { source_type: 'article', source_url: 'https://example.org/good' });
  put(vault, 'source', badId, { source_type: 'article', source_url: 'https://example.org/bad', ...extra });
  const path = join(vault, 'sources', `${badId}.md`);
  return { vault, path };
}
function childDiagnostic({ status, signal, stderr }) {
  return `status=${status}, signal=${signal}, stderr=${stderr}`;
}
function invoke(vault, args, cwd = vault) {
  const r = spawnSync(process.execPath, [cli, ...args, '--vault', vault], { cwd, env: testEnv(), encoding: 'utf8', timeout: 15000 });
  if (r.error) assert.fail(`${r.error.message}\n${childDiagnostic(r)}`);
  return r;
}
const readers = [
  ['capture', '--type', 'source', '--title', 'New', '--source-type', 'article', '--url', 'https://example.org/new'],
  ['check', 'sources/2026-01-01-good.md'],
  ['verify', '--id', badId, '--method', 'human-spot-check', '--result', 'confirmed'],
  ['compile'], ['export'],
];
for (const args of [...readers.slice(0, 2), ['lint', '--check']]) {
  test(`bad-entry parse failure names the path: ${args[0]}`, t => {
    const { vault, path } = damagedVault(t);
    writeFileSync(path, 'not frontmatter\n');
    const before = readFileSync(path);
    const r = invoke(vault, args);
    assert.notEqual(r.status, 0);
    assert.ok((r.stdout + r.stderr).includes(`sources/${badId}.md`));
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(join(vault, 'sources')).sort(), [`${badId}.md`, '2026-01-01-good.md']);
    assert.equal(existsSync(join(vault, '.vault-manifest.json')), false);
  });
}
for (const flags of [[], ['--check']]) {
  test(`bad-entry lint ${flags.join(' ')} prints PARSE and preserves manifest bytes`, t => {
    const { vault, path } = damagedVault(t);
    writeFileSync(path, 'not frontmatter\n');
    const manifest = join(vault, '.vault-manifest.json');
    const bytes = '{"sentinel":true}\n';
    writeFileSync(manifest, bytes);
    const r = invoke(vault, ['lint', ...flags]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /PARSE.*sources\/2026-01-01-bad\.md/);
    assert.equal(readFileSync(manifest, 'utf8'), bytes);
  });
}
for (const [field, value] of Object.entries({ verifications: 'nope', topics: 7, related: 5, subject: 'nope', domain: 7, sources: 7, contributing_ids: 7, contributing: 7, attachments: 7 })) {
  test(`bad-entry ${field} shape is a finding and stops consumers before output or writes`, t => {
    const { vault, path } = damagedVault(t, { [field]: value });
    const before = readFileSync(path);
    const lint = invoke(vault, ['lint']);
    assert.equal(lint.status, 1);
    assert.match(lint.stdout, new RegExp(`FIELD_SHAPE.*sources/${badId}\\.md.*${field}`));
    for (const args of readers) {
      const r = invoke(vault, args);
      assert.equal(r.status, args[0] === 'export' ? 1 : 2, args[0]);
      assert.doesNotMatch(r.stderr, /is not a function|Cannot read properties/);
      assert.ok(r.stderr.includes(`${badId}.md`) && r.stderr.includes(field), `${args[0]}: ${r.stderr}`);
      assert.equal(r.stdout, '', args[0]);
    }
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(join(vault, 'sources')).sort(), [`${badId}.md`, '2026-01-01-good.md']);
    assert.equal(existsSync(join(vault, '.vault-manifest.json')), false);
    assert.equal(existsSync(join(vault, '_index')), false);
  });
}
test('bad-entry CRLF is searchable, linted, and fixed to LF', t => {
  const { vault, path } = damagedVault(t);
  writeFileSync(path, readFileSync(path, 'utf8').replace(/\n/g, '\r\n'));
  assert.equal(readEntry(path).hasCrlf, true);
  assert.equal(invoke(vault, ['search', '--text', 'bad']).status, 0);
  const lint = invoke(vault, ['lint']);
  assert.equal(lint.status, 1);
  assert.match(lint.stdout, /ENCODING_CRLF.*2026-01-01-bad/);
  assert.equal(invoke(vault, ['lint', '--fix']).status, 0);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /\r/);
});
test('bad-entry writeEntry normalizes CRLF throughout', t => {
  const { path } = damagedVault(t);
  const lf = readFileSync(path, 'utf8');
  writeFileSync(path, lf.replace(/\n/g, '\r\n'));
  const entry = readEntry(path);
  writeEntry(path, entry.data, entry.body);
  assert.equal(readFileSync(path, 'utf8'), lf);
});
test('bad-entry parse errors escape path controls', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const path = join(vault, 'bad\nname.md');
  writeFileSync(path, 'broken');
  assert.throws(() => readEntry(path), e => e.code === 'ENTRY_PARSE' && e.message.includes('bad\\u000aname.md') && !e.message.includes('\n'));
});
test('bad-entry read errors retain filesystem codes and escape path controls', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const path = join(vault, 'missing\nname.md');
  assert.throws(() => readEntry(path), e => e.code === 'ENOENT' && e.entryCode === 'ENTRY_READ' && !e.message.includes('\n'));
});

const GOOD = fileURLToPath(new URL('./fixtures/vault', import.meta.url));
const BAD = fileURLToPath(new URL('./fixtures/bad', import.meta.url));

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-lint-')), 'v');
  cpSync(GOOD, dir, { recursive: true });
  return dir;
}

// Hand-write an entry directly to disk (mimicking a non-tooling writer that bypasses
// fail-fast capture) so the detective floor can be exercised on bad enum values.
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

test('clean fixture vault passes', () => {
  const { violations } = lintVault(GOOD, REPO_ROOT);
  assert.equal(violations.length, 0);
});

test('lintVault reports an unreadable domain item and leaves the ordinary entry clean', t => {
  const { vault, path } = damagedVault(t);
  const raw = readFileSync(path, 'utf8').replace(/^domain:.*$/m, 'domain:\n  - toString: 1');
  writeFileSync(path, raw);
  const { violations, warnings } = lintVault(vault, REPO_ROOT);
  assert.deepEqual(violations, [{ file: path, code: 'ENUM_DOMAIN', msg: 'unknown domain: (unreadable value)' }]);
  assert.deepEqual(warnings, []);
});

test('lintVault reports only the folder mismatch for an unreadable type', t => {
  const { vault, path } = damagedVault(t, { type: { toString: 1 }, source_type: undefined });
  const { violations, warnings } = lintVault(vault, REPO_ROOT);
  assert.deepEqual(violations, [{ file: path, code: 'TYPE_FOLDER', msg: 'type (unreadable value) in folder sources' }]);
  assert.deepEqual(warnings, []);
});

test('lint reports TOPIC_SHAPE for a topic map and still checks neighboring aliases', t => {
  const { vault, path } = damagedVault(t, { topics: [{ toString: 1 }, 'tdd'] });
  const { violations, warnings } = lintVault(vault, REPO_ROOT);
  assert.deepEqual(violations, [{
    file: path, code: 'TOPIC_SHAPE', msg: 'a topic must be text; put quotes around a topic that holds a colon',
  }]);
  assert.deepEqual(warnings, [
    { file: path, code: 'WARN_TOPIC_ALIAS', msg: "topic 'tdd' should be normalized to 'test-driven-development'" },
  ]);
});

test('detects stored derived field, bad stage, dangling ref', () => {
  const { violations } = lintVault(BAD, REPO_ROOT);
  const codes = violations.map(v => v.code);
  assert.ok(codes.includes('STORED_DERIVED'));
  assert.ok(codes.includes('STAGE_FOLDER'));
  assert.ok(codes.includes('DANGLING_REF'));
});

// A valid verification record with one subfield overridable to a bogus value. handWrite
// supplies its own default verifications, so verification-field probes override it here.
function verifications(badField) {
  const base = { date: '2026-01-01', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' };
  return [{ ...base, ...(badField ? { [badField]: 'definitely-not-valid' } : {}) }];
}

// One place mapping each controlled field to: the lint code lintVault must emit for a bogus
// value, plus a probe (folder/type + the surrounding fields needed so the entry is otherwise
// valid). Each probe is valid EXCEPT the targeted field, so the ONLY violation that can
// satisfy the assertion is that field's own ENUM_* check firing in lintVault.
//   field name -> { code, folder, type, extra }
// `extra` carries the bogus value for the field plus any required-by-type companions.
const PROBES = {
  // top-level CONTROLLED_FIELDS
  domain:          { code: 'ENUM_DOMAIN',          folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', domain: ['not-a-real-domain'] } },
  volatility:      { code: 'ENUM_VOLATILITY',      folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', volatility: 'not-a-real-volatility' } },
  status:          { code: 'ENUM_STATUS',          folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', status: 'not-a-real-status' } },
  confidence:      { code: 'ENUM_CONFIDENCE',      folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'certain' } },
  outcome:         { code: 'ENUM_OUTCOME',         folder: 'experiments', type: 'experiment', extra: { provider: 'anthropic', model_id: 'm', date_run: '2026-01-01', task: 't', outcome: 'amazing' } },
  state:           { code: 'ENUM_QUESTION_STATE',  folder: 'questions',   type: 'question',   extra: { question: 'q', state: 'resolved-ish' } },
  synthesis_basis: { code: 'ENUM_SYNTHESIS_BASIS', folder: 'synthesis',   type: 'synthesis',  extra: { contributing_ids: ['2026-01-01-a'], synthesis_basis: 'made-up-basis' } },
  authority_tier:  { code: 'ENUM_AUTHORITY_TIER',  folder: 'sources',     type: 'source',     extra: { source_type: 'docs', source_url: 'https://x', authority_tier: 'made-up-tier' } },
  authority_basis: { code: 'ENUM_AUTHORITY_BASIS', folder: 'sources',     type: 'source',     extra: { source_type: 'docs', source_url: 'https://x', authority_basis: 'made-up-basis' } },
  // VERIFICATION_CONTROLLED_FIELDS — bogus value lives in the verifications[] subrecord
  method:          { code: 'ENUM_METHOD',          folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', verifications: verifications('method') } },
  result:          { code: 'ENUM_RESULT',          folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', verifications: verifications('result') } },
  by_type:         { code: 'ENUM_BY_TYPE',         folder: 'notes',       type: 'note',       extra: { sources: ['2026-01-01-a'], confidence: 'high', verifications: verifications('by_type') } },
};

test('no silent enum gaps: every fail-fast controlled field is actually enforced by lintVault', () => {
  // Step 12 / detective floor: bind the coverage matrix to EXECUTABLE lint behavior. Drive
  // the field list from the SAME maps the fail-fast validator uses, so the test's coverage
  // and the validator's coverage cannot diverge. For every controlled field we hand-write an
  // otherwise-valid entry carrying a bogus value for that one field and assert lintVault
  // actually emits the expected ENUM_* code. If a field is controlled but lintVault does not
  // flag a bad value for it, this test FAILS — closing the "forgot the lint check" gap.
  const controlledFields = [
    ...Object.keys(CONTROLLED_FIELDS),
    ...Object.keys(VERIFICATION_CONTROLLED_FIELDS),
  ];

  // Coverage guard: every controlled field must have a probe defined above. If someone adds
  // a field to CONTROLLED_FIELDS without a probe here, fail loudly rather than silently skip.
  for (const field of controlledFields) {
    assert.ok(PROBES[field], `no lint-coverage probe defined for controlled field: ${field}`);
  }

  for (const field of controlledFields) {
    const { code, folder, type, extra } = PROBES[field];
    const dir = freshVault();
    handWrite(dir, folder, type, `2026-01-01-bad-${field}`, extra);
    const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
    assert.ok(
      codes.includes(code),
      `controlled field '${field}' bad value must emit ${code}; lintVault emitted: ${codes.join(',') || '(none)'}`,
    );
  }
});

test('lint validates confidence / outcome / question state / verification by_type enums', () => {
  const dir = freshVault();
  handWrite(dir, 'notes', 'note', '2026-01-01-bad-conf', { sources: ['2026-01-01-a'], confidence: 'certain' });
  handWrite(dir, 'experiments', 'experiment', '2026-01-01-bad-out', { provider: 'anthropic', model_id: 'm', date_run: '2026-01-01', task: 't', outcome: 'amazing' });
  handWrite(dir, 'questions', 'question', '2026-01-01-bad-state', { question: 'q', state: 'resolved-ish' });
  handWrite(dir, 'notes', 'note', '2026-01-01-bad-bytype', {
    sources: ['2026-01-01-a'], confidence: 'high',
    verifications: [{ date: '2026-01-01', by_type: 'robot', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
  });
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('ENUM_CONFIDENCE'), 'expected ENUM_CONFIDENCE: ' + codes.join(','));
  assert.ok(codes.includes('ENUM_OUTCOME'), 'expected ENUM_OUTCOME: ' + codes.join(','));
  assert.ok(codes.includes('ENUM_QUESTION_STATE'), 'expected ENUM_QUESTION_STATE: ' + codes.join(','));
  assert.ok(codes.includes('ENUM_BY_TYPE'), 'expected ENUM_BY_TYPE: ' + codes.join(','));
});

// Raw single-folder vault + entry writer for probing codes that live outside the enum matrix:
// parse failures, folder/type mismatch, presence rules, encodings. Bypasses the serializer so
// BOM/CRLF/parse-broken bytes reach lint verbatim.
function rawVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-lint-raw-')), 'v');
  mkdirSync(join(dir, 'sources'), { recursive: true });
  return dir;
}
const VALID_SOURCE = `---\ntitle: R\ntype: source\ncreated: 2026-01-01\ndomain: [meta]\nstage: raw\ntopics: []\nstatus: active\nrelated: []\nvolatility: slow\nverifications: []\nsource_type: article\nsource_url: https://e.com/r\n---\n# R\n`;

test('lint emits PARSE for an entry with no frontmatter', () => {
  const dir = rawVault();
  writeFileSync(join(dir, 'sources', '2026-01-01-noyaml.md'), '# just a body, no frontmatter\n', 'utf8');
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('PARSE'), 'expected PARSE: ' + codes.join(','));
});

test('lint emits TYPE_FOLDER when an entry type does not match its folder', () => {
  const dir = freshVault();
  handWrite(dir, 'notes', 'source', '2026-01-01-mistyped', { source_type: 'docs', source_url: 'https://x' });
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('TYPE_FOLDER'), 'expected TYPE_FOLDER: ' + codes.join(','));
});

test('lint emits MISSING_REQUIRED for an absent AND an empty required field', () => {
  const dir = freshVault();
  // Absent: a snippet with no `tested`. Empty: a note with sources: [] (present but empty).
  handWrite(dir, 'snippets', 'snippet', '2026-01-01-nofield', { language: 'js' });
  handWrite(dir, 'notes', 'note', '2026-01-01-emptyarr', { sources: [], confidence: 'high' });
  const files = lintVault(dir, REPO_ROOT).violations.filter(v => v.code === 'MISSING_REQUIRED').map(v => v.file);
  assert.ok(files.some(f => f.includes('2026-01-01-nofield')), 'absent required field must flag MISSING_REQUIRED');
  assert.ok(files.some(f => f.includes('2026-01-01-emptyarr')), 'empty required array must flag MISSING_REQUIRED');
});

test('lint emits SUPERSEDE when status is superseded without superseded_by', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-01-01-gone', { source_type: 'docs', source_url: 'https://x', status: 'superseded' });
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('SUPERSEDE'), 'expected SUPERSEDE: ' + codes.join(','));
});

test('lint accepts a superseded entry with an outdated row and no replacement', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-gone', {
    source_type: 'article', source_url: 'https://example.org/gone', status: 'superseded',
    verifications: [{ date: '2026-01-02', by_type: 'human', by_id: '', method: 'cross-referenced', result: 'outdated', notes: '' }],
  });
  assert.deepEqual(lintVault(dir, REPO_ROOT).violations, []);
});

test('lint emits SUBJECT_SHAPE when subject has no name', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-01-01-nameless', { source_type: 'docs', source_url: 'https://x', subject: { version: '1.0' } });
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('SUBJECT_SHAPE'), 'expected SUBJECT_SHAPE: ' + codes.join(','));
});

test('lint emits URL_INVALID for a non-empty unparsable source_url (and does not crash)', () => {
  const dir = rawVault();
  const bad = VALID_SOURCE.replace('source_url: https://e.com/r', 'source_url: not-a-url');
  writeFileSync(join(dir, 'sources', '2026-01-01-badurl.md'), bad, 'utf8');
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('URL_INVALID'), 'expected URL_INVALID: ' + codes.join(','));
});

test('lint emits FIELD_SHAPE (not per-char enum garbage) for a scalar domain', () => {
  const dir = rawVault();
  const bad = VALID_SOURCE.replace('domain: [meta]', 'domain: security');
  writeFileSync(join(dir, 'sources', '2026-01-01-scalardomain.md'), bad, 'utf8');
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('FIELD_SHAPE'), 'expected FIELD_SHAPE: ' + codes.join(','));
  assert.ok(!codes.includes('ENUM_DOMAIN'), 'a scalar domain must not produce per-char ENUM_DOMAIN: ' + codes.join(','));
});

test('lint emits ENCODING_BOM and ENCODING_CRLF directly (not just via the fix path)', () => {
  const dir = rawVault();
  writeFileSync(join(dir, 'sources', '2026-01-01-bom.md'), String.fromCharCode(0xFEFF) + VALID_SOURCE, 'utf8');
  writeFileSync(join(dir, 'sources', '2026-01-01-crlf.md'), VALID_SOURCE.replace(/\n/g, '\r\n'), 'utf8');
  const codes = lintVault(dir, REPO_ROOT).violations.map(v => v.code);
  assert.ok(codes.includes('ENCODING_BOM'), 'expected ENCODING_BOM: ' + codes.join(','));
  assert.ok(codes.includes('ENCODING_CRLF'), 'expected ENCODING_CRLF: ' + codes.join(','));
});

test('lint --check reports a missing manifest as stale', t => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  rmSync(join(dir, '.vault-manifest.json'), { force: true });
  assert.ok(lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'));
});

test('lint --check reports a manifest that is not JSON as stale', t => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.vault-manifest.json'), 'invalid JSON');
  assert.ok(lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'));
});

test('lint --check flags MANIFEST_STALE when only backlinks go stale (not just entries)', () => {
  const dir = freshVault();
  lintAndReport(dir, { check: false });
  const mfPath = join(dir, '.vault-manifest.json');
  const m = JSON.parse(readFileSync(mfPath, 'utf8'));
  m.backlinks = {};
  writeFileSync(mfPath, JSON.stringify(m, null, 2), 'utf8');
  const res = lintAndReport(dir, { check: true });
  assert.ok(
    res.violations.some(v => v.code === 'MANIFEST_STALE'),
    'a stale backlinks map must make lint --check report MANIFEST_STALE',
  );
});

test('lint --check flags MANIFEST_STALE when only edges go stale', () => {
  const dir = freshVault();
  lintAndReport(dir, { check: false });
  const mfPath = join(dir, '.vault-manifest.json');
  const m = JSON.parse(readFileSync(mfPath, 'utf8'));
  m.edges = m.edges.filter(e => e.rel !== 'related');
  writeFileSync(mfPath, JSON.stringify(m, null, 2), 'utf8');
  assert.ok(lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'));
});

test('lint --check flags MANIFEST_STALE when stored rows lack the spec-08 facet fields (pre-upgrade manifest)', () => {
  const dir = freshVault();
  lintAndReport(dir, { check: false });
  const mfPath = join(dir, '.vault-manifest.json');
  const m = JSON.parse(readFileSync(mfPath, 'utf8'));
  for (const row of m.entries) for (const k of ['stage', 'state', 'confidence', 'outcome', 'authority_tier', 'authority_basis', 'superseded_by']) delete row[k];
  writeFileSync(mfPath, JSON.stringify(m, null, 2), 'utf8');
  assert.ok(lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'), 'old row shape must read as stale');
  lintAndReport(dir, { check: false });
  assert.ok(!lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'), 'rebuild clears it');
});

test('lint --check flags MANIFEST_STALE after an out-of-band entry edit on a populated vault', () => {
  const dir = freshVault();
  // Make the on-disk manifest match reality, then confirm it is clean under --check.
  lintAndReport(dir, { check: false });
  assert.ok(
    !lintAndReport(dir, { check: true }).violations.some(v => v.code === 'MANIFEST_STALE'),
    'a freshly-rebuilt manifest must be clean under --check',
  );

  // Simulate a non-tooling writer editing an entry without rebuilding the manifest.
  const f = join(dir, 'sources', '2026-01-01-a.md');
  const original = readFileSync(f, 'utf8');
  const edited = original.replace(/^title:.*/m, 'title: Edited Out Of Band');
  assert.notEqual(edited, original, 'precondition: the entry had a title line to edit');
  writeFileSync(f, edited, 'utf8');

  const res = lintAndReport(dir, { check: true });
  assert.ok(
    res.violations.some(v => v.code === 'MANIFEST_STALE'),
    'an out-of-band entry edit must make lint --check report MANIFEST_STALE',
  );
});

test('tool-output source without subject.version is a violation; with version passes', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-07-16-probe-noversion', {
    source_type: 'tool-output', source_url: 'cli://vcluster/create-help',
    authority_tier: 'primary', authority_basis: 'tool-output',
  });
  handWrite(dir, 'sources', 'source', '2026-07-16-probe-versioned', {
    source_type: 'tool-output', source_url: 'cli://vcluster/create-help',
    authority_tier: 'primary', authority_basis: 'tool-output',
    subject: { name: 'vcluster', version: '0.26.0' },
  });
  const { violations } = lintVault(dir, REPO_ROOT);
  const hits = violations.filter(v => v.code === 'TOOL_OUTPUT_VERSION');
  assert.equal(hits.length, 1);
  assert.match(hits[0].file, /probe-noversion/);
});

test('lint reports TOOL_OUTPUT_VERSION for a tool-output source with a named subject missing its version', t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'source', '2026-07-16-probe-named-subject', {
    source_type: 'tool-output', source_url: 'cli://vcluster/create-help',
    authority_tier: 'primary', authority_basis: 'tool-output',
    subject: { name: 'vcluster' },
  });
  const file = join(dir, 'sources', `${id}.md`);
  const { violations } = lintVault(dir, REPO_ROOT);
  assert.deepEqual(violations.filter(v => v.file === file && v.code === 'TOOL_OUTPUT_VERSION'), [
    { file, code: 'TOOL_OUTPUT_VERSION', msg: 'authority_basis tool-output requires subject.version (the probed tool version)' },
  ]);
});

test('intended_targets is documentation only: a note whose sources names a question lints clean', () => {
  const dir = freshVault();
  handWrite(dir, 'questions', 'question', '2026-01-02-q', { question: 'q?', state: 'open' });
  handWrite(dir, 'notes', 'note', '2026-01-03-n', { sources: ['2026-01-02-q'], confidence: 'medium' });
  assert.deepEqual(lintVault(dir, REPO_ROOT).violations, []);
});

test('lint warns WARN_SOURCE_BLOCKED on a source matching the blocklist and reports a list that does not parse as BLOCKLIST_INVALID (spec 32 D2)', () => {
  const dir = freshVault();
  writeBlocklist(dir);
  handWrite(dir, 'sources', 'source', '2026-01-01-spam', { source_type: 'article', source_url: 'https://spam.example.com/a' });
  const r = lintVault(dir, REPO_ROOT);
  assert.equal(r.violations.length, 0);
  const w = r.warnings.filter(x => x.code === 'WARN_SOURCE_BLOCKED');
  assert.equal(w.length, 1);
  assert.match(w[0].msg, /content farm/);
  writeFileSync(join(dir, BLOCKLIST), '{}', 'utf8');
  const bad = lintVault(dir, REPO_ROOT);
  assert.equal(bad.violations.filter(x => x.code === 'BLOCKLIST_INVALID').length, 1);
});

// Round-two regressions: every subprocess uses the temporary vault and testEnv home.
for (const mode of ['verification', 'quotes', 'answer', 'fill']) {
  test('bad-entry refuses ' + mode + ' before changing a good entry', t => {
    const { vault, path } = damagedVault(t);
    const good = '2026-01-01-good';
    const question = '2026-01-01-question';
    const prose = 'This sentence provides enough stored source text for a quote check. '.repeat(6);
    put(vault, 'source', good, { source_type: 'article', source_url: 'https://example.org/good' }, mode === 'fill' ? '# Stub\n' : '# Good\n\n' + prose);
    put(vault, 'question', question, { question: 'Why?', state: 'open' });
    const quotes = join(vault, 'quotes.json');
    const content = join(vault, 'content.txt');
    writeFileSync(quotes, JSON.stringify(['This sentence provides enough stored source text for a quote check.']));
    writeFileSync(content, prose);
    const args = {
      verification: ['verify', '--id', good, '--method', 'human-spot-check', '--result', 'confirmed'],
      quotes: ['verify', '--id', good, '--quotes', quotes],
      answer: ['verify', '--id', question, '--answered-by', good],
      fill: ['capture', '--fill', good, '--content-file', content, '--ack-data-egress'],
    }[mode];
    const manifest = join(vault, '.vault-manifest.json');
    writeFileSync(manifest, '{"sentinel":true}\n');
    mkdirSync(join(vault, '.capture-operations'));
    for (const bad of ['not frontmatter\n', '---\nverifications: nope\n---\n']) {
      writeFileSync(path, bad);
      const before = vaultSnapshot(vault);
      const r = invoke(vault, args);
      assert.equal(r.status, 2);
      assert.ok(r.stderr.includes('sources/' + badId + '.md'), r.stderr);
      assert.deepEqual(vaultSnapshot(vault), before, 'entry and manifest bytes and all folder names must stay unchanged');
    }
  });
}

test('search text accepts non-string titles and scalar summaries', t => {
  const { vault, path } = damagedVault(t);
  for (const title of [2024, true, ['a']]) {
    put(vault, 'source', badId, { title, summary: 42, topics: [2024, true], source_type: 'article', source_url: 'https://example.org/bad' });
    for (const text of [String(title), '42']) {
      const r = invoke(vault, ['search', '--text', text, '--json']);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(JSON.parse(r.stdout).some(e => e.id === badId));
    }
  }
});

function vaultWithTitle(t, title) {
  const { vault, path } = damagedVault(t);
  writeFileSync(path, readFileSync(path, 'utf8').replace(/^title: .*$/m, () => title));
  return vault;
}
const titleFinding = /^TITLE_SHAPE {2}.*sources\/2026-01-01-bad\.md: title must be one value, not a list or a map; put quotes around a title that starts with \[ and ends with \]$/;
for (const flags of [[], ['--check']]) {
  test(`${['lint', ...flags].join(' ')} reports a list-valued title when the stored manifest is current`, t => {
    const vault = vaultWithTitle(t, 'title: [bad, shape]');
    lintAndReport(vault);
    const result = invoke(vault, ['lint', ...flags]);
    assert.equal(result.status, 1, childDiagnostic(result));
    assert.match(result.stdout.trimEnd(), titleFinding);
  });
}
test('lint --fix --check compares while it holds the lock', { timeout: 20_000 }, t => {
  const { vault } = damagedVault(t);
  lintAndReport(vault);
  const manifest = join(vault, '.vault-manifest.json');
  const lock = join(vault, '.capture-operations', 'writer.lock');
  const preload = `import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file === ${JSON.stringify(manifest)}) process.stderr.write('manifest read, lock present: ' + fs.existsSync(${JSON.stringify(lock)}) + '\\n');
      return read(file, ...args);
    };
    syncBuiltinESMExports();`;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    cli, 'lint', '--fix', '--check', '--vault', vault], { cwd: vault, env: testEnv(), encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, childDiagnostic(result));
  assert.equal(result.error, undefined, `${childDiagnostic(result)}, error=${result.error}`);
  assert.equal(result.stderr, 'manifest read, lock present: true\n');
});

for (const flags of [[], ['--check']]) {
  test(`${['lint', ...flags].join(' ')} reports a title finding beside a manifest failure`, t => {
    const vault = vaultWithTitle(t, 'title: [bad, shape]');
    mkdirSync(join(vault, '.vault-manifest.json'));
    if (flags.length === 0) mkdirSync(join(vault, '.capture-operations'));
    const before = vaultSnapshot(vault);
    const result = invoke(vault, ['lint', ...flags, '--json']);
    assert.equal(result.status, 2, childDiagnostic(result));
    assert.match(result.stderr, /EISDIR/);
    assert.deepEqual(JSON.parse(result.stdout).violations.map(({ code }) => code), ['TITLE_SHAPE']);
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}
test('lint rebuild keeps the first manifest collector error beside findings', t => {
  const vault = vaultWithTitle(t, 'title: [bad, shape]');
  const lock = tryWriterLock(vault, 'test-lint', new Date());
  assert.ok('held' in lock);
  const first = new Error('first collector error');
  const original = globalThis.structuredClone;
  t.mock.method(globalThis, 'structuredClone', value => {
    if (value?.id === badId) throw first;
    if (value?.id === '2026-01-01-good') throw new Error('later collector error');
    return original(value);
  });
  try {
    const failures = [];
    const findings = lintAndRebuild(lock.held, { onManifestFailure: error => failures.push(error) });
    assert.deepEqual(findings.violations.map(({ code }) => code), ['TITLE_SHAPE']);
    assert.deepEqual(failures, [first]);
    assert.equal(existsSync(join(vault, '.vault-manifest.json')), false);
    assert.throws(() => lintAndRebuild(lock.held), error => error === first);
  } finally { lock.release(); }
});

test('lint --fix discards a reading when inspecting an unchanged entry throws', t => {
  const { vault } = damagedVault(t);
  put(vault, 'note', '2026-01-02-no-summary', { sources: [badId], confidence: 'medium' });
  const lock = tryWriterLock(vault, 'test-lint', new Date());
  assert.ok('held' in lock);
  const original = globalThis.structuredClone;
  let threw = false;
  t.mock.method(globalThis, 'structuredClone', value => {
    if (!threw && typeof value === 'string' && value.startsWith('no summary:')) {
      threw = true;
      throw new Error('injected inspection failure');
    }
    return original(value);
  });
  try {
    const { fixed, reading } = fixVault(lock.held, REPO_ROOT);
    assert.equal(fixed, 0);
    assert.ok(threw, 'the fix pass must have inspected the note');
    assert.equal(reading, undefined);
    assert.deepEqual(lintAndRebuild(lock.held, { reading }).warnings.map(({ code }) => code), ['WARN_MISSING_SUMMARY']);
  } finally { lock.release(); }
});
test('lint reports a title that is a map', t => {
  const result = invoke(vaultWithTitle(t, 'title:\n  part: bad'), ['lint']);
  assert.equal(result.status, 1, childDiagnostic(result));
  assert.match(result.stdout.trimEnd(), titleFinding);
});
test('lint accepts a title that the parser reads as a number', t => {
  const result = invoke(vaultWithTitle(t, 'title: 1984'), ['lint']);
  assert.equal(result.status, 0, childDiagnostic(result));
  assert.equal(result.stdout, 'lint: clean\n');
});
test('lint rebuilds the manifest of a vault with a list-valued title', t => {
  const vault = vaultWithTitle(t, 'title: [bad, shape]');
  const result = invoke(vault, ['lint']);
  assert.equal(result.status, 1, childDiagnostic(result));
  const { entries } = JSON.parse(readFileSync(join(vault, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual(entries.map(({ id, title }) => ({ id, title })), [
    { id: badId, title: ['bad', 'shape'] },
    { id: '2026-01-01-good', title: '2026-01-01-good' },
  ]);
});
test('lint --fix reports a list-valued title and keeps the list', t => {
  const vault = vaultWithTitle(t, 'title: [bad, shape]');
  const result = invoke(vault, ['lint', '--fix']);
  assert.equal(result.status, 1, childDiagnostic(result));
  assert.match(result.stdout.trimEnd().split('\n').at(-1), titleFinding);
  assert.deepEqual(readEntry(join(vault, 'sources', `${badId}.md`)).data.title, ['bad', 'shape']);
});

test('lint fix repairs other fields on malformed shapes and retains their types for warnings', t => {
  const { vault, path } = damagedVault(t, { topics: 7, title: "'Wrapped'" });
  put(vault, 'synthesis', '2026-01-02-rollup', { contributing_ids: [badId] });
  const r = invoke(vault, ['lint', '--fix']);
  assert.equal(r.status, 1);
  assert.equal(readEntry(path, { validateShapes: false }).data.title, 'Wrapped');
  assert.match(r.stdout, /WARN_SYNTHESIS_NO_NOTE_COVERAGE/);
  assert.match(r.stdout, /FIELD_SHAPE/);
});

test('lint parse diagnostic prints the entry path once', t => {
  const { vault, path } = damagedVault(t);
  writeFileSync(path, 'broken\n');
  const r = invoke(vault, ['lint', '--check']);
  assert.equal(r.status, 1);
  const line = r.stdout.split('\n').find(l => l.startsWith('PARSE'));
  assert.equal(line.split(badId + '.md').length - 1, 1, line);
});

for (const [description, control, shown] of [
  ['a line feed', '\n', ' '],
  ['a carriage return', '\r', ' '],
  ['a Unicode line separator', '\u2028', ' '],
  ['a right-to-left override', '\u202e', ''],
]) {
  test('lint screens ' + description + ' in finding and warning paths and keeps it in JSON', t => {
    const vault = tmpVault();
    t.after(() => rmSync(vault, { recursive: true, force: true }));
    const id = '2026-01-01-bad' + control + 'PARSE  forged';
    put(vault, 'source', id, { title: 'Example', source_type: 'docs', source_url: 'broken', volatility: 'fast' });
    const file = join(vault, 'sources', id + '.md');
    const display = join(vault, 'sources', '2026-01-01-bad' + shown + 'PARSE forged.md');
    const output = invoke(vault, ['lint']);
    const report = JSON.parse(invoke(vault, ['lint', '--json']).stdout);
    assert.equal(output.status, 1);
    assert.equal(output.stdout, 'URL_INVALID  ' + display + ': source_url is not a valid URL: broken\n' +
      'warning WARN_MISSING_VERSION  ' + display + ': fast docs source without subject.version\n');
    assert.equal(output.stdout.split('\n').length - 1, report.violations.length + report.warnings.length);
    assert.deepEqual(report.violations.map(v => v.file), [file]);
    assert.deepEqual(report.warnings.map(w => w.file), [file]);
  });
}

test('lint names a blocklist that is not JSON with a fixed message and quotes none of it', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const file = join(vault, BLOCKLIST);
  mkdirSync(join(vault, 'meta'));
  writeFileSync(file, '[\nNOPE\n]');
  const output = invoke(vault, ['lint']);
  const report = JSON.parse(invoke(vault, ['lint', '--json']).stdout);
  assert.equal(output.status, 1);
  assert.equal(output.stdout, 'BLOCKLIST_INVALID  ' + file +
    ': invalid meta/source-blocklist.json: not valid JSON\n');
  assert.equal(report.violations[0].msg, 'invalid meta/source-blocklist.json: not valid JSON');
  assert.equal(output.stdout.split('\n').length - 1, report.violations.length + report.warnings.length);
});

test('lint prints the full screened warning message when it exceeds 300 characters', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const url = 'https://example.org/' + 'x'.repeat(270);
  const id = put(vault, 'source', '2026-01-01-blocked', { source_type: 'article', source_url: url });
  const file = join(vault, 'sources', id + '.md');
  writeBlocklist(vault, [{ pattern: url, scope: 'url', reason: '\u202e' }]);
  const output = invoke(vault, ['lint']);
  assert.equal(output.status, 0);
  assert.equal(output.stdout, 'lint: clean\nwarning WARN_SOURCE_BLOCKED  ' + file +
    ': source_url matches the blocklist: ' + url + ' (url):\n');
});

test('lint prints the full warning path when it exceeds 300 code points', t => {
  const root = tmpVault();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'a'.repeat(150), 'b'.repeat(150));
  const id = put(vault, 'source', '2026-01-01-docs', { source_type: 'docs', source_url: 'https://example.org/docs', volatility: 'fast' });
  const file = join(vault, 'sources', id + '.md');
  assert.equal(invoke(vault, ['lint']).stdout, 'lint: clean\nwarning WARN_MISSING_VERSION  ' + file +
    ': fast docs source without subject.version\n');
});

test('lint caps the displayed warning message at 4096 code points and keeps it whole in JSON', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const key = 'x'.repeat(4000);
  const value = "'\u{1f600}" + 'y'.repeat(220) + "'";
  const id = put(vault, 'source', '2026-01-01-quoted', { source_type: 'article', source_url: 'https://example.org/quoted', [key]: value });
  const file = join(vault, 'sources', id + '.md');
  const prefix = 'warning WARN_QUOTE_ARTIFACT  ' + file + ': ';
  const line = invoke(vault, ['lint']).stdout.split('\n').find(line => line.startsWith(prefix));
  assert.ok(line);
  const message = [...line.slice(prefix.length)];
  assert.equal(message.length, 4096);
  assert.equal(message.at(-1), '\u2026');
  const report = JSON.parse(invoke(vault, ['lint', '--json']).stdout);
  assert.equal(report.warnings.find(w => w.code === 'WARN_QUOTE_ARTIFACT')?.msg,
    key + ' value is itself wrapped in quotes (' + value + '); run lint --fix to unwrap');
});

test('lint prints an ordinary finding byte for byte even when its path exceeds 300 characters', t => {
  const root = tmpVault();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'a'.repeat(150), 'b'.repeat(150));
  const file = join(vault, 'sources', 'broken.md');
  mkdirSync(join(vault, 'sources'), { recursive: true });
  writeFileSync(file, 'broken\n');
  assert.equal(invoke(vault, ['lint']).stdout, 'PARSE  ' + file + ': missing or malformed frontmatter\n');
});

test('lint caps the displayed finding path at 4096 code points', t => {
  const root = realpathSync.native(tmpVault());
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let vault = join(root, '\u{1f600}');
  mkdirSync(vault);
  // Leave room for the walk's longest type folder. On systems with a shorter path limit,
  // use the deepest reachable vault and still check that its displayed path is complete.
  for (let width = 200; width > 0 && [...vault].length < 3870;) {
    const next = join(vault, 'd'.repeat(Math.min(width, 3870 - [...vault].length - 1)));
    if (next === vault) break;
    try {
      mkdirSync(join(next, 'experiments'), { recursive: true });
      vault = next;
    } catch (error) {
      if (error.code !== 'ENAMETOOLONG') throw error;
      width = Math.floor(width / 2);
    }
  }
  const folder = join(vault, 'sources');
  mkdirSync(folder);
  const name = 'x'.repeat(230) + '.md';
  const file = join(folder, name);
  const cwd = process.cwd();
  // The walk can list a name even if the absolute filename exceeds the OS lookup limit.
  const inFolder = action => {
    process.chdir(folder);
    try { action(); } finally { process.chdir(cwd); }
  };
  inFolder(() => writeFileSync(name, 'broken\n'));
  try {
    // Check mode exercises the same renderers without needing room for writer lock files.
    const output = invoke(vault, ['lint', '--check'], root);
    const json = invoke(vault, ['lint', '--check', '--json'], root);
    assert.equal(json.status, 1, childDiagnostic(json));
    assert.equal(json.signal, null, childDiagnostic(json));
    let report;
    assert.doesNotThrow(() => { report = JSON.parse(json.stdout); }, childDiagnostic(json));
    const chars = [...file];
    const display = chars.length > 4096 ? chars.slice(0, 4095).join('') + '\u2026' : file;
    assert.equal(output.status, 1, childDiagnostic(output));
    assert.equal(output.signal, null, childDiagnostic(output));
    assert.ok(output.stdout.startsWith('PARSE  ' + display + ': '), childDiagnostic(output));
    assert.deepEqual(report.violations.map(v => v.file), [file]);
  } finally {
    inFolder(() => rmSync(name));
  }
});

test('lint caps the displayed finding message at 4096 code points', t => {
  const { vault, path } = damagedVault(t);
  const prefix = 'unparseable frontmatter line: ';
  const shown = 'x'.repeat(4094 - prefix.length) + '\u{1f600}';
  writeFileSync(path, '---\n' + shown + 'xy\n---\n');
  assert.equal(invoke(vault, ['lint']).stdout, 'PARSE  ' + path + ': ' + prefix + shown + '\u2026\n');
});

test('entry directory is reported by lint and skipped by fix without writes', t => {
  const { vault, path } = damagedVault(t);
  rmSync(path);
  mkdirSync(path);
  const goodPath = join(vault, 'sources', '2026-01-01-good.md');
  const before = readFileSync(goodPath);
  const manifest = join(vault, '.vault-manifest.json');
  writeFileSync(manifest, '{"sentinel":true}\n');
  for (const args of [['lint', '--fix'], ['lint', '--check'], ['search']]) {
    const r = invoke(vault, args);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /EISDIR/);
    assert.ok((r.stdout + r.stderr).includes('sources/' + badId + '.md'));
    if (args[0] === 'lint') assert.match(r.stdout, /PARSE/);
    assert.deepEqual(readFileSync(goodPath), before);
    assert.equal(readFileSync(manifest, 'utf8'), '{"sentinel":true}\n');
    assert.deepEqual(readdirSync(join(vault, 'sources')).sort(), [badId + '.md', '2026-01-01-good.md']);
    assert.deepEqual(readdirSync(path), []);
  }
});

test('batch scalar options are written as CLI strings', async t => {
  for (const flags of [[], ['--operation-id', 'scalar-plan']]) await t.test(flags.length ? 'capture-operation' : 'batch', t => {
  const { vault } = damagedVault(t);
  const plan = join(vault, 'plan.json');
  writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Numeric plan', url: 'https://example.org/numeric', subjectName: 'Tool', subjectVersion: 26, byId: 7, summary: 42 }]));
  const r = invoke(vault, ['capture', '--batch', plan, '--json', ...flags]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const name = readdirSync(join(vault, 'sources')).find(n => n.endsWith('-numeric-plan.md'));
  const path = join(vault, 'sources', name);
  const data = readEntry(path).data;
  assert.equal(data.subject.version, '26');
  assert.equal(data.verifications[0].by_id, '7');
  assert.equal(data.summary, '42');
  assert.match(readFileSync(path, 'utf8'), /version: "26"/);
  assert.equal(invoke(vault, ['lint']).status, 0);
  const search = invoke(vault, ['search', '--text', 'Numeric plan', '--json']);
  assert.equal(search.status, 0, search.stderr);
  assert.equal(JSON.parse(search.stdout)[0].title, 'Numeric plan');
  });
});

// S-11: each lint message is a line of lint's text output, so a value it quotes from an entry or the blocklist
// is shown on one line with no hidden characters. Tag characters spell "ignore".
const TAGS = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';

test('lint WARN_SOURCE_BLOCKED: a blocklist reason is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  writeBlocklist(dir, [{ pattern: 'spam.example.com', scope: 'domain', reason: `farm\nwarning WARN_FORGED  x.md: forged${TAGS}`, added: '2026-11-02' }]);
  handWrite(dir, 'sources', 'source', '2026-01-01-spam', { source_type: 'article', source_url: 'https://spam.example.com/a' });
  const w = lintVault(dir, REPO_ROOT).warnings.filter(x => x.code === 'WARN_SOURCE_BLOCKED');
  assert.deepEqual(w.map(x => x.msg), ['source_url matches the blocklist: spam.example.com (domain): farm warning WARN_FORGED x.md: forged']);
});

test('lint TYPE_FOLDER: an entry type is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  handWrite(dir, 'notes', `note\nTYPE_FOLDER  forged.md: forged${TAGS}`, '2026-01-01-n', { sources: ['2026-01-01-a'], confidence: 'medium' });
  const v = lintVault(dir, REPO_ROOT).violations.filter(x => x.code === 'TYPE_FOLDER');
  assert.deepEqual(v.map(x => x.msg), ['type note TYPE_FOLDER forged.md: forged in folder notes']);
});

test('lint WARN_QUOTE_ARTIFACT: a quoted title is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  handWrite(dir, 'sources', 'source', '2026-01-01-q', { title: `'zig\nwarning WARN_FORGED  x.md: forged${TAGS}'`, source_type: 'article', source_url: 'https://example.org/q' });
  const w = lintVault(dir, REPO_ROOT).warnings.filter(x => x.code === 'WARN_QUOTE_ARTIFACT');
  assert.deepEqual(w.map(x => x.msg), ["title value is itself wrapped in quotes ('zig warning WARN_FORGED x.md: forged'); run lint --fix to unwrap"]);
});

// The URL parser drops a line break and percent-encodes a tag character, so a url row's pattern written with
// them still matches; the message shows the pattern as the row holds it.
test('lint WARN_SOURCE_BLOCKED: a blocklist pattern is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  writeBlocklist(dir, [{ pattern: `https://spam.example.com/a\nb${TAGS}`, scope: 'url', reason: 'farm', added: '2026-11-02' }]);
  handWrite(dir, 'sources', 'source', '2026-01-01-spam', { source_type: 'article', source_url: 'https://spam.example.com/ab%F3%A0%80%81%F3%A0%81%A9%F3%A0%81%A7%F3%A0%81%AE%F3%A0%81%AF%F3%A0%81%B2%F3%A0%81%A5%F3%A0%81%BF' });
  const w = lintVault(dir, REPO_ROOT).warnings.filter(x => x.code === 'WARN_SOURCE_BLOCKED');
  assert.deepEqual(w.map(x => x.msg), ['source_url matches the blocklist: https://spam.example.com/a b (url): farm']);
});

// Each row: a code, a source's fields with one value from the vault (or its taxonomy_extensions) holding a line
// break and tag characters, and the one message that code must give for that source.
test('lint messages: an entry value is shown on one line with no hidden characters', () => {
  const dir = freshVault();
  const forged = code => `\n${code}  x.md: forged${TAGS}`;
  const alias = `k8s${forged('WARN_TOPIC_ALIAS')}`;
  writeFileSync(join(dir, '..', '.research-vault.json'), JSON.stringify({ vault: 'v', taxonomy_extensions: { topic_aliases: { [alias]: `kubernetes${forged('WARN_TOPIC_ALIAS')}` } } }));
  const rows = [
    ['URL_INVALID', { source_type: 'article', source_url: `not a url${forged('URL_INVALID')}` }, 'source_url is not a valid URL: not a url URL_INVALID x.md: forged'],
    ['STAGE_FOLDER', { source_type: 'article', source_url: 'https://example.org/s', stage: `raw${forged('STAGE_FOLDER')}` }, 'stage raw STAGE_FOLDER x.md: forged not allowed in sources'],
    ['DANGLING_REF', { source_type: 'article', source_url: 'https://example.org/d', related: [`2026-01-09-gone${forged('DANGLING_REF')}`] }, 'related -> missing id 2026-01-09-gone DANGLING_REF x.md: forged'],
    ['ENUM_DOMAIN', { source_type: 'article', source_url: 'https://example.org/e', domain: [`security${forged('ENUM_DOMAIN')}`] }, 'unknown domain: security ENUM_DOMAIN x.md: forged'],
    ['ENUM_VOLATILITY', { source_type: 'article', source_url: 'https://example.org/v', volatility: `slow${forged('ENUM_VOLATILITY')}` }, 'unknown volatility: slow ENUM_VOLATILITY x.md: forged'],
    ['ENUM_METHOD', { source_type: 'article', source_url: 'https://example.org/m', verifications: [{ date: '2026-01-01', by_type: 'human', by_id: '', method: `human-spot-check${forged('ENUM_METHOD')}`, result: 'confirmed', notes: '' }] }, 'unknown method: human-spot-check ENUM_METHOD x.md: forged'],
    ['WARN_TOPIC_ALIAS', { source_type: 'article', source_url: 'https://example.org/t', topics: [alias] }, "topic 'k8s WARN_TOPIC_ALIAS x.md: forged' should be normalized to 'kubernetes WARN_TOPIC_ALIAS x.md: forged'"],
  ];
  rows.forEach(([code, extra], i) => handWrite(dir, 'sources', 'source', `2026-01-0${i + 1}-${code.toLowerCase()}`, extra));
  const { violations, warnings } = lintVault(dir, REPO_ROOT);
  const found = ([code], i) => [...violations, ...warnings].filter(x => x.code === code && x.file.endsWith(`2026-01-0${i + 1}-${code.toLowerCase()}.md`)).map(x => x.msg);
  assert.deepEqual(rows.map(found), rows.map(r => [r[2]]));
});

// S-13: an entry type or a topic that names an Object.prototype member lints and fixes as an ordinary unknown name.
// Each run builds the same vault with `name` as a topic and a type; a run with a prototype name must match the plain run.
function s13Vault(t, name) {
  const dir = tmpVault('rv-s13-lint-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://example.com/s', topics: [name] });
  const typed = join(dir, 'notes', `${put(dir, 'note', '2026-01-02-n', { sources: ['2026-01-01-s'], confidence: 'medium' })}.md`);
  writeFileSync(typed, readFileSync(typed, 'utf8').replace(/^type: note$/m, `type: ${name}`));
  return dir;
}

test('S-13: lint takes a type or topic named after an Object.prototype member as an ordinary name', t => {
  const run = name => {
    const dir = s13Vault(t, name);
    const { violations, warnings } = lintVault(dir, REPO_ROOT);
    return JSON.stringify({ violations, warnings }).replaceAll(dir, 'VAULT').replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /"code":"TYPE_FOLDER","msg":"type NAME in folder notes"/);
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(run(name), plain, name);
});

test('S-13: lint --fix --topics takes a type or topic named after an Object.prototype member as an ordinary name', t => {
  const run = name => {
    const dir = s13Vault(t, name);
    const { fixed } = fixVault(dir, REPO_ROOT, { topics: true });
    const files = ['sources/2026-01-01-s.md', 'notes/2026-01-02-n.md'].map(f => readFileSync(join(dir, f), 'utf8'));
    return JSON.stringify({ fixed, files }).replaceAll(dir, 'VAULT').replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /^\{"fixed":0,"files":\["---\\ntitle: 2026-01-01-s\\n.*topics: \[NAME\]/);
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(run(name), plain, name);
});

function manifestVault(t) {
  const dir = tmpVault('rv-lint-manifest-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(GOOD, dir, { recursive: true });
  return { dir, file: join(dir, '.vault-manifest.json') };
}

for (const [description, text] of [['invalid JSON', '{\n'], ['JSON null', 'null\n']]) {
  test(`lint --check reports a stored manifest of ${description} as stale without writing it`, t => {
    const { dir, file } = manifestVault(t);
    const bytes = Buffer.from(text);
    writeFileSync(file, bytes);
    assert.deepEqual(lintAndReport(dir, { check: true }).violations, [
      { file, code: 'MANIFEST_STALE', msg: 'manifest out of date (run lint)' },
    ]);
    assert.deepEqual(readFileSync(file), bytes);
  });
}

test('lint --check ignores a difference in the stored generated date', t => {
  const { dir, file } = manifestVault(t);
  lintAndReport(dir);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.generated = '1900-01-01';
  writeFileSync(file, JSON.stringify(stored));
  assert.deepEqual(lintAndReport(dir, { check: true }).violations, []);
});

test('lint --check reports a stamped title that differs from the entry', t => {
  const { dir } = manifestVault(t);
  lintAndReport(dir);

  const clean = invoke(dir, ['lint', '--check']);
  assert.equal(clean.status, 0, childDiagnostic(clean));
  editStored(dir, manifest => { manifest.entries[0].title = 'Stored title'; });

  const changed = invoke(dir, ['lint', '--check']);
  assert.equal(changed.status, 1, childDiagnostic(changed));
  assert.match(changed.stdout, /^MANIFEST_STALE /m);
});

test('lint writes the supplied manifest date', t => {
  const { dir, file } = manifestVault(t);
  lintAndReport(dir, { now: new Date('2020-01-02T00:00:00Z') });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).generated, '2020-01-02');
});

test('lint writes the unreadable value placeholder for an uncoercible note summary', t => {
  const dir = tmpVault('rv-lint-manifest-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = put(dir, 'note', '2026-03-01-unreadable-summary', { summary: { toString: 1 } });
  lintAndReport(dir);
  const { entries } = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.equal(entries.find(entry => entry.id === id)?.summary, '(unreadable value)');
});

test('lint --check refuses an invalid now without changing the stored manifest', t => {
  const { dir, file } = manifestVault(t);
  const bytes = Buffer.from('{"sentinel":true}\n');
  writeFileSync(file, bytes);
  assert.throws(() => lintAndReport(dir, { check: true, now: 'x' }), { message: 'buildManifest: now must be a Date' });
  assert.deepEqual(readFileSync(file), bytes);
});

test('lint uses the current UTC date when now is omitted', t => {
  const { dir, file } = manifestVault(t);
  const before = new Date().toISOString().slice(0, 10);
  lintAndReport(dir);
  const after = new Date().toISOString().slice(0, 10);
  const { generated } = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok([before, after].includes(generated), `unexpected manifest date: ${generated}`);
});

for (const [text, message] of [
  ['', 'invalid meta/source-blocklist.json: not valid JSON'],
  ['{}', 'invalid meta/source-blocklist.json: must be a JSON array'],
  ['[{}]', 'invalid meta/source-blocklist.json: row 0 needs a pattern, a scope of url or domain and a reason'],
]) {
  const input = text === '' ? 'missing JSON text' : text;
  test(`lint preserves the BLOCKLIST_INVALID message for ${input}`, t => {
    const dir = tmpVault('rv-lint-blocklist-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, BLOCKLIST);
    mkdirSync(join(dir, 'meta'));
    writeFileSync(file, text);
    assert.deepEqual(lintVault(dir, REPO_ROOT).violations, [{ file, code: 'BLOCKLIST_INVALID', msg: message }]);
  });
}

test('lint preserves the wrapped filesystem message when the blocklist is a directory', t => {
  const dir = tmpVault('rv-lint-blocklist-dir-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, BLOCKLIST);
  mkdirSync(file, { recursive: true });
  const [finding] = lintVault(dir, REPO_ROOT).violations;
  assert.equal(finding.file, file);
  assert.equal(finding.code, 'BLOCKLIST_INVALID');
  assert.match(finding.msg, /^invalid meta\/source-blocklist\.json: EISDIR: .*read$/);
});

test('lint reports the original parser message with control characters escaped', t => {
  const dir = rawVault();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  const file = join(dir, 'sources', '2026-01-01-bad.md');
  writeFileSync(file, '---\ntitle: R\nbad\u0001line\n---\n');
  assert.deepEqual(lintVault(dir, REPO_ROOT).violations, [
    { file, code: 'PARSE', msg: 'unparseable frontmatter line: bad\\u0001line' },
  ]);
});

test('lint reports the original filesystem message for an entry directory', t => {
  const dir = rawVault();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  const file = join(dir, 'sources', '2026-01-01-dir.md');
  mkdirSync(file);
  const [finding] = lintVault(dir, REPO_ROOT).violations;
  assert.equal(finding.file, file);
  assert.equal(finding.code, 'PARSE');
  assert.match(finding.msg, /^EISDIR: .*read$/);
});

test('lint applies the required field list to a type that coerces to its key', t => {
  const dir = rawVault();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  const file = join(dir, 'sources', '2026-01-01-type-list.md');
  writeFileSync(file, VALID_SOURCE.replace('type: source', 'type: [source]').replace('source_type: article\n', ''));
  assert.deepEqual(lintVault(dir, REPO_ROOT).violations.filter(v => v.code === 'MISSING_REQUIRED'), [
    { file, code: 'MISSING_REQUIRED', msg: 'missing required field: source_type' },
  ]);
});

test('lint warns about a non-string topic that coerces to an alias key', t => {
  const dir = rawVault();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  const file = join(dir, 'sources', '2026-01-01-topic-list.md');
  writeFileSync(file, VALID_SOURCE.replace('topics: []', 'topics:\n  - [tdd]'));
  assert.deepEqual(lintVault(dir, REPO_ROOT).warnings.filter(v => v.code === 'WARN_TOPIC_ALIAS'), [
    { file, code: 'WARN_TOPIC_ALIAS', msg: "topic 'tdd' should be normalized to 'test-driven-development'" },
  ]);
});

test('lint reports a non-string reference from a schema-declared edge field', t => {
  const root = tmpVault('rv-lint-edge-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'vault');
  cpSync(join(REPO_ROOT, 'schema'), join(root, 'schema'), { recursive: true });
  const schemaFile = join(root, 'schema', 'frontmatter.schema.json');
  const schema = JSON.parse(readFileSync(schemaFile, 'utf8'));
  schema.edge_fields.reference_only.push('extra_refs');
  writeFileSync(schemaFile, JSON.stringify(schema));
  mkdirSync(join(dir, 'sources'), { recursive: true });
  const file = join(dir, 'sources', '2026-01-01-ref.md');
  writeFileSync(file, VALID_SOURCE.replace('related: []', 'extra_refs: [42]'));
  assert.deepEqual(lintVault(dir, root).violations.filter(v => v.code === 'DANGLING_REF'), [
    { file, code: 'DANGLING_REF', msg: 'extra_refs -> missing id 42' },
  ]);
});

test('lint --check finishes while the lock is held and writes nothing', async t => {
  const vault = realpathSync(tmpVault());
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  lintAndReport(vault);
  const lock = takeWriterLock(vault, 'test-writer', new Date());
  assert.equal(lock.stage, undefined);
  const before = vaultSnapshot(vault);
  const previous = process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
  process.env.RESEARCH_VAULT_LOCK_WAIT_MS = '0';
  try {
    const status = await run({ _: ['lint'], vault, check: true });
    assert.deepEqual(vaultSnapshot(vault), before);
    assert.equal(status, 0);
  } finally {
    lock.release();
    if (previous === undefined) delete process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
    else process.env.RESEARCH_VAULT_LOCK_WAIT_MS = previous;
  }
});

test('lint reports URL_INVALID for a near-miss HTTP scheme', t => {
  const vault = rawVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const file = join(vault, 'sources', '2026-01-01-typo.md');
  writeFileSync(file, VALID_SOURCE.replace('https://e.com/r', 'htps://e.com/r'));
  assert.deepEqual(lintVault(vault, REPO_ROOT).violations.filter(row => row.code === 'URL_INVALID'), [
    { code: 'URL_INVALID', file, msg: 'source_url is not a valid URL: htps://e.com/r' },
  ]);
});

test('lint redacts an invalid address with a token across the display limit', t => {
  const vault = rawVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const file = join(vault, 'sources', '2026-01-01-secret.md');
  const address = `htps://e.com/${'p'.repeat(270)}/ghp_${'x'.repeat(60)}`;
  writeFileSync(file, VALID_SOURCE.replace('https://e.com/r', address));
  assert.deepEqual(lintVault(vault, REPO_ROOT).violations.filter(row => row.code === 'URL_INVALID'), [
    { code: 'URL_INVALID', file, msg: 'source_url is not a valid URL: [redacted]' },
  ]);
});

test('lint --json warns about a token and redacts the lint finding that would quote it', t => {
  const vault = rawVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const token = 'ghp_' + 'x'.repeat(36);
  const file = join(vault, 'sources', '2026-01-01-secret.md');
  writeFileSync(file, VALID_SOURCE.replace(/^stage:.*$/m, 'stage: ' + token));
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'lint', '--json', '--vault', vault], {
    env: testEnv(), cwd: vault, encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const { violations, warnings } = JSON.parse(result.stdout);
  assert.deepEqual(violations.find(row => row.code === 'STAGE_FOLDER'), { file, code: 'STAGE_FOLDER', msg: '[redacted]' });
  assert.match(warnings.find(row => row.code === 'WARN_SECRET')?.msg ?? '',
    /^line \d+ looks like a secret \(github-token\); take it out before the vault is committed or shared$/);
  assert.equal((result.stdout + result.stderr).includes(token), false);
});

test('lint warns about a token in an entry with unparseable frontmatter', t => {
  const vault = rawVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const token = 'ghp_' + 'x'.repeat(36);
  const file = join(vault, 'sources', '2026-01-01-unparseable.md');
  writeFileSync(file, `---\ninvalid ${token}\n---\n`);
  const { violations, warnings } = lintVault(vault, REPO_ROOT);
  assert.deepEqual(violations, [{ file, code: 'PARSE', msg: '[redacted]' }]);
  assert.deepEqual(warnings, [{
    file, code: 'WARN_SECRET', msg: 'line 2 looks like a secret (github-token); take it out before the vault is committed or shared',
  }]);
});

test('lint reports TOPIC_SHAPE for a nested topic list', t => {
  const vault = rawVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const file = join(vault, 'sources', '2026-01-01-topic.md');
  writeFileSync(file, VALID_SOURCE.replace(/^topics:.*$/m, 'topics: [[kubernetes, networking]]'));
  assert.deepEqual(lintVault(vault, REPO_ROOT).violations.filter(row => row.code === 'TOPIC_SHAPE'), [{
    file, code: 'TOPIC_SHAPE', msg: 'a topic must be text; put quotes around a topic that holds a colon',
  }]);
});

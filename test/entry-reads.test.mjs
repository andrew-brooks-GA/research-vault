import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeManifest } from '../bin/lib/manifest.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { lintAndReport, put, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const PRELOAD = new URL('./entry-reads-preload.mjs', import.meta.url).href;
const TIMEOUT = 20000;

function fixture(t, ids = ['2020-01-01-zig-guide', '2020-01-02-zig-reference']) {
  const cwd = realpathSync(tmpVault('rv-entry-reads-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  for (const id of ids) put(vault, 'source', id, {
    source_type: 'article', source_url: `https://example.org/${id}`, volatility: 'fast',
  });
  const files = ids.map((id) => join(vault, 'sources', `${id}.md`));
  return { cwd, vault, files, ids };
}

function entryReads({ cwd, vault, files }, launcher, { args = [], event, status = 0, allowZero = false, stdout, env = {} } = {}) {
  const countsPath = join(cwd, 'entry-reads.json');
  const result = spawnSync(process.execPath, ['--import', PRELOAD, join(REPO_ROOT, launcher), ...args], {
    cwd, input: JSON.stringify(event), encoding: 'utf8', timeout: TIMEOUT,
    env: testEnv({ RESEARCH_VAULT_PATH: vault, RV_TEST_ENTRY_FILES: JSON.stringify(files), RV_TEST_ENTRY_COUNTS: countsPath, ...env }),
  });
  const diagnostic = `status=${result.status}, signal=${result.signal}, stderr=${result.stderr}, error=${result.error}`;
  assert.equal(result.status, status, diagnostic);
  assert.equal(result.error, undefined, diagnostic);
  if (stdout) assert.match(result.stdout, stdout);
  const counts = JSON.parse(readFileSync(countsPath, 'utf8'));
  if (!allowZero) assert.ok(counts.every((count) => count > 0), `each fixture entry must be read, got ${counts}`);
  return counts;
}

function maxReads(...args) {
  return Math.max(...entryReads(...args));
}

test('check --check scans the vault once', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t);
  writeFileSync(join(sample.cwd, 'draft.md'), `# Draft\n\n${sample.ids[0]}\n`);
  assert.deepEqual(entryReads(sample, 'bin/research-vault.mjs', {
    args: ['check', '--check', '--now', '2020-01-03', 'draft.md'], stdout: /1 ok, 0 stale, 0 uncovered/,
  }), [1, 1]);
});

function stampedProseCheck(t, now) {
  const sample = fixture(t);
  writeFileSync(join(sample.cwd, 'draft.md'), `# Draft\n\n${sample.ids[0]}\n`);
  lintAndReport(sample.vault, { now });
  return entryReads(sample, 'bin/research-vault.mjs', {
    args: ['check', '--now', '2020-01-03', 'draft.md'], allowZero: true, stdout: /1 ok, 0 stale, 0 uncovered/,
  });
}

test('check makes no scan while the stamp holds', { timeout: TIMEOUT }, t => {
  assert.deepEqual(stampedProseCheck(t, new Date(Date.now() + 60_000)), [0, 0]);
});

test('check compares the text of a recent entry', { timeout: TIMEOUT }, t => {
  assert.deepEqual(stampedProseCheck(t, new Date()), [1, 1]);
});

test('search --body scans the vault once', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t);
  appendFileSync(sample.files[0], '\nBody search phrase.\n');
  assert.deepEqual(entryReads(sample, 'bin/research-vault.mjs', {
    args: ['search', '--body', 'body search phrase'], stdout: /2020-01-01-zig-guide/,
  }), [1, 1]);
});

test('advise scans the vault once', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t);
  assert.deepEqual(entryReads(sample, 'bin/research-vault.mjs', {
    args: ['advise', '--json'], stdout: /2020-01-01-zig-guide/,
  }), [1, 1]);
});

test('session-start reads each entry once with workspace briefs', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t);
  writeFileSync(join(sample.cwd, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  for (const topic of ['first', 'second']) {
    const ws = join(sample.cwd, 'learn', topic);
    mkdirSync(join(ws, 'reference'), { recursive: true });
    writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
    writeFileSync(join(ws, 'reference', 'guide.html'), `<a href="https://example.org/${sample.ids[0]}">Guide</a>\n`);
  }
  assert.equal(maxReads(sample, 'hooks/session-start.mjs', { event: { cwd: sample.cwd } }), 1);
});

test('session-start reads no old entry while the stamp holds', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t, ['2020-01-01-zig-guide']);
  lintAndReport(sample.vault, { now: new Date(Date.now() + 60_000) });
  assert.deepEqual(entryReads(sample, 'hooks/session-start.mjs', {
    event: { cwd: sample.cwd }, allowZero: true, stdout: /^research-vault: 1 entries;/m,
  }), [0]);
});

test('pre-web reads each entry once for matching and freshness', { timeout: TIMEOUT }, (t) => {
  const sample = fixture(t);
  const event = { cwd: sample.cwd, tool_name: 'WebSearch', tool_input: { query: 'zig reference' } };
  assert.equal(maxReads(sample, 'hooks/pre-web.mjs', { event }), 1);
});

const lintCli = 'bin/research-vault.mjs';
const postEdit = 'hooks/post-tool-use.mjs';
const editEvent = ({ cwd, files }) => ({ tool_name: 'Edit', tool_input: { file_path: files[0] }, cwd });
function crlf(file) {
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
}

test('lint --check scans the vault once', { timeout: TIMEOUT }, t => {
  assert.deepEqual(entryReads(fixture(t), lintCli, { args: ['lint', '--check'], status: 1 }), [1, 1]);
});

test('lint --fix scans the vault once when it changes nothing', { timeout: TIMEOUT }, t => {
  assert.deepEqual(entryReads(fixture(t), lintCli, { args: ['lint', '--fix'], stdout: /^fixed 0 file/ }), [1, 1]);
});

test('lint --check judges an excerpt once', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  put(sample.vault, 'source', sample.ids[1], { source_type: 'article', excerpt_of: sample.ids[0] });
  assert.deepEqual(entryReads(sample, lintCli, { args: ['lint', '--check'], status: 1 }), [2, 2]);
});

test('lint keeps an entry that is readable only at the third try', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  const [edited] = sample.files;
  crlf(edited);
  assert.deepEqual(entryReads(sample, lintCli, {
    args: ['lint'], status: 1, stdout: /^ENCODING_CRLF {2}/m,
    env: { RV_TEST_ENTRY_FAIL_FIRST: edited, RV_TEST_ENTRY_FAILURES: '2' },
  }), [3, 1]);
  const manifest = JSON.parse(readFileSync(join(sample.vault, '.vault-manifest.json'), 'utf8'));
  assert.ok(manifest.entries.some(({ id }) => id === sample.ids[0]));
});

test('post-edit scans the vault once when no entry needs a fix', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  assert.deepEqual(entryReads(sample, postEdit, { event: editEvent(sample) }), [1, 1]);
});

test('post-edit scans the vault again after a fix', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  crlf(sample.files[0]);
  assert.deepEqual(entryReads(sample, postEdit, {
    event: editEvent(sample), stdout: /lint --fix changed 1 file/,
  }), [2, 2]);
  assert.doesNotMatch(readFileSync(sample.files[0], 'utf8'), /\r/);
});

test('post-edit scans the vault once when another writer holds the lock', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  crlf(sample.files[0]);
  const lock = takeWriterLock(sample.vault, 'test-writer', new Date());
  assert.ok('release' in lock);
  try {
    const before = vaultSnapshot(sample.vault);
    assert.deepEqual(entryReads(sample, postEdit, {
      event: editEvent(sample), stdout: /were skipped after this edit/, env: { RESEARCH_VAULT_LOCK_WAIT_MS: '0' },
    }), [1, 1]);
    assert.deepEqual(vaultSnapshot(sample.vault), before);
  } finally { lock.release(); }
});

test('lint --fix --check scans the vault once when it changes nothing', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  writeManifest(sample.vault);
  assert.deepEqual(entryReads(sample, lintCli, { args: ['lint', '--fix', '--check'], stdout: /^fixed 0 file/ }), [1, 1]);
});

test('lint --fix publishes from a fresh reading after several fixes', { timeout: TIMEOUT }, t => {
  const sample = fixture(t);
  for (const file of sample.files) crlf(file);
  assert.deepEqual(entryReads(sample, lintCli, {
    args: ['lint', '--fix'], stdout: /^fixed 2 file\(s\)\nlint: clean$/m,
  }), [2, 2]);
  for (const file of sample.files) assert.doesNotMatch(readFileSync(file, 'utf8'), /\r/);
  assert.deepEqual(JSON.parse(readFileSync(join(sample.vault, '.vault-manifest.json'), 'utf8')).entries.map(({ id }) => id), sample.ids);
});

test('lint --check reports findings when entry bodies together exceed the heap limit', { timeout: TIMEOUT }, (t) => {
  const vault = realpathSync(tmpVault('rv-lint-heap-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const entryCount = 48;
  const body = `${'x'.repeat(1022)}\r\n`.repeat(2048);
  const files = [];
  // The bodies total 96 MiB. The last entry's bad shape skips manifest comparison.
  for (let i = 1; i <= entryCount; i++) {
    const id = `2020-01-01-reference-${String(i).padStart(2, '0')}`;
    put(vault, 'source', id, {
      source_type: 'article', source_url: 'https://example.org/reference', topics: i === entryCount ? 'broken' : [],
    });
    const file = join(vault, 'sources', `${id}.md`);
    appendFileSync(file, body);
    files.push(file);
  }
  const result = spawnSync(process.execPath, ['--max-old-space-size=32', join(REPO_ROOT, 'bin/research-vault.mjs'), 'lint', '--check'], {
    cwd: vault, encoding: 'utf8', timeout: TIMEOUT, env: testEnv({ RESEARCH_VAULT_PATH: vault }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  const findings = result.stdout.split('\n');
  assert.ok(findings.includes(`ENCODING_CRLF  ${files[0]}: file has CRLF line endings`), result.stdout);
  assert.ok(findings.includes(`FIELD_SHAPE  ${files.at(-1)}: topics must be a list`), result.stdout);
});

test('lint --check stays clean when entry frontmatter together exceeds the heap limit', {
  timeout: TIMEOUT,
  skip: Number(process.versions.node.split('.')[0]) < 26
    ? 'on Node below 26 lint --check runs out of a 64 MiB heap on this vault with the code before this change too'
    : process.env.NODE_V8_COVERAGE !== undefined ? 'skipped when NODE_V8_COVERAGE is set' : false,
}, (t) => {
  const vault = realpathSync(tmpVault('rv-lint-frontmatter-heap-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const entryCount = 72;
  // The verification notes total about 88 MiB and are absent from the manifest.
  const verifications = [{
    date: '2020-01-01', by_type: 'human', method: 'human-spot-check', result: 'confirmed',
    notes: 'x'.repeat(1250 * 1024),
  }];
  for (let i = 1; i <= entryCount; i++) {
    const id = `2020-01-01-reference-${String(i).padStart(2, '0')}`;
    put(vault, 'source', id, { source_type: 'article', source_url: 'https://example.org/reference', verifications });
  }
  writeManifest(vault);
  const result = spawnSync(process.execPath, ['--max-old-space-size=64', join(REPO_ROOT, 'bin/research-vault.mjs'), 'lint', '--check'], {
    cwd: vault, encoding: 'utf8', timeout: TIMEOUT, env: testEnv({ RESEARCH_VAULT_PATH: vault }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split('\n', 1)[0], 'lint: clean');
});

test('lint --check reports CRLF when the first entry read fails', { timeout: TIMEOUT }, (t) => {
  const { cwd, vault, files } = fixture(t);
  const [edited] = files;
  const countsPath = join(cwd, 'entry-reads.json');
  writeFileSync(edited, readFileSync(edited, 'utf8').replaceAll('\n', '\r\n'));
  writeManifest(vault);
  const result = spawnSync(process.execPath, ['--import', PRELOAD, join(REPO_ROOT, 'bin/research-vault.mjs'), 'lint', '--check'], {
    cwd, encoding: 'utf8', timeout: TIMEOUT,
    env: testEnv({
      RESEARCH_VAULT_PATH: vault, RV_TEST_ENTRY_FILES: JSON.stringify(files),
      RV_TEST_ENTRY_COUNTS: countsPath, RV_TEST_ENTRY_FAIL_FIRST: edited,
    }),
  });
  assert.ifError(result.error);
  assert.ok(result.stdout.split('\n').includes(`ENCODING_CRLF  ${edited}: file has CRLF line endings`), result.stdout);
  assert.equal(result.status, 1, result.stderr);
  const [editedReads, otherReads] = JSON.parse(readFileSync(countsPath, 'utf8'));
  assert.ok(editedReads >= 2 && editedReads > otherReads, `expected an extra read of the edited entry, got ${editedReads} vs ${otherReads}`);
});

test('lint warns about missing note coverage when the contributing note is readable only on retry', { timeout: TIMEOUT }, (t) => {
  const { cwd, vault, ids: [source] } = fixture(t);
  const note = put(vault, 'note', '2020-01-03-zig-note', { sources: [source], confidence: 'medium', summary: 'A note.' });
  const synthesis = put(vault, 'synthesis', '2020-01-04-zig-synthesis', { contributing_ids: [source, note], summary: 'A synthesis.' });
  const noteFile = join(vault, 'notes', `${note}.md`);
  const synthesisFile = join(vault, 'synthesis', `${synthesis}.md`);
  const result = spawnSync(process.execPath, ['--import', PRELOAD, join(REPO_ROOT, 'bin/research-vault.mjs'), 'lint', '--json'], {
    cwd, encoding: 'utf8', timeout: TIMEOUT,
    env: testEnv({
      RESEARCH_VAULT_PATH: vault, RV_TEST_ENTRY_FILES: JSON.stringify([noteFile]),
      RV_TEST_ENTRY_COUNTS: join(cwd, 'entry-reads.json'), RV_TEST_ENTRY_FAIL_FIRST: noteFile,
    }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { warnings } = JSON.parse(result.stdout);
  assert.deepEqual(warnings.filter(w => w.file === synthesisFile).map(w => w.code), ['WARN_SYNTHESIS_NO_NOTE_COVERAGE']);
});

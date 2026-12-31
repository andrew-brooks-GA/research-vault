import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME, runReviewerHash } from '../bin/lib/gate-ledger.ts';
import { coreGate } from '../bin/lib/gate.ts';
import { claimsFixture, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const SOURCE = '2026-01-01-source';
const DRAFT = 'synthesis/2026-01-02-answer.md';
const RUN = 'run-abcdef123456';

function setup(t, recordRun = true) {
  const root = realpathSync(tmpVault('rv-run-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  const project = join(root, 'project');
  const link = join(root, 'link');
  mkdirSync(vault);
  mkdirSync(project);
  symlinkSync(vault, link, 'junction');
  symlinkSync(vault, join(project, 'research'), 'junction');
  put(vault, 'source', SOURCE, { source_type: 'article', source_url: 'https://example.org/source' });
  put(vault, 'synthesis', '2026-01-02-answer', { contributing_ids: [SOURCE], confidence: 'medium' },
    '# Answer\n\nClaim (' + SOURCE + ').\n');
  const file = join(vault, DRAFT);
  const bytes = readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const vaultLedger = join(vault, LEDGER_FILENAME);
  const projectLedger = join(project, LEDGER_FILENAME);
  writeFileSync(vaultLedger, '');
  writeFileSync(projectLedger, '');
  if (recordRun) coreGate.recordRunPass(vault, DRAFT, { sha256, run: RUN, reviewer: runReviewerHash(), note: 'Reviewed' }, vault);
  writeFileSync(join(project, '.research-vault.json'), JSON.stringify({ vault: 'research' }));
  const cli = (cwd, ...args) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), ...args],
    { cwd, env: testEnv({ RESEARCH_VAULT_PATH: '' }), encoding: 'utf8', timeout: 20_000 });
  const trust = cwd => {
    const result = cli(cwd, 'trust', '--yes');
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  trust(project);
  const query = (cwd, subcommand, path, ...args) => {
    const ledgers = [vaultLedger, projectLedger];
    const before = ledgers.map(ledger => readFileSync(ledger));
    const result = cli(cwd, 'gate', subcommand, path, ...args);
    assert.deepEqual(ledgers.map(ledger => readFileSync(ledger)), before);
    return result;
  };
  const linked = (...args) => query(project, 'status', join('research', DRAFT), '--check', ...args);
  return { root, vault, project, link, file, bytes, sha256, vaultLedger, projectLedger, query, linked, trust };
}

function expectStatus(result, code, text) {
  assert.ifError(result.error);
  assert.equal(result.status, code, result.stderr + result.stdout);
  assert.ok(result.stdout.includes(text), result.stdout);
}

test('run link fallback reads an approval with only the file through a link', t => {
  const { root, vault, link, sha256, query } = setup(t);
  expectStatus(query(root, 'status', join(link, DRAFT), '--vault', vault, '--check'), 0,
    `../link/${DRAFT}: PASS @ ${sha256.slice(0, 12)}`);
});

test('run link fallback reads an approval with only the vault through a link', t => {
  const { root, file, link, sha256, query } = setup(t);
  expectStatus(query(root, 'status', file, '--vault', link, '--check'), 0,
    `../vault/${DRAFT}: PASS @ ${sha256.slice(0, 12)}`);
});

test('run link fallback reads an approval in a project with a linked vault', t => {
  const { linked, sha256 } = setup(t);
  expectStatus(linked(), 0, `research/${DRAFT}: PASS @ ${sha256.slice(0, 12)}`);
});

test('run link fallback leaves gate next on the project ledger', t => {
  const { linked, project, query } = setup(t);
  expectStatus(linked(), 0, ': PASS @');
  expectStatus(query(project, 'next', join('research', DRAFT)), 1, 'next: review\n');
});

test('run link fallback requires approval of the present bytes', t => {
  const { vault, file, bytes, query, linked } = setup(t);
  // Trailing blank lines change the file bytes and preserve the approved units.
  const edited = Buffer.from(bytes.toString() + '\n');
  writeFileSync(file, edited);
  expectStatus(query(vault, 'status', file, '--vault', vault, '--check'), 0, ': PASS @');
  expectStatus(linked(), 1, ': none @');
  assert.deepEqual(readFileSync(file), edited);
});

test('run link fallback excludes an ordinary pass for an edited draft', t => {
  const { vault, file, bytes, linked } = setup(t);
  const edited = Buffer.from(bytes.toString().replace('Claim', 'Edited claim'));
  writeFileSync(file, edited);
  claimsFixture(coreGate, vault, file, 'PASS');
  expectStatus(linked(), 1, ': none @');
  assert.deepEqual(readFileSync(file), edited);
});

test('run link fallback excludes passes by the claims reviewer', t => {
  const { vault, file, linked } = setup(t, false);
  claimsFixture(coreGate, vault, file, 'PASS', { run: RUN });
  expectStatus(linked(), 1, ': none @');
});

test('run link fallback counts a later failure in the real ledger', t => {
  const { vault, file, linked } = setup(t);
  const { units } = coreGate.draftState(vault, file);
  claimsFixture(coreGate, vault, file, 'FAIL-as-sent', { fields: {
    asked: ['sec:answer'],
    judged: { 'sec:answer': { state: 'failing', hash: units['sec:answer'], entries: [], uncovered: [], pins: [] } },
  } });
  expectStatus(linked(), 1, ': none @');
});

test('run link fallback counts a damaged line in the real ledger', t => {
  const { vaultLedger, linked } = setup(t);
  appendFileSync(vaultLedger, `{"file":"${DRAFT}", damage\n`);
  expectStatus(linked(), 1, ': none @');
});

test('run link fallback does not bypass damage in the project ledger', t => {
  const { projectLedger, linked } = setup(t);
  appendFileSync(projectLedger, '{ damage\n');
  expectStatus(linked(), 1, ': none (ledger line 1 cannot be read) @');
});

test('run link fallback does not bypass a row for the file in the project ledger', t => {
  const { projectLedger, linked } = setup(t);
  appendFileSync(projectLedger, JSON.stringify({ event: 'fit', file: 'research/' + DRAFT }) + '\n');
  expectStatus(linked(), 1, ': none @');
});

test('run link fallback refuses another file of the same name and bytes outside the vault', t => {
  const { root, file, project, bytes, query, trust } = setup(t);
  const outside = join(root, 'outside');
  const other = join(outside, DRAFT);
  mkdirSync(join(outside, 'synthesis'), { recursive: true });
  writeFileSync(other, bytes);
  writeFileSync(join(outside, '.research-vault.json'), JSON.stringify({ vault: '.' }));
  trust(outside);
  claimsFixture(coreGate, outside, other, 'PASS', { run: RUN, reviewer: runReviewerHash() });
  mkdirSync(join(project, 'synthesis'));
  try { symlinkSync(other, join(project, DRAFT), 'file'); }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    return t.skip(`File symlink unavailable (${error.code})`);
  }
  const names = readdirSync(outside).sort();
  const ledger = join(outside, LEDGER_FILENAME);
  const before = readFileSync(ledger);
  expectStatus(query(project, 'status', DRAFT, '--check'), 1, ': none @');
  assert.deepEqual(readdirSync(outside).sort(), names);
  assert.deepEqual(readFileSync(other), bytes);
  assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual(readFileSync(file), bytes);
});

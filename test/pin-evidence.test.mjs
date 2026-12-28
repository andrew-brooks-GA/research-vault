import { gateReplyText } from './helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { codeRepo, fixtureVault, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const source = {
  id: '2026-01-01-source',
  data: {
    type: 'source', subject: { name: 'Fixture', version: '1.0' },
    source_url: 'https://example.org/spec', source_type: 'article', source_author: 'Fixture Author',
    authority_tier: 'primary', authority_basis: 'spec', status: 'active', updated: '2026-01-01',
    verifications: [],
  },
  body: 'The initial text.\n',
};
const experiment = {
  id: '2026-01-01-exp',
  data: { type: 'experiment', provider: 'local', model_id: 'fixture-model', date_run: '2026-01-01', outcome: 'success' },
  body: 'Ran the test.\n',
};
// These digests were computed from the specified positional arrays independently of the implementation.
const SOURCE_PRINT = '14b1c0b5d89a74a0b39a9a6a22b689b3dc5d2d40b69a2adadfd9088b7535b024';

test('pin evidence print ignores an added verification row', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  const verifications = [{ date: '2026-01-02', by_type: 'human', method: 'human-spot-check', result: 'confirmed' }];
  assert.equal(pinEvidencePrint(source), SOURCE_PRINT);
  assert.equal(pinEvidencePrint({ ...source, data: { ...source.data, verifications } }), SOURCE_PRINT);
});

test('pin evidence print ignores a changed updated date', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  assert.equal(pinEvidencePrint(source), SOURCE_PRINT);
  assert.equal(pinEvidencePrint({ ...source, data: { ...source.data, updated: '2026-01-02' } }), SOURCE_PRINT);
});

test('pin evidence print changes after a body edit', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  assert.equal(pinEvidencePrint(source), SOURCE_PRINT);
  assert.equal(pinEvidencePrint({ ...source, body: 'The edited text.\n' }), '63889e0ff71f6492ad0e9393e3ff295f20ec94dcbc18c35666599f6efe30eb1d');
});

test('pin evidence print changes with the experiment outcome', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  assert.equal(pinEvidencePrint(experiment), 'b5c9a1fbb5eab1d9a4fe28de410d8785a88eb4cff8a984933712ed8bb523dbb1');
  assert.equal(pinEvidencePrint({ ...experiment, data: { ...experiment.data, outcome: 'failure' } }), 'b50dcb4b5e6fc1d3b88f48375603d31555be7070081bb390c1ba5ab577bd154b');
});

test('pin evidence print changes with the subject version', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  const subject = { ...source.data.subject, version: '2.0' };
  assert.equal(pinEvidencePrint(source), SOURCE_PRINT);
  assert.equal(pinEvidencePrint({ ...source, data: { ...source.data, subject } }), '4955eac6009f5065c315b180a51d8193d48c5010a5ab04d98a5d7c1e968adebb');
});

test('pin evidence print is independent of frontmatter key order', async () => {
  const { pinEvidencePrint } = await import('../bin/lib/pin-evidence.ts');
  const data = Object.fromEntries(Object.entries(source.data).reverse());
  data.subject = { version: '1.0', name: 'Fixture' };
  assert.equal(pinEvidencePrint(source), SOURCE_PRINT);
  assert.equal(pinEvidencePrint({ ...source, data }), SOURCE_PRINT);
});

test('pin evidence reader returns null for a missing id', async (t) => {
  const { pinEvidencePrints } = await import('../bin/lib/pin-evidence.ts');
  const vault = fixtureVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  assert.equal(pinEvidencePrints(vault)('2026-01-01-fx-missing'), null);
});

test('pin evidence reader returns null for a superseded entry', async (t) => {
  const { pinEvidencePrints } = await import('../bin/lib/pin-evidence.ts');
  const vault = fixtureVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  assert.equal(pinEvidencePrints(vault)('2026-01-01-fx-gone'), null);
});

test('pin evidence reader returns null for an excerpt whose parent is missing', async (t) => {
  const { pinEvidencePrints } = await import('../bin/lib/pin-evidence.ts');
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', source.id, { ...source.data, excerpt_of: '2026-01-01-fx-missing' }, source.body);
  assert.equal(pinEvidencePrints(vault)(id), null);
});

test('pin evidence reader reuses the first print for an id', async (t) => {
  const { pinEvidencePrints } = await import('../bin/lib/pin-evidence.ts');
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', source.id, source.data, source.body);
  const print = pinEvidencePrints(vault);
  assert.equal(print(id), SOURCE_PRINT);
  appendFileSync(join(vault, 'sources', `${id}.md`), '\nThe source now documents another result.\n');
  assert.equal(print(id), SOURCE_PRINT);
});

const PINNED_FILE = 'src/pinned.lua';
const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
function repository(t) {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [CLI, ...args], {
      cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, vault, cli };
}

function pinnedRepository(t) {
  const { root, vault, cli } = repository(t);
  writeFileSync(join(root, PINNED_FILE), '-- per 2026-01-01-fx-doc@dep=1.2.3\nlocal function pinned()\n  return 1\nend\n');
  const check = cli('check', PINNED_FILE, '--check', '--json');
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).rows.map(({ id, status }) => [id, status]), [['2026-01-01-fx-doc', 'ok']]);
  return { root, cli, ledger: join(root, LEDGER_FILENAME), entry: join(vault, 'sources', '2026-01-01-fx-doc.md') };
}

function reviewHashLine(result) {
  assert.equal(result.status, 0, result.stderr);
  const line = /^review hash: [0-9a-f]{64}\n$/m.exec(result.stdout)?.[0];
  assert.ok(line, 'evidence printed a review hash');
  return line;
}

function pinnedReply(root, cli, changed = false) {
  const list = cli('gate', 'evidence', PINNED_FILE, '--json', ...(changed ? ['--changed'] : []));
  assert.equal(list.status, 0, `status=${list.status} signal=${list.signal} stderr=${list.stderr}`);
  const evidence = JSON.parse(list.stdout);
  const file = join(root, 'reply.json');
  writeFileSync(file, gateReplyText(evidence));
  return ['--reply', file, '--expect', evidence.reviewHash];
}

test('gate record accepts the review hash for an unchanged pinned round', (t) => {
  const { root, cli, ledger } = pinnedRepository(t);
  const recorded = cli('gate', 'record', PINNED_FILE, ...pinnedReply(root, cli));
  assert.equal(recorded.status, 0, `status=${recorded.status} signal=${recorded.signal} stderr=${recorded.stderr}`);
  const row = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.deepEqual({ file: row.file, verdict: row.verdict }, { file: PINNED_FILE, verdict: 'PASS' });
});

function assertPinRefusal(result) {
  assert.equal(result.status, 1);
  assert.match(result.stderr, /or the evidence of a pin changed since gate evidence \(review hash [0-9a-f]{12}, now [0-9a-f]{12}\); nothing recorded\n$/);
}

test('gate record refuses a whole-draft hash after the pinned body changes', (t) => {
  const { root, cli, ledger, entry } = pinnedRepository(t);
  // With this verdict in place, the narrowed worklist omits the pin and only the whole round sees it.
  writeFileSync(join(root, 'GATE-LOG.md'), '## Decision\n');
  const prior = cli('gate', 'record', PINNED_FILE, 'MERIT', 'Decision', '--manual');
  assert.equal(prior.status, 0, prior.stderr);
  const before = readFileSync(ledger);
  const reply = pinnedReply(root, cli);
  appendFileSync(entry, '\nThe source now documents another result.\n');
  const recorded = cli('gate', 'record', PINNED_FILE, ...reply);
  assert.deepEqual(readFileSync(ledger), before);
  assertPinRefusal(recorded);
});

test('gate record refuses a narrowed hash after the pinned body changes', (t) => {
  const { root, cli, ledger, entry } = pinnedRepository(t);
  const reply = pinnedReply(root, cli, true);
  appendFileSync(entry, '\nThe source now documents another result.\n');
  const recorded = cli('gate', 'record', PINNED_FILE, ...reply);
  assert.equal(existsSync(ledger), false);
  assertPinRefusal(recorded);
});

test('gate evidence prints a review hash for unpinned code', (t) => {
  const { cli } = repository(t);
  assert.match(reviewHashLine(cli('gate', 'evidence', 'src/a.lua')), /^review hash: [a-f0-9]{64}\n$/);
});

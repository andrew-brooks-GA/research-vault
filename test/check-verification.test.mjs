import { run as checkCommand } from '../bin/commands/check.ts';
import { captureCommandOutput, gateReplyText } from './helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { codeRepo, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const FILE = 'src/a.lua';
const LEDGER = '.research-vault-ledger.jsonl';
const CLEAN_SUMMARY = 'check: 1 file(s); 2 ok, 0 stale, 0 uncovered, 0 unattached, 2 code link(s)\nversions: dep=1.2.3\n';

function run(root, ...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root, encoding: 'utf8', timeout: 20_000, env: testEnv(),
  });
  assert.ifError(result.error);
  return result;
}

function check(root, ...args) {
  return run(root, 'check', ...args, '--now', '2026-06-01');
}

function record(root) {
  const evidence = run(root, 'gate', 'evidence', FILE);
  assert.equal(evidence.status, 0, evidence.stderr);
  const hash = /^review hash: ([0-9a-f]{64})$/m.exec(evidence.stdout)?.[1];
  assert.ok(hash, evidence.stdout);
  const list = run(root, 'gate', 'evidence', FILE, '--json');
  assert.equal(list.status, 0, `status=${list.status} signal=${list.signal} stderr=${list.stderr}`);
  const reply = join(root, 'reply.json');
  writeFileSync(reply, gateReplyText(JSON.parse(list.stdout)));
  const result = run(root, 'gate', 'record', FILE, '--reply', reply, '--expect', hash);
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t) {
  const { root, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, 'src', 'b.lua'));
  const draft = [
    '-- per 2026-01-01-fx-doc@dep=1.2.3',
    'local function pinned() return 1 end',
    '',
    '-- per 2026-01-01-fx-doc',
    'local function unpinned() return 2 end',
    '',
  ].join('\n');
  writeFileSync(join(root, FILE), draft);
  return { root, cfg, draft, ledger: join(root, LEDGER) };
}

test('a fresh unrecorded pin is reported without failing check', t => {
  const { root } = fixture(t);
  const result = check(root, FILE, '--check');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    'VERIFY    src/a.lua:1 pinned  2026-01-01-fx-doc  (verification required: dep 1.2.3)',
    'check: 1 file(s); 2 ok, 0 stale, 0 uncovered, 0 unattached, 2 code link(s), 1 to verify',
    'versions: dep=1.2.3',
    '',
  ].join('\n'));
});

test('an exhausted replay reports the pin as requiring verification', async t => {
  const { root, ledger } = fixture(t);
  appendFileSync(ledger, JSON.stringify({ file: FILE, event: 'claims-provisional', format: 2, extra: Array(3_000_000).fill('') }) + '\n');
  const before = readFileSync(ledger);
  const output = captureCommandOutput(t);
  const args = { _: ['check', FILE], cwd: root, now: '2026-06-01', check: true };
  assert.equal(await checkCommand(args), 0, output.stderr);
  assert.match(output.stdout, /^VERIFY +src\/a\.lua:1 pinned .*verification required: dep 1\.2\.3; the ledger is too large to replay\)/m);
  assert.match(output.stdout, /1 to verify$/m);
  output.stdout = '';
  assert.equal(await checkCommand({ ...args, report: true }), 0, output.stderr);
  assert.match(output.stdout, /^\| src\/a\.lua:1 pinned .*verification required; the ledger is too large to replay \|$/m);
  output.stdout = '';
  assert.equal(await checkCommand({ ...args, json: true }), 0, output.stderr);
  const { rows: [pinned, unpinned], summary } = JSON.parse(output.stdout);
  assert.equal(pinned.approval, 'pending');
  assert.equal(pinned.verification, 'required');
  assert.equal(pinned.verificationReason, 'the ledger is too large to replay');
  assert.equal(unpinned.verification, undefined);
  assert.equal(summary.verify, 1);
  assert.deepEqual(readFileSync(ledger), before);
});

test('a fresh recorded pin leaves the plain summary unchanged', t => {
  const { root } = fixture(t);
  record(root);
  assert.equal(check(root, FILE).stdout, CLEAN_SUMMARY);
});

test('JSON reports the approval and verification from a passing record', t => {
  const { root } = fixture(t);
  record(root);
  const { rows: [pinned, unpinned], summary } = JSON.parse(check(root, FILE, '--json').stdout);
  assert.equal(pinned.status, 'ok');
  assert.equal(pinned.verification, 'recorded');
  assert.equal(pinned.approval, 'approved');
  assert.equal(unpinned.approval, 'approved');
  assert.equal(Object.hasOwn(unpinned, 'verification'), false);
  assert.equal(summary.verify, 0);
});

test('JSON reports pending approval and required verification before a record', t => {
  const { root } = fixture(t);
  const { rows: [pinned], summary } = JSON.parse(check(root, FILE, '--json').stdout);
  assert.equal(pinned.verification, 'required');
  assert.equal(pinned.approval, 'pending');
  assert.equal(summary.verify, 1);
});

test('an unrecorded stale pin retains its stale reason and requires verification', t => {
  const { root } = fixture(t);
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0.0\n');
  const result = check(root, FILE, '--check');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout.split('\n')[0], 'STALE     src/a.lua:1 pinned  2026-01-01-fx-doc  (dep 1.2.3 -> 2.0.0; verification required)');
  const { rows: [pinned] } = JSON.parse(check(root, FILE, '--json').stdout);
  assert.equal(pinned.status, 'stale');
  assert.equal(pinned.reason, 'dep 1.2.3 -> 2.0.0');
  assert.equal(pinned.verification, 'required');
});

test('a stale pin retains verification recorded for its pinned version', t => {
  const { root } = fixture(t);
  record(root);
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0.0\n');
  const { rows: [pinned] } = JSON.parse(check(root, FILE, '--json').stdout);
  assert.equal(pinned.verification, 'recorded');
  assert.equal(check(root, FILE).stdout.split('\n')[0], 'STALE     src/a.lua:1 pinned  2026-01-01-fx-doc  (dep 1.2.3 -> 2.0.0)');
});

test('the Markdown report adds required verification in the pin row last column', t => {
  const { root } = fixture(t);
  const row = check(root, FILE, '--report').stdout.split('\n').find(line => line.startsWith('| src/a.lua:1 '));
  assert.equal(row, '| src/a.lua:1 pinned | 2026-01-01-fx-doc | ok | 2026-01-01-fx-doc (slow); verification required |');
});

test('a positional code file with no ledger root reports pending approval and required verification', t => {
  const { root, cfg, draft } = fixture(t);
  const outside = tmpVault('rv-check-verification-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const file = relative(root, join(outside, 'outside.lua'));
  writeFileSync(join(outside, 'outside.lua'), draft);
  cfg.code.globs.push(file);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  const result = check(root, file, '--json');
  assert.equal(result.status, 0, result.stderr);
  const { rows: [pinned] } = JSON.parse(result.stdout);
  assert.equal(pinned.file, file.replace(/\\/g, '/'));
  assert.equal(pinned.approval, 'pending');
  assert.equal(pinned.verification, 'required');
});

test('check leaves the claims ledger untouched whether it exists or not', t => {
  const { root, ledger } = fixture(t);
  assert.equal(check(root, FILE).status, 0);
  assert.equal(existsSync(ledger), false);
  record(root);
  const before = readFileSync(ledger);
  assert.equal(check(root, FILE, '--json').status, 0);
  assert.deepEqual(readFileSync(ledger), before);
});

test('prose rows keep their existing plain text and JSON bytes', t => {
  const { root, cfg } = fixture(t);
  delete cfg.code;
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'docs', 'd.md'), 'See 2026-01-01-fx-doc and 2026-01-01-fx-missing.\n');
  assert.equal(check(root, 'docs/d.md').stdout, 'UNCOVERED docs/d.md  2026-01-01-fx-missing\ncheck: 1 file(s); 1 ok, 0 stale, 1 uncovered\n');
  assert.equal(check(root, 'docs/d.md', '--json').stdout, `{
  "generated": "2026-06-01",
  "summary": {
    "files": 1,
    "ok": 1,
    "stale": 0,
    "uncovered": 1
  },
  "rows": [
    {
      "file": "docs/d.md",
      "type": "id",
      "value": "2026-01-01-fx-doc",
      "status": "ok",
      "id": "2026-01-01-fx-doc",
      "volatility": "slow"
    },
    {
      "file": "docs/d.md",
      "type": "id",
      "value": "2026-01-01-fx-missing",
      "status": "uncovered"
    }
  ],
  "skipped": []
}`);
});

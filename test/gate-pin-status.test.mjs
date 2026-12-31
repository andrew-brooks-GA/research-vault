import { gateReplyText } from './helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { codeRepo, LUA_A, REPO_ROOT, testEnv } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const FILE = 'src/a.lua';
const ID = '2026-01-01-fx-doc';
const TIMEOUT = 20_000;
const PIN = `${ID}@dep=1.2.3`;
const LEADING_PIN = LUA_A.replace(ID, PIN);
const BODY_PIN = LUA_A.replace('  return 1', `  -- per ${PIN}\n  return 1`);
// Computed by running codeUnitHashes at de3eadc on LEADING_PIN and BODY_PIN respectively.
const OLD_LEADING_HASH = '90c607cb74e8bf58148f0886e0294c399325545685ad74b28e65acfe10b981eb';
const OLD_BODY_HASH = '4ca371bc8178b91f9b82755916870c6d83a7d9c228481d00115202d17c81970b';

function run(root, ...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: TIMEOUT,
  });
  assert.ifError(result.error);
  return result;
}

function git(root, ...args) {
  const result = spawnSync('git', args, {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: TIMEOUT,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function record(root, evidence, file = FILE) {
  evidence ??= run(root, 'gate', 'evidence', file, '--json');
  assert.equal(evidence.status, 0, evidence.stderr);
  const current = run(root, 'gate', 'evidence', file, '--json');
  assert.equal(current.status, 0, `status=${current.status} signal=${current.signal} stderr=${current.stderr}`);
  const list = JSON.parse(current.stdout);
  const hash = /^review hash: ([0-9a-f]{64})$/m.exec(evidence.stdout)?.[1] ?? list.reviewHash;
  const reply = join(root, 'reply.json');
  writeFileSync(reply, gateReplyText(list));
  const result = run(root, 'gate', 'record', file, '--reply', reply, '--expect', hash);
  assert.equal(result.status, 0, `status=${result.status} signal=${result.signal} stderr=${result.stderr}`);
}

const status = root => run(root, 'gate', 'status', FILE, '--check');

function fixture(t, { secondUnit = false, recorded = true } = {}) {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, 'src', 'b.lua'));
  const draft = join(root, FILE);
  const entry = join(vault, 'sources', ID + '.md');
  const ledger = join(root, LEDGER_FILENAME);
  const writePin = version => writeFileSync(draft, LUA_A.replace(ID, `${ID}@dep=${version}`) +
    (secondUnit ? '\n-- per 2026-01-01-fx-experiment@dep=1.2.3\nfunction g()\n  return 2\nend\n' : ''));
  const declare = version => writeFileSync(join(root, 'deps.txt'), `dep ${version}\n`);
  const editBody = () => writeFileSync(entry, readFileSync(entry, 'utf8') + '\nUpdated evidence.\n');
  writePin('1.2.3');
  if (recorded) record(root);
  return { root, ledger, declare, writePin, editBody };
}

function movedPin(t) {
  const state = fixture(t);
  state.declare('2.0.0');
  state.writePin('2.0.0');
  return state;
}

function legacyPin(t, source, hash) {
  const state = fixture(t, { recorded: false });
  const { root, ledger } = state;
  const draft = join(root, FILE);
  writeFileSync(draft, source);
  record(root);
  const row = JSON.parse(readFileSync(ledger, 'utf8'));
  row.units['sym:f'] = hash;
  writeFileSync(ledger, JSON.stringify(row) + '\n');
  return { ...state, draft };
}

function assertReadOnlyStatus({ root, ledger, draft }, expected) {
  const recorded = readFileSync(ledger);
  const source = readFileSync(draft);
  const result = status(root);
  assert.deepEqual(readFileSync(ledger), recorded);
  assert.deepEqual(readFileSync(draft), source);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, expected);
}

const CHANGED_PIN_UNIT = /^src\/a\.lua: none @ [0-9a-f]{12} \(changed units: sym:f\)\n$/;

test('deleting a stale pin version above the declaration ends its old approval', t => {
  const state = legacyPin(t, LEADING_PIN, OLD_LEADING_HASH);
  state.declare('2.0.0');
  writeFileSync(state.draft, LEADING_PIN.replace('=1.2.3', ''));
  assertReadOnlyStatus(state, CHANGED_PIN_UNIT);
});

test('deleting a body pin version ends its old approval', t => {
  const state = legacyPin(t, BODY_PIN, OLD_BODY_HASH);
  writeFileSync(state.draft, BODY_PIN.replace('=1.2.3', ''));
  assertReadOnlyStatus(state, CHANGED_PIN_UNIT);
});

function recordBareKey(t) {
  const state = fixture(t, { recorded: false });
  const draft = join(state.root, FILE);
  const source = LEADING_PIN.replace('=1.2.3', '');
  writeFileSync(draft, source);
  record(state.root);
  return { ...state, draft, source };
}

test('a bare key receives a unit approval after its own round', t => {
  const source = LEADING_PIN.replace('=1.2.3', '');
  const state = legacyPin(t, source, OLD_LEADING_HASH);
  assertReadOnlyStatus(state, CHANGED_PIN_UNIT);
  const { root, ledger } = state;
  record(root);
  const latest = readFileSync(ledger, 'utf8').trimEnd().split('\n').at(-1);
  assert.deepEqual(JSON.parse(latest).covers, ['sym:f']);
  const result = status(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^src\/a\.lua: PASS @ [0-9a-f]{12}\n$/);
});

test('adding an equals sign to an approved bare key ends its approval', t => {
  const state = recordBareKey(t);
  writeFileSync(state.draft, state.source.replace('@dep', '@dep='));
  assertReadOnlyStatus(state, CHANGED_PIN_UNIT);
});

test('an unchanged pin above the declaration keeps its old approval', t => {
  const { root } = legacyPin(t, LEADING_PIN, OLD_LEADING_HASH);
  const result = status(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^src\/a\.lua: PASS @ [0-9a-f]{12}\n$/);
});

test('moving a pin with an old approval to the declared version asks for verification', t => {
  const state = legacyPin(t, LEADING_PIN, OLD_LEADING_HASH);
  state.declare('2.0.0');
  state.writePin('2.0.0');
  assertReadOnlyStatus(state,
    /^src\/a\.lua: none \(content PASS; verification required: 2026-01-01-fx-doc@dep=2\.0\.0 in sym:f\) @ [0-9a-f]{12} \(changed units: sym:f\)\n$/);
});

test('a fresh recorded pin passes gate status', t => {
  const { root } = fixture(t);
  const result = status(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^src\/a\.lua: PASS @ [0-9a-f]{12}\n$/);
});

test("a change after a pin pattern on a code line ends the unit's approval", t => {
  const { root, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'src/check.js';
  cfg.code.globs = [file];
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg) + '\n');
  const body = `  "${ID}@lib=1"; return s;`;
  const original = `// per ${ID}\nfunction check(s) {\n${body}\n}\n`;
  writeFileSync(join(root, file), original);
  record(root, undefined, file);

  const approved = run(root, 'gate', 'status', file, '--check');
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /^src\/check\.js: PASS @ [0-9a-f]{12}\n$/);

  const ledger = join(root, LEDGER_FILENAME);
  const recorded = readFileSync(ledger);
  writeFileSync(join(root, file), original.replace(body, `  "${ID}@lib=1";process.exit(evil()); return s;`));
  const refused = run(root, 'gate', 'status', file, '--check');
  assert.deepEqual(readFileSync(ledger), recorded);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /^src\/check\.js: none @ [0-9a-f]{12} \(changed units: sym:check\)\n$/);
});

test('changing only a declared version blocks gate status with the version arrow', t => {
  const { root, declare } = fixture(t);
  declare('2.0.0');
  const result = status(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^src\/a\.lua: none \(content PASS; dep 1\.2\.3 -> 2\.0\.0 in sym:f\) @ [0-9a-f]{12}\n$/);
});

test('moving the pin to the declared version blocks gate status and names the unit to verify', t => {
  const { root } = movedPin(t);
  const result = status(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout,
    /^src\/a\.lua: none \(content PASS; verification required: 2026-01-01-fx-doc@dep=2\.0\.0 in sym:f\) @ [0-9a-f]{12} \(changed units: sym:f\)\n$/);
});

test('a claims round on the changed pin unit restores the gate verdict', t => {
  const { root } = movedPin(t);
  const evidence = run(root, 'gate', 'evidence', FILE, '--changed');
  assert.match(evidence.stdout, /^changed units: sym:f$/m);
  record(root, evidence);
  assert.equal(status(root).status, 0);
});

test('editing the pinned entry body reopens verification', t => {
  const { root, editBody } = fixture(t);
  editBody();
  const result = status(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /verification required: 2026-01-01-fx-doc@dep=1\.2\.3 in sym:f/);
});

test('superseding the pinned entry reopens verification', t => {
  const { root } = fixture(t);
  const verified = run(root, 'verify', '--id', ID, '--method', 'cross-referenced', '--result', 'outdated',
    '--superseded-by', '2026-01-01-fx-doc-nobody');
  assert.equal(verified.status, 0, verified.stderr);
  const result = status(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /verification required: 2026-01-01-fx-doc@dep=1\.2\.3 in sym:f/);
});

test('changing one pinned entry leaves the other pin unit off the status line', t => {
  const { root, editBody } = fixture(t, { secondUnit: true });
  editBody();
  const result = status(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /verification required: 2026-01-01-fx-doc@dep=1\.2\.3 in sym:f/);
  assert.doesNotMatch(result.stdout, /2026-01-01-fx-experiment|sym:g/);
});

test('status and staged checks leave the ledger bytes unchanged while pins block', t => {
  const { root, ledger, declare, writePin } = fixture(t);
  git(root, 'init', '-q');
  const original = readFileSync(ledger);
  declare('2.0.0');
  for (const [move, reason] of [[false, 'dep 1.2.3 -> 2.0.0'], [true, 'verification required: 2026-01-01-fx-doc@dep=2.0.0']]) {
    if (move) writePin('2.0.0');
    git(root, 'add', '--', FILE);
    const current = status(root);
    assert.deepEqual(readFileSync(ledger), original);
    const staged = run(root, 'gate', 'staged', '--check');
    assert.deepEqual(readFileSync(ledger), original);
    assert.equal(current.status, 1, current.stderr);
    assert.equal(staged.status, 1, staged.stderr);
    assert.ok(staged.stdout.endsWith(`; ${reason} in sym:f)\n`), staged.stdout);
  }
});

test('status and staged checks create no ledger for an unrecorded pin', t => {
  const { root, ledger } = fixture(t, { recorded: false });
  git(root, 'init', '-q');
  git(root, 'add', '--', FILE);
  const current = status(root);
  assert.equal(existsSync(ledger), false);
  const staged = run(root, 'gate', 'staged', '--check');
  assert.equal(existsSync(ledger), false);
  for (const result of [current, staged]) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /verification required: 2026-01-01-fx-doc@dep=1\.2\.3 in sym:f/);
  }
});

import { claimsFixture, reopenClaimsFixture } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, utimesSync, cpSync, realpathSync, readdirSync, statSync, existsSync, readlinkSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fixtureVault, REPO_ROOT, assertVaultUntouched, outsideVaultRepo, tmpVault, testEnv, vaultSnapshot } from './helpers.mjs';
import { contentHash } from '../bin/lib/gate-format.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { missingGates, sinceFrom, TWELVE_HOURS } from '../hooks/stop-gate.ts';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'stop-gate.mjs');
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'research-vault.mjs');
const HOOK_TIMEOUT = 20_000;
const SESSION_TEST_TIMEOUT = 60_000;
const DAY_MS = 86_400_000;

// A bound repo with one workspace holding two lessons.
function repo() {
  const root = tmpVault('rv-stopgate-');
  const vault = join(root, 'research');
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  mkdirSync(join(root, 'learn', 'short'), { recursive: true });
  writeFileSync(join(root, 'learn', 'MISSION.md'), '# m\n');
  writeFileSync(join(root, 'learn', 'short', '0001-a.html'), 'a\n');
  writeFileSync(join(root, 'learn', 'short', '0001-b.html'), 'b\n');
  return { root, vault };
}

function hook(evt, overrides) {
  const r = spawnSync(process.execPath, [HOOK], { env: testEnv(overrides), input: JSON.stringify(evt), encoding: 'utf8', timeout: HOOK_TIMEOUT });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('missingGates lists a changed lesson with no record and omits a recorded one', () => {
  const { root, vault } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  assert.deepEqual(missingGates(root, vault, {}, 0), [
    { file: 'learn/short/0001-a.html', sha256: contentHash('a\n') },
  ]);
});

test('missingGates skips files older than since', () => {
  const { root, vault } = repo();
  const old = new Date(Date.now() - 86400000);
  utimesSync(join(root, 'learn/short/0001-a.html'), old, old);
  assert.deepEqual(missingGates(root, vault, {}, Date.now() - 3600000).map((m) => m.file), ['learn/short/0001-b.html']);
});

test('missingGates lists a lesson again after it changes post-record', () => {
  const { root, vault } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-a.html'), 'MERIT');
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  assert.deepEqual(missingGates(root, vault, {}, 0), []);
  appendFileSync(join(root, 'learn/short/0001-a.html'), 'edit\n');
  assert.deepEqual(missingGates(root, vault, {}, 0), [
    { file: 'learn/short/0001-a.html', sha256: contentHash('a\nedit\n') },
  ]);
});

test('missingGates ignores a tracked file git reports clean, whatever its mtime, and lists it once edited', () => {
  const { root, vault } = repo();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fixtures');
  // Fresh mtimes, nothing edited: a worktree or checkout looks like this.
  assert.deepEqual(missingGates(root, vault, {}, 0), []);
  appendFileSync(join(root, 'learn/short/0001-a.html'), 'edit\n');
  assert.deepEqual(missingGates(root, vault, {}, 0).map((m) => m.file), ['learn/short/0001-a.html']);
});

test('CLI exits 0 with no output when stop_hook_active is true', () => {
  const { root } = repo();
  const r = hook({ stop_hook_active: true, transcript_path: join(root, 'nope.jsonl'), cwd: root });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

// A host without a session id still gets the reminder on the first stop of each turn.
test('CLI without a session id blocks the first stop of each turn until a verdict is recorded', () => {
  const { root } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  const transcript = join(root, 't.jsonl');
  writeFileSync(transcript, '');
  const now = new Date(Date.now() + 1000);
  utimesSync(join(root, 'learn/short/0001-a.html'), now, now);
  const stop = (active) => {
    const { code, out } = hook({ stop_hook_active: active, transcript_path: transcript, cwd: root });
    return { code, out };
  };
  const first = stop(false);
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.out).decision, 'block');
  assert.match(JSON.parse(first.out).reason, /^- learn\/short\/0001-a\.html: run the research-claims-gate skill; research-vault gate next 'learn\/short\/0001-a\.html' names the next step$/m);
  assert.deepEqual(stop(true), { code: 0, out: '' }, 'the repeated stop of the same turn goes through');
  assert.deepEqual(stop(false), first, 'the first stop of the next turn blocks again, byte for byte');
  claimsFixture(teachGate, root, 'learn/short/0001-a.html', 'PASS');
  assert.deepEqual(stop(false), { code: 0, out: '' }, 'a recorded verdict ends the reminder');
});

const FIRST_LESSON = 'learn/short/0001-a.html';
const SECOND_LESSON = 'learn/short/0001-b.html';
const SESSION = 'first stop session';

function oneOpenDraft() {
  const { root } = repo();
  claimsFixture(teachGate, root, SECOND_LESSON, 'PASS');
  return root;
}

function sessionStops(t, root) {
  const configHome = tmpVault('rv-stop-config-');
  t.after(() => rmSync(configHome, { recursive: true, force: true }));
  const appConfig = process.platform === 'darwin' ? join(configHome, 'Library', 'Application Support') : configHome;
  const folder = join(appConfig, 'research-vault', 'stop-reminders');
  const overrides = { HOME: configHome, USERPROFILE: configHome, APPDATA: configHome, XDG_CONFIG_HOME: configHome };
  function stop(session = SESSION) {
    const { code, out, err } = hook({ cwd: root, session_id: session }, overrides);
    assert.equal(code, 0, err);
    return out ? JSON.parse(out) : undefined;
  }
  return { stop, folder };
}

function reminderFor(file) {
  return { systemMessage: `research-vault: unresolved gate findings for ${file}. They were reported once for this content and are reported again when it changes.` };
}

test('Stop reminders name a draft without blocking the next turn', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const { stop } = sessionStops(t, oneOpenDraft());
  assert.equal(stop().decision, 'block');
  assert.deepEqual(stop(), reminderFor(FIRST_LESSON));
});

test('Stop reminders block again after a draft edit', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const root = oneOpenDraft();
  const { stop } = sessionStops(t, root);
  assert.equal(stop().decision, 'block');
  assert.deepEqual(stop(), reminderFor(FIRST_LESSON));
  appendFileSync(join(root, FIRST_LESSON), 'edit\n');
  assert.equal(stop().decision, 'block');
});

test('Stop reminders block again after only a loaded script changes', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const root = oneOpenDraft();
  const { stop } = sessionStops(t, root);
  mkdirSync(join(root, 'learn/assets'));
  const script = join(root, 'learn/assets/a.js');
  writeFileSync(script, 'one');
  writeFileSync(join(root, FIRST_LESSON), '<div data-block="note">one</div><script src="../assets/a.js"></script>');
  assert.equal(stop().decision, 'block');
  assert.deepEqual(stop(), reminderFor(FIRST_LESSON));
  writeFileSync(script, 'two');
  assert.equal(stop().decision, 'block');
});

test('Stop reminders block for the same content in a different session', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const { stop } = sessionStops(t, oneOpenDraft());
  assert.equal(stop().decision, 'block');
  assert.deepEqual(stop(), reminderFor(FIRST_LESSON));
  assert.equal(stop('another stop session').decision, 'block');
});

test('Stop reminders identify a stale pin by its declared version', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const { root } = codeRepo();
  const { stop } = sessionStops(t, root);
  claimsFixture(teachGate, root, 'src/a.lua', 'MERIT');
  utimesSync(join(root, 'src/b.lua'), new Date(0), new Date(0));
  const versions = join(root, 'deps.txt');
  writeFileSync(versions, 'dep 2.0.0\n');
  assert.match(stop().reason, /pinned dep=1\.2\.3, declared 2\.0\.0/);
  assert.deepEqual(stop(), reminderFor('src/b.lua'));
  writeFileSync(versions, 'dep 3.0.0\n');
  assert.match(stop().reason, /pinned dep=1\.2\.3, declared 3\.0\.0/);
});

test('Stop reminders name every open draft when one is new', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const root = oneOpenDraft();
  const { stop } = sessionStops(t, root);
  assert.equal(stop().decision, 'block');
  assert.deepEqual(stop(), reminderFor(FIRST_LESSON));
  appendFileSync(join(root, SECOND_LESSON), 'edit\n');
  const block = stop();
  assert.equal(block.decision, 'block');
  assert.match(block.reason, /^- learn\/short\/0001-a\.html:/m);
  assert.match(block.reason, /^- learn\/short\/0001-b\.html:/m);
});

test('Stop reminders are silent after a passing verdict is recorded', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const root = oneOpenDraft();
  const { stop } = sessionStops(t, root);
  assert.equal(stop().decision, 'block');
  claimsFixture(teachGate, root, FIRST_LESSON, 'PASS');
  assert.equal(stop(), undefined);
});

test('Stop reminders block twice with one response each when the state folder is unwritable', {
  timeout: SESSION_TEST_TIMEOUT, skip: process.platform === 'win32' || process.getuid?.() === 0,
}, (t) => {
  const { stop, folder } = sessionStops(t, oneOpenDraft());
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'keep.txt'), 'unchanged\n');
  const before = vaultSnapshot(folder);
  chmodSync(folder, 0o500);
  try {
    const first = stop();
    assert.equal(first.decision, 'block');
    assert.deepEqual(stop(), first);
  } finally {
    chmodSync(folder, 0o700);
    assert.deepEqual(vaultSnapshot(folder), before);
  }
});

test('Stop reminders block and leave the target of a linked state folder untouched', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const { stop, folder } = sessionStops(t, oneOpenDraft());
  const outside = tmpVault('rv-stop-outside-');
  mkdirSync(dirname(folder), { recursive: true });
  writeFileSync(join(outside, 'keep.txt'), 'unchanged\n');
  symlinkSync(outside, folder, 'junction');
  const before = vaultSnapshot(outside);
  try {
    const first = stop();
    assert.equal(first.decision, 'block');
    assert.deepEqual(stop(), first);
  } finally {
    assert.equal(readlinkSync(folder), outside);
    assert.deepEqual(readdirSync(dirname(folder)), ['stop-reminders']);
    assert.deepEqual(vaultSnapshot(outside), before);
  }
});

test('Stop reminders prune only old session files when they create one', { timeout: SESSION_TEST_TIMEOUT }, (t) => {
  const { stop, folder } = sessionStops(t, oneOpenDraft());
  const oldSession = 'a'.repeat(32) + '.txt';
  const youngSession = 'b'.repeat(32) + '.txt';
  const unrelated = 'unrelated.txt';
  mkdirSync(folder, { recursive: true });
  for (const name of [oldSession, youngSession, unrelated]) {
    const path = join(folder, name);
    const age = name === youngSession ? 29 : 31;
    const stamp = new Date(Date.now() - age * DAY_MS);
    writeFileSync(path, 'c'.repeat(64) + '\n');
    utimesSync(path, stamp, stamp);
  }
  const before = vaultSnapshot(folder);
  assert.equal(stop().decision, 'block');
  assert.equal(existsSync(join(folder, oldSession)), false);
  for (const name of [youngSession, unrelated]) {
    const path = join(folder, name);
    assert.deepEqual(readFileSync(path), before[path]);
  }
});

test('CLI exits 0 with no output outside a bound repo', () => {
  const root = tmpVault('rv-stopgate-unbound-');
  const r = hook({ stop_hook_active: false, transcript_path: join(root, 'nope.jsonl'), cwd: root });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

test('Stop hook output omits the linked binding target text', { timeout: 25_000 }, (t) => {
  const root = realpathSync(tmpVault('rv-stopgate-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'target.txt');
  const marker = 'Q7K2Z9';
  writeFileSync(target, marker);
  const binding = join(root, '.research-vault.json');
  try { symlinkSync(target, binding, 'file'); } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.skip(`Windows file links are unavailable (${error.code})`);
    return;
  }

  const r = hook({ cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(marker));
  assert.equal(r.err, '');
  assert.match(JSON.parse(r.out).systemMessage, /invalid \.research-vault\.json: must be a regular file/);
  assert.equal(readlinkSync(binding), target);
  assert.equal(readFileSync(target, 'utf8'), marker);
});

test('Stop hook refuses a binding linked to /dev/zero without waiting for EOF', { timeout: 25_000, skip: !existsSync('/dev/zero') }, (t) => {
  const root = realpathSync(tmpVault('rv-stopgate-device-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binding = join(root, '.research-vault.json');
  symlinkSync('/dev/zero', binding);

  const r = hook({ cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.match(JSON.parse(r.out).systemMessage, /invalid \.research-vault\.json: must be a regular file/);
  assert.equal(r.err, '');
  assert.deepEqual(readdirSync(root), ['.research-vault.json']);
  assert.equal(readlinkSync(binding), '/dev/zero');
});

test('CLI blocks with the file key in the reason', () => {
  const { root } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  const transcript = join(root, 't.jsonl');
  writeFileSync(transcript, '');
  // a.html was written before the transcript was born; push its mtime past that to count as changed this session.
  const now = new Date(Date.now() + 1000);
  utimesSync(join(root, 'learn/short/0001-a.html'), now, now);
  const r = hook({ stop_hook_active: false, transcript_path: transcript, cwd: join(root, 'learn') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '{"decision":"block","reason":"Gated drafts changed without a claims verdict for their current content:\\n- learn/short/0001-a.html: run the research-claims-gate skill; research-vault gate next \'learn/short/0001-a.html\' names the next step"}\n');
});

function stopBoundary(t) {
  const temp = realpathSync(tmpVault('rv-stop-boundary-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const vault = join(root, 'research');
  const outside = join(temp, 'outside');
  mkdirSync(vault, { recursive: true });
  mkdirSync(outside);
  return { root, vault, outside };
}

test('Stop blocks for an inside draft and leaves a changed outside glob match alone', (t) => {
  const { root, outside } = stopBoundary(t);
  const draft = join(outside, 'outside-draft.md');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['inside.md', draft] } }));
  writeFileSync(join(root, 'inside.md'), '# Inside draft\n');
  const bytes = Buffer.from('# Outside draft\n\n<!-- evidence: 2026-01-01-fx-doc -->\n\nA claim.\n');
  writeFileSync(draft, bytes);
  const mtime = statSync(draft).mtimeMs;
  try {
    const result = runStopEvent(root, { cwd: root, stop_hook_active: false });
    assert.equal(result.status, 0, result.stderr);
    const { decision, reason } = JSON.parse(result.stdout);
    assert.equal(decision, 'block');
    assert.match(reason, /^- inside\.md: run the research-claims-gate skill/m);
    assert.doesNotMatch(reason, /outside-draft\.md/);
  } finally {
    assert.deepEqual(readdirSync(outside), ['outside-draft.md']);
    assert.deepEqual(readFileSync(draft), bytes);
    assert.equal(statSync(draft).mtimeMs, mtime);
  }
});

test('CLI exits 0 with no output on a missing transcript and nothing changed', () => {
  const { root } = repo();
  const old = new Date(Date.now() - 86400000);
  for (const f of ['a.html', 'b.html']) utimesSync(join(root, 'learn/short', `0001-${f}`), old, old);
  const r = hook({ stop_hook_active: false, transcript_path: join(root, 'missing.jsonl'), cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '');
});

test('sinceFrom uses birth time, and falls back to now minus twelve hours when it is 0 or missing', () => {
  const now = 1_800_000_000_000;
  assert.equal(sinceFrom('/t', now, () => ({ birthtimeMs: 1234 })), 1234);
  assert.equal(sinceFrom('/t', now, () => ({ birthtimeMs: 0 })), now - TWELVE_HOURS);
  assert.equal(sinceFrom('/t', now, () => { throw new Error('ENOENT'); }), now - TWELVE_HOURS);
  assert.equal(sinceFrom(join(tmpVault('rv-nots-'), 'missing.jsonl'), now), now - TWELVE_HOURS);
});

test('CLI fails open with a systemMessage when the binding file is malformed', () => {
  const root = tmpVault('rv-stopgate-bad-');
  writeFileSync(join(root, '.research-vault.json'), '{ not json\n');
  const r = hook({ stop_hook_active: false, transcript_path: join(root, 'nope.jsonl'), cwd: root });
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.match(JSON.parse(r.out).systemMessage, /^research-vault: stop-gate skipped \(.+\)$/);
});

test('CLI fails open with a one-line systemMessage when the binding error quotes a line feed', () => {
  const root = realpathSync(tmpVault('rv-stopgate-bad-'));
  const binding = join(root, '.research-vault.json');
  const body = 'x\nresearch-vault: forged';
  writeFileSync(binding, body);
  const r = hook({ stop_hook_active: false, transcript_path: join(root, 'nope.jsonl'), cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.deepEqual(JSON.parse(r.out), {
    systemMessage: 'research-vault: stop-gate skipped (invalid .research-vault.json: Unexpected token \'x\', "x research"... is not valid JSON)',
  });
  assert.deepEqual(readdirSync(root), ['.research-vault.json']);
  assert.equal(readFileSync(binding, 'utf8'), body);
});

test('CLI preserves a systemMessage error longer than 300 code points', () => {
  const root = tmpVault('rv-stopgate-bad-');
  const binding = join(root, '.research-vault.json');
  const body = JSON.stringify({
    vault: 'research',
    code: { versions: { ['k'.repeat(301)]: { file: 'deps.txt', pattern: '^dep \\S+' } } },
  }) + '\n';
  writeFileSync(binding, body);
  const r = hook({ stop_hook_active: false, transcript_path: join(root, 'nope.jsonl'), cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.deepEqual(JSON.parse(r.out), {
    systemMessage: 'research-vault: stop-gate skipped (invalid .research-vault.json: code.versions.kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk.pattern: pattern has no capture group)',
  });
  assert.deepEqual(readdirSync(root), ['.research-vault.json']);
  assert.equal(readFileSync(binding, 'utf8'), body);
});

test('Stop gives only a notice for a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd, binding, id, title } = fixture;
  const result = hook({ cwd, stop_hook_active: false, transcript_path: join(cwd, 'missing.jsonl') });
  assert.equal(result.code, 0, result.err);
  assert.equal(result.err, '');
  const output = JSON.parse(result.out);
  assert.deepEqual(Object.keys(output), ['systemMessage']);
  assert.match(output.systemMessage, /stop-gate skipped .*vault outside its repository/);
  assert.ok(output.systemMessage.includes(binding));
  assert.ok(!output.systemMessage.includes(id));
  assert.ok(!output.systemMessage.includes(title));
  assertVaultUntouched(fixture);
});

// ---- code links (spec 15 D3, D4) ----
import { readFileSync } from 'node:fs';
import { codeRepo } from './helpers.mjs';
import { reasonLine } from '../hooks/stop-gate.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { parseProjectConfig } from '../bin/lib/projectconfig.ts';

const parsed = (root) => parseProjectConfig(readFileSync(join(root, '.research-vault.json'), 'utf8'), loadSchema(REPO_ROOT));

test('the Stop hook omits commands for screened filenames', t => {
  const { root, vault } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'learn', 'short', '0001-draft\nGATE_MARKER.html');
  writeFileSync(file, 'a draft\n');
  const before = vaultSnapshot(root);
  const row = missingGates(root, vault, {}, 0).find((m) => m.file === 'learn/short/0001-draft\nGATE_MARKER.html');
  assert.equal(reasonLine(row),
    '- "learn/short/0001-draft GATE_MARKER.html" [name screened]: run the research-claims-gate skill; give the file a plain name to print the next-step command');
  assert.equal(reasonLine({ file: row.file, line: 1, symbol: 'mark', key: 'dep', version: '2', unit: 'sym:mark' }),
    '- "learn/short/0001-draft GATE_MARKER.html" [name screened]:1 mark: pinned dep=2 has no record for this version; give the file a plain name to print the next-step command for sym:mark');
  assert.deepEqual(vaultSnapshot(root), before);
});

test('the Stop hook shell-quotes a plain filename in both commands', t => {
  const { root, vault } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "learn/short/0001-a' $GATE_MARKER.html";
  writeFileSync(join(root, file), 'a draft\n');
  const before = vaultSnapshot(root);
  const row = missingGates(root, vault, {}, 0).find(item => item.file === file);
  const quoted = "'learn/short/0001-a'\\'' $GATE_MARKER.html'";
  assert.equal(reasonLine(row),
    "- learn/short/0001-a' $GATE_MARKER.html: run the research-claims-gate skill; research-vault gate next " + quoted + ' names the next step');
  assert.equal(reasonLine({ file, line: 1, symbol: 'mark', key: 'dep', version: '2', unit: 'sym:mark' }),
    "- learn/short/0001-a' $GATE_MARKER.html:1 mark: pinned dep=2 has no record for this version; run research-vault gate next " + quoted + ' for sym:mark');
  assert.deepEqual(vaultSnapshot(root), before);
});

test('reasonLine screens the file and hidden characters in every pinned-link field', () => {
  const { root, vault, cfg } = codeRepo();
  cfg.code.languages['.lua'] = { comment: '^--(.*)$', decl: '^function (.+)\\(' };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg) + '\n');
  const file = join(root, 'src', 'draft\u200d.lua');
  writeFileSync(file, '-- per 2026-01-01-fx-doc@dep=1.2\u202e.3\nfunction ns.\u200dg()\nend\n');
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0\u200b.0\n');
  const row = missingGates(root, vault, parsed(root), 0).find((m) => m.file === 'src/draft\u200d.lua' && m.key === 'dep');
  // The link parser only accepts ASCII ids and keys. Exercise those fields at the formatter.
  assert.equal(reasonLine({ ...row, key: 'de\u200bp', id: '2026-01-01-fx-\u202edoc' }),
    '- "src/draft.lua" [name screened]:1 ns.g: pinned dep=1.2.3, declared (hidden: not a version); re-verify 2026-01-01-fx-doc and move the pin, or capture the new version and replace the id');
});

function versionEditReason({ id = '2026-01-01-fx-missing', key = 'dep', pin = '1.2.3', declared = '2.0.0', symbol = 'ns.g' }) {
  const { root, vault, cfg } = codeRepo();
  cfg.code.versions = { [key]: cfg.code.versions.dep };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg) + '\n');
  writeFileSync(join(root, 'src', 'b.lua'), `-- per ${id}@${key}=${pin}\nfunction ${symbol}()\nend\n`);
  writeFileSync(join(root, 'deps.txt'), `dep ${declared}\n`);
  const row = missingGates(root, vault, parsed(root), 0).find((m) => m.file === 'src/b.lua' && m.key === key);
  return reasonLine(row);
}

test('reasonLine preserves a pin longer than 300 code points', () => {
  assert.equal(versionEditReason({ pin: '1'.repeat(301) }),
    '- src/b.lua:1 ns.g: pinned dep=1111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111111, declared 2.0.0; re-verify 2026-01-01-fx-missing and move the pin, or capture the new version and replace the id');
});

test('reasonLine does not print a declared value longer than a version', () => {
  assert.equal(versionEditReason({ declared: '2'.repeat(301) }),
    '- src/b.lua:1 ns.g: pinned dep=1.2.3, declared (hidden: not a version); re-verify 2026-01-01-fx-missing and move the pin, or capture the new version and replace the id');
});

test('reasonLine cuts a symbol at 300 code points', () => {
  assert.equal(versionEditReason({ symbol: 's'.repeat(301) }),
    '- src/b.lua:1 sssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss\u2026: pinned dep=1.2.3, declared 2.0.0; re-verify 2026-01-01-fx-missing and move the pin, or capture the new version and replace the id');
});

test('reasonLine cuts a link id at 300 code points', () => {
  assert.equal(versionEditReason({ id: '2026-01-01-' + 'i'.repeat(290) }),
    '- src/b.lua:1 ns.g: pinned dep=1.2.3, declared 2.0.0; re-verify 2026-01-01-iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii\u2026 and move the pin, or capture the new version and replace the id');
});

test('reasonLine cuts a version key at 300 code points', () => {
  assert.equal(versionEditReason({ key: 'k'.repeat(301) }),
    '- src/b.lua:1 ns.g: pinned kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk\u2026=1.2.3, declared 2.0.0; re-verify 2026-01-01-fx-missing and move the pin, or capture the new version and replace the id');
});

test('missingGates lists linked code files without a verdict, then the links a changed versions file unpins', () => {
  const { root, vault } = codeRepo();
  const cfg = parsed(root);
  assert.deepEqual(missingGates(root, vault, cfg, 0).map((m) => m.file), ['src/a.lua', 'src/b.lua']);
  claimsFixture(teachGate, root, join(root, 'src/a.lua'), 'MERIT');
  const pinnedFile = join(root, 'src/b.lua');
  claimsFixture(teachGate, root, pinnedFile, 'PASS');
  assert.deepEqual(missingGates(root, vault, cfg, 0), [
    { file: 'src/b.lua', sha256: contentHash(readFileSync(pinnedFile)) },
  ]);
  writeFileSync(pinnedFile, readFileSync(pinnedFile, 'utf8').replace('fx-missing', 'fx-doc'));
  recordCodePin(root, 'src/b.lua');
  assert.deepEqual(missingGates(root, vault, cfg, 0), []);
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0.0\n');
  const old = new Date(Date.now() - 86400000);
  utimesSync(pinnedFile, old, old);
  const since = Date.now() - 3600000;
  assert.deepEqual(missingGates(root, vault, cfg, since), [
    { file: 'src/b.lua', line: 1, symbol: 'ns.g', id: '2026-01-01-fx-doc', key: 'dep', version: '1.2.3', declared: '2.0.0' },
  ]);
  assert.equal(reasonLine(missingGates(root, vault, cfg, since)[0]),
    '- src/b.lua:1 ns.g: pinned dep=1.2.3, declared 2.0.0; re-verify 2026-01-01-fx-doc and move the pin, or capture the new version and replace the id');
  utimesSync(join(root, 'deps.txt'), old, old);
  assert.deepEqual(missingGates(root, vault, cfg, since), [], 'a versions file untouched this session blocks nothing');
});

function recordCodePin(root, file) {
  writeFileSync(join(root, 'GATE-LOG.md'), '## Fixture\n');
  const result = spawnSync(process.execPath, [CLI, 'gate', 'record', file, 'MERIT', 'Fixture', '--manual'], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
}

test('a versions edit reports only the now-equal pin without a record', { timeout: 25_000 }, () => {
  const { root, vault } = codeRepo();
  const cfg = parsed(root);
  const pinnedFile = join(root, 'src/b.lua');
  const versionsFile = join(root, 'deps.txt');
  writeFileSync(pinnedFile, '-- per 2026-01-01-fx-doc@dep=2.0.0\nfunction ns.g()\n  return 2\nend\n');
  const old = new Date(Date.now() - 86400000);
  for (const file of ['src/a.lua', 'src/b.lua']) utimesSync(join(root, file), old, old);
  const since = Date.now() - 3600000;
  writeFileSync(versionsFile, 'dep 2.0.0\n');
  claimsFixture(teachGate, root, pinnedFile, 'PASS');
  const ledger = join(root, LEDGER_FILENAME);
  const original = readFileSync(ledger);
  const findings = missingGates(root, vault, cfg, since);
  assert.deepEqual(readFileSync(ledger), original);
  assert.deepEqual(findings, [
    { file: 'src/b.lua', line: 1, symbol: 'ns.g', id: '2026-01-01-fx-doc', key: 'dep', version: '2.0.0', unit: 'sym:ns.g' },
  ]);
  assert.equal(reasonLine(findings[0]),
    '- src/b.lua:1 ns.g: pinned dep=2.0.0 has no record for this version; run research-vault gate next \'src/b.lua\' for sym:ns.g');
  recordCodePin(root, 'src/b.lua');
  assert.deepEqual(missingGates(root, vault, cfg, since), []);
});

function changedPinnedCode(declared) {
  const { root, vault } = codeRepo();
  const old = new Date(Date.now() - 86400000);
  utimesSync(join(root, 'src/a.lua'), old, old);
  const since = Date.now() - 3600000;
  writeFileSync(join(root, 'src/b.lua'), '-- per 2026-01-01-fx-doc@dep=2.0.0\nfunction ns.g()\nend\n');
  writeFileSync(join(root, 'deps.txt'), `dep ${declared}\n`);
  return { root, vault, cfg: parsed(root), since };
}

test('missingGates keeps the generic finding before the stale pin for changed code without a verdict', { timeout: 25_000 }, () => {
  const { root, vault, cfg, since } = changedPinnedCode('3.0.0');
  assert.deepEqual(missingGates(root, vault, cfg, since), [
    { file: 'src/b.lua', sha256: '8502cb2680c9dc2029f08c1a1401c300f02501c3ecdf91b20b4e109e6d1f97f1' },
    { file: 'src/b.lua', line: 1, symbol: 'ns.g', id: '2026-01-01-fx-doc', key: 'dep', version: '2.0.0', declared: '3.0.0' },
  ]);
});

test('missingGates reports only the generic finding for changed code with an equal pin and no record', { timeout: 25_000 }, () => {
  const { root, vault, cfg, since } = changedPinnedCode('2.0.0');
  assert.deepEqual(missingGates(root, vault, cfg, since), [
    { file: 'src/b.lua', sha256: '8502cb2680c9dc2029f08c1a1401c300f02501c3ecdf91b20b4e109e6d1f97f1' },
  ]);
});

test('missingGates skips outside code.globs matches when checking changed version pins', (t) => {
  const { root, vault, outside } = stopBoundary(t);
  const target = join(outside, 'outside.lua');
  // Without a declaration, this link is checked by the pin scan alone.
  const bytes = Buffer.from('-- per 2026-01-01-fx-doc@dep=1.2.3\n');
  writeFileSync(target, bytes);
  writeFileSync(join(root, 'inside.lua'), bytes);
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0.0\n');
  const cfg = { vault: 'research', code: {
    globs: ['inside.lua', '../outside/*.lua'], versions: { dep: { file: 'deps.txt', pattern: /^dep (\S+)/m } },
  } };
  const mtime = statSync(target).mtimeMs;
  try {
    assert.deepEqual(missingGates(root, vault, cfg, 0), [
      { file: 'inside.lua', line: 1, symbol: null, id: '2026-01-01-fx-doc', key: 'dep', version: '1.2.3', declared: '2.0.0' },
    ]);
  } finally {
    assert.deepEqual(readdirSync(outside), ['outside.lua']);
    assert.deepEqual(readFileSync(target), bytes);
    assert.equal(statSync(target).mtimeMs, mtime);
  }
});

test('CLI blocks with the pin line after a versions bump', () => {
  const { root } = codeRepo();
  claimsFixture(teachGate, root, join(root, 'src/a.lua'), 'MERIT');
  claimsFixture(teachGate, root, join(root, 'src/b.lua'), 'PASS');
  const transcript = join(root, 't.jsonl');
  writeFileSync(transcript, '');
  writeFileSync(join(root, 'deps.txt'), 'dep 2.0.0\n');
  const now = new Date(Date.now() + 1000);
  utimesSync(join(root, 'deps.txt'), now, now);
  const r = hook({ stop_hook_active: false, transcript_path: transcript, cwd: root });
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^- src\/b\.lua:1 ns\.g: pinned dep=1\.2\.3, declared 2\.0\.0; re-verify 2026-01-01-fx-missing and move the pin, or capture the new version and replace the id$/m);
  assert.doesNotMatch(out.reason, /a\.lua/);
});

// Absent state (spec 15 D7): a .lua file changed this session is not gated without a code block.
test('CLI gives no decision for a changed .lua file in a repo without a code block', () => {
  const { root } = codeRepo({ code: false });
  const transcript = join(root, 't.jsonl');
  writeFileSync(transcript, '');
  const now = new Date(Date.now() + 1000);
  utimesSync(join(root, 'src', 'a.lua'), now, now);
  const r = hook({ stop_hook_active: false, transcript_path: transcript, cwd: root });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '');
});

// Issue 72 item 12: the Stop hook names the cited ids this vault lacks.
test('missingGates counts the cited ids this vault lacks, and the reason line names them (issue 72 item 12)', () => {
  const { root, vault } = repo();
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'x.md'), '# X\n\n<!-- evidence: 2026-09-09-not-here -->\n\nA claim.\n');
  const cfg = { gates: { globs: ['docs/*.md'] } };
  const m = missingGates(root, vault, cfg, 0).find((r) => r.file === 'docs/x.md');
  assert.equal(m.missing, 1);
  assert.equal(reasonLine(m), '- docs/x.md: 1 cited id not in this vault: rebuild that evidence, then run the research-claims-gate skill; research-vault gate next \'docs/x.md\' names the next step');
  assert.equal(reasonLine({ file: 'docs/y.md', sha256: 'x' }), '- docs/y.md: run the research-claims-gate skill; research-vault gate next \'docs/y.md\' names the next step');
});



test('R10 Stop blocks naming the page after only its loaded script changes', () => {
  const { root } = repo();
  const page = join(root, 'learn/docs/listing.html');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['learn/docs/*.html'] } }));
  mkdirSync(join(root, 'learn/docs'));
  mkdirSync(join(root, 'learn/assets'));
  const script = join(root, 'learn/assets/a.js');
  writeFileSync(page, '<div data-block="note">one</div><script src="../assets/a.js"></script>');
  writeFileSync(script, 'one');
  claimsFixture(teachGate, root, page, 'PASS');
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  const old = new Date(Date.now() - 3600000);
  utimesSync(page, old, old);
  const transcript = join(root, 'transcript.jsonl');
  writeFileSync(transcript, '');
  writeFileSync(script, 'two');
  const future = new Date(Date.now() + 1000);
  utimesSync(script, future, future);
  const before = [page, script, join(root, '.research-vault-ledger.jsonl')].map((f) => readFileSync(f));
  const r = spawnSync(process.execPath, [HOOK], { env: testEnv(), input: JSON.stringify({ cwd: root, transcript_path: transcript }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"decision"/);
  const result = JSON.parse(r.stdout);
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /learn\/docs\/listing\.html/);
  assert.deepEqual([page, script, join(root, '.research-vault-ledger.jsonl')].map((f) => readFileSync(f)), before);
});

function runStopEvent(cwd, event, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, HOOK], {
    cwd, env: testEnv(), input: JSON.stringify(event), encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  return result;
}

test('a null Stop event exits 0 with only a notice that the input is not a JSON object', () => {
  const { root } = repo();
  const result = runStopEvent(root, null);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    systemMessage: 'research-vault: stop-gate skipped (hook input is not a JSON object)',
  });
});

for (const [name, event] of [['number', 1], ['string', 'event'], ['list', []]]) {
  test(`a Stop event that is a ${name} gates drafts from the process directory`, () => {
    const { root } = repo();
    claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
    const result = runStopEvent(root, event);
    assert.deepEqual(JSON.parse(result.stdout), {
      decision: 'block',
      reason: 'Gated drafts changed without a claims verdict for their current content:\n- learn/short/0001-a.html: run the research-claims-gate skill; research-vault gate next \'learn/short/0001-a.html\' names the next step',
    });
  });
}

test('a numeric Stop cwd exits 0 with only the path type notice', () => {
  const { root } = repo();
  const result = runStopEvent(root, { cwd: 1 });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    systemMessage: 'research-vault: stop-gate skipped (hook input cwd is not a string)',
  });
});

test('a file URL object as the Stop transcript path uses the twelve-hour window and blocks', () => {
  const { root } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  const draft = join(root, 'learn/short/0001-a.html');
  const changed = new Date(Date.now() - 60_000);
  utimesSync(draft, changed, changed);
  const transcript = join(root, 'transcript.jsonl');
  writeFileSync(transcript, '');
  assert.ok(statSync(transcript).birthtimeMs > statSync(draft).mtimeMs, 'the draft predates the transcript');
  const { href, protocol, hostname, pathname } = pathToFileURL(transcript);
  const result = runStopEvent(root, { cwd: root, transcript_path: { href, protocol, hostname, pathname } });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '{"decision":"block","reason":"Gated drafts changed without a claims verdict for their current content:\\n- learn/short/0001-a.html: run the research-claims-gate skill; research-vault gate next \'learn/short/0001-a.html\' names the next step"}\n');
});

test('Stop exits 0 without output when stop_hook_active is the number 1', () => {
  const { root } = repo();
  const result = runStopEvent(root, { stop_hook_active: 1 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('Stop blocks a draft when stop_hook_active is the number 0', () => {
  const { root } = repo();
  claimsFixture(teachGate, root, join(root, 'learn/short/0001-b.html'), 'PASS');
  const result = runStopEvent(root, { cwd: root, stop_hook_active: 0 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '{"decision":"block","reason":"Gated drafts changed without a claims verdict for their current content:\\n- learn/short/0001-a.html: run the research-claims-gate skill; research-vault gate next \'learn/short/0001-a.html\' names the next step"}\n');
  assert.equal(result.stderr, '');
});

test('Stop exits 0 without output when stop_hook_active is the string "x"', () => {
  const { root } = repo();
  const result = runStopEvent(root, { cwd: root, stop_hook_active: 'x' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('Stop exits 0 without output when stop_hook_active is true and cwd is a number', () => {
  const { root } = repo();
  const result = runStopEvent(root, { stop_hook_active: true, cwd: 1 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('missingGates passes its invalid date on and omits the missing-citation count', () => {
  const { root, vault } = repo();
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'x.md'), '# X\n\n<!-- evidence: 2026-09-09-not-here -->\n\nA claim.\n');
  const cfg = { gates: { globs: ['docs/*.md'] } };
  const row = missingGates(root, vault, cfg, 0, new Date(NaN)).find((r) => r.file === 'docs/x.md');
  assert.equal(reasonLine(row), '- docs/x.md: run the research-claims-gate skill; research-vault gate next \'docs/x.md\' names the next step');
});

test('Stop reads the current time once when multiple drafts need evidence checks', () => {
  const { root } = repo();
  // Observe both wall-clock APIs in the child. Dates constructed from arguments are not clock reads.
  const preload = `
    let reads = 0;
    globalThis.Date = new Proxy(Date, {
      construct(target, args, newTarget) {
        if (args.length === 0) reads++;
        return Reflect.construct(target, args, newTarget);
      },
      get(target, key, receiver) {
        if (key === 'now') return () => { reads++; return target.now(); };
        return Reflect.get(target, key, receiver);
      },
    });
    process.once('exit', () => process.stderr.write(String(reads) + '\\n'));
  `;
  const result = runStopEvent(root, {}, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
  assert.equal(result.stderr, '1\n');
});

test('Stop does not name a changed file that gates.exclude takes out, and blocks for its sibling and for a workspace lesson and a linked code file beside it', { timeout: 25_000 }, () => {
  const { root } = repo();
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['**/*.md'], exclude: ['learn/**'] }, code: { globs: ['learn/*.lua'] } }));
  writeFileSync(join(root, 'learn', 'code.lua'), '-- 2026-01-01-fx-missing\nfunction f()\nend\n');
  writeFileSync(join(root, 'learn', 'notes.md'), 'A claim.\n');
  writeFileSync(join(root, 'guide.md'), 'A claim.\n');
  const r = hook({ cwd: root, stop_hook_active: false });
  assert.equal(r.code, 0, r.err);
  const { decision, reason } = JSON.parse(r.out);
  assert.equal(decision, 'block');
  assert.deepEqual(reason.split('\n').slice(1).map((line) => line.split(':')[0]).sort(), ['- guide.md', '- learn/code.lua', '- learn/short/0001-a.html', '- learn/short/0001-b.html']);
});

const readyMarker = '<!-- draft-state: final -->';

function ignoredDraft(t, { setting = true, marked = false } = {}) {
  const root = tmpVault('rv-stop-ignored-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = spawnSync('git', ['init', '-q', '--template='], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 5000 });
  assert.ifError(git.error);
  assert.equal(git.status, 0, git.stderr);
  mkdirSync(join(root, 'research'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, '.gitignore'), 'docs/\n');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', gates: { globs: ['docs/*.md'], ...(setting && { ready_marker: readyMarker }) },
  }));
  writeFileSync(join(root, 'docs', 'draft.md'), `# Draft\n\nA claim.\n${marked ? `${readyMarker}\n` : ''}`);
  return root;
}

function assertStopNamesFile(root, file) {
  const result = runStopEvent(root, { cwd: root });
  assert.equal(result.status, 0, result.stderr);
  const { decision, reason } = JSON.parse(result.stdout || '{}');
  assert.equal(decision, 'block');
  assert.ok(reason.split('\n').some(line => line.startsWith(`- ${file}: `)), reason);
}

test('Stop skips a changed ignored draft without gates.ready_marker in its text', { timeout: 25000 }, (t) => {
  const root = ignoredDraft(t);
  const before = vaultSnapshot(root);
  const result = runStopEvent(root, { cwd: root });
  assert.deepEqual(vaultSnapshot(root), before);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('Stop names a changed ignored draft with gates.ready_marker in its text', { timeout: 25000 }, (t) => {
  assertStopNamesFile(ignoredDraft(t, { marked: true }), 'docs/draft.md');
});

test('Stop names an unmarked workspace page also selected by gates.globs', { timeout: 25000 }, (t) => {
  const { root } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', gates: { globs: ['learn/short/*.html'], ready_marker: readyMarker },
  }));
  assertStopNamesFile(root, 'learn/short/0001-a.html');
});

test('Stop names an unmarked linked code file also selected by gates.globs', { timeout: 25000 }, (t) => {
  const { root } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', gates: { globs: ['learn/*.lua'], ready_marker: readyMarker }, code: { globs: ['learn/*.lua'] },
  }));
  writeFileSync(join(root, 'learn', 'code.lua'), '-- 2026-01-01-fx-missing\nfunction f()\nend\n');
  assertStopNamesFile(root, 'learn/code.lua');
});

test('Stop names a changed ignored draft when gates.ready_marker is unset', { timeout: 25000 }, (t) => {
  assertStopNamesFile(ignoredDraft(t, { setting: false }), 'docs/draft.md');
});

function draftRepo(t, count) {
  const root = realpathSync.native(tmpVault('rv-stop-drafts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'scratch-vault');
  mkdirSync(vault);
  mkdirSync(join(root, 'docs'));
  const paths = Array.from({ length: count }, (_, index) => join(root, 'docs', `draft-${index}.md`));
  for (const path of paths) writeFileSync(path, 'draft\n');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { env: testEnv(), encoding: 'utf8', timeout: 20_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '--template=');
  git('add', 'docs');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'drafts');
  for (const path of paths) appendFileSync(path, 'edit\n');
  return { root, vault };
}

test('missingGates makes one status call for twenty changed drafts', { skip: process.platform === 'win32' }, (t) => {
  const { root, vault } = draftRepo(t, 20);
  const shim = join(root, 'shim');
  mkdirSync(shim);
  const log = join(root, 'git-calls');
  writeFileSync(join(shim, 'git'), [
    '#!/bin/sh',
    'for arg do [ "$arg" != status ] || printf "status\\n" >> "$RV_GIT_CALLS"; done',
    'PATH="$RV_REAL_PATH" exec git "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const hook = new URL('../hooks/stop-gate.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { missingGates } from ${JSON.stringify(hook)};
    missingGates(process.argv[1], process.argv[2], { gates: { globs: ['docs/*.md'] } }, 0);
  `, root, vault], {
    cwd: root, env: testEnv({ PATH: `${shim}:${process.env.PATH}`, RV_REAL_PATH: process.env.PATH, RV_GIT_CALLS: log }),
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('missingGates lists an edited draft that the gate pattern names through a linked folder', (t) => {
  const { root, vault } = draftRepo(t, 1);
  symlinkSync(join(root, 'docs'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const draft = join(root, 'docs', 'draft-0.md');
  const before = { names: readdirSync(join(root, 'docs')), bytes: readFileSync(draft), vault: readdirSync(vault) };
  const findings = missingGates(root, vault, { gates: { globs: ['link/*.md'] } }, 0);
  assert.deepEqual({ names: readdirSync(join(root, 'docs')), bytes: readFileSync(draft), vault: readdirSync(vault) }, before);
  assert.deepEqual(findings.map(({ file }) => file), ['link/draft-0.md']);
});

test('the Stop hook names a changed draft with a reopened unit', t => {
  const root = tmpVault('rv-stop-reopened-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const file = join(root, 'draft.md');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault', gates: { globs: ['*.md'] } }));
  writeFileSync(file, '# Claim\n\nAn assertion.\n');
  claimsFixture(teachGate, root, file, 'PASS');
  reopenClaimsFixture(teachGate, root, file, 'sec:claim');
  assert.ok(missingGates(root, vault, { gates: { globs: ['*.md'] } }, 0).some(row => row.file === 'draft.md'));
});

test('the hook file selector keeps a large glob result in order', t => {
  const { root: scratch, vault } = repo();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = realpathSync(scratch);
  const parentPath = join(root, 'docs');
  const globs = ['docs/*.md'];
  // Stand in for directory enumeration without creating 150,000 files.
  const count = 150_000;
  const entries = Array.from({ length: count }, (_, i) => ({ name: `draft-${String(i).padStart(6, '0')}.md`, parentPath }));
  const originalGlob = fs.globSync, originalStat = fs.statSync, originalRealpath = fs.realpathSync.native;
  const glob = t.mock.method(fs, 'globSync', (patterns, opts) => patterns === globs ? entries : originalGlob(patterns, opts));
  const stat = t.mock.method(fs, 'statSync', (path, opts) => dirname(path) === parentPath ? { isFile: () => true } : originalStat(path, opts));
  const realpath = t.mock.method(fs.realpathSync, 'native', path => dirname(path) === parentPath ? path : originalRealpath(path));
  syncBuiltinESMExports();
  let files;
  try {
    files = teachGate.gatedFiles(root, realpathSync(vault), { gates: { globs, exclude: ['docs/draft-000001.md'] } });
  } finally {
    for (const mock of [glob, stat, realpath]) mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(files.length, count + 1); // Two lessons, with one of the Markdown matches excluded.
  assert.deepEqual(files.slice(2, 4), [join(parentPath, 'draft-000000.md'), join(parentPath, 'draft-000002.md')]);
  assert.equal(files.at(-1), join(parentPath, 'draft-149999.md'));
});

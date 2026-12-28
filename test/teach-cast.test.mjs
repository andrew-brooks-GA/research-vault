import { claimsFixture } from './helpers.mjs';
// Issue 65 (spec 47 D1, D2): the cast scan and transcript, `teach cast`, the replay's lint codes, and a replay served,
// exported and mounted; on workspaces built here from a copy of test/fixtures/teach, each removed at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fixtureVault, testEnv } from './helpers.mjs';
import { parseCast, scanCast, castTranscript, PLAYER_FILES } from '../bin/lib/cast.ts';
import { exportWorkspace } from '../bin/lib/teach-export.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { acceptFixtureFit } from './fit-fixture.mjs';
import { buildManifest } from '../bin/lib/manifest.ts';
import { loadTeachSchema } from '../bin/lib/schema.ts';
import { mountReplays } from '../skills/research-teach/assets/quiz.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach');
const TOKEN = 'rvtest_FAKE0123456789abcdef'; // made up
const HEAD = '{"version":3,"term":{"cols":80,"rows":24},"timestamp":1}';
const cast = (...events) => [HEAD, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n';
const CLEAN = cast([0.1, 'o', '$ fxctl run 7\r\n'], [0.05, 'o', '\u001b[32m42\u001b[0m\r\n'], [0, 'x', '0']);
const WHOLE = cast([0.1, 'o', `token ${TOKEN}\r\n`]);
const SPLIT = cast([0.1, 'o', 'token rvtest_FAKE01234'], [0.3, 'o', '56789abcdef\r\n']);
const COLOURED = cast([0.1, 'o', 'token rvtest_\u001b[31mFAKE0123456789abcdef\u001b[0m\r\n']);
const AWS = cast([0.1, 'o', 'ok\r\n'], [0.1, 'o', 'key AKIAIOSFODNN7EXAMPLE\r\n']); // AWS's documented example key
const AWS_BEFORE_PROMPT = cast([0.1, 'o', 'ok\r\n'], [0.1, 'o', 'key \u001b[31mAKIAIOSFODNN7EXAMPLE\u001b[0m'], [0.1, 'o', 'prompt$ ']);

test('parseCast refuses a null header', () => {
  assert.throws(() => parseCast('null'), { message: 'asciicast version undefined (expected 2 or 3)' });
});

test('parseCast refuses a numeric header', () => {
  assert.throws(() => parseCast('5'), { message: 'asciicast version undefined (expected 2 or 3)' });
});

test('parseCast refuses an array header', () => {
  assert.throws(() => parseCast('[]'), { message: 'asciicast version undefined (expected 2 or 3)' });
});

test('parseCast refuses an event with a string time', () => {
  assert.throws(() => parseCast('{"version":3}\n["0.1","o","hi"]'), { message: 'event 0 is not [time, code, data]' });
});

test('parseCast refuses an event with a null time', () => {
  assert.throws(() => parseCast('{"version":3}\n[null,"o","hi"]'), { message: 'event 0 is not [time, code, data]' });
});

test('parseCast refuses an event with an infinite time', () => {
  assert.throws(() => parseCast('{"version":3}\n[1e999,"o","hi"]'), { message: 'event 0 is not [time, code, data]' });
});

test('parseCast returns the header and events of a valid version 2 cast', () => {
  assert.deepEqual(parseCast('{"version":2,"width":80,"height":24}\n[0.1,"o","hi"]'), {
    header: { version: 2, width: 80, height: 24 }, events: [[0.1, 'o', 'hi']],
  });
});

test('parseCast returns the header and events of a valid version 3 cast', () => {
  assert.deepEqual(parseCast('{"version":3,"term":{"cols":80,"rows":24}}\n[0.2,"o","hi"]'), {
    header: { version: 3, term: { cols: 80, rows: 24 } }, events: [[0.2, 'o', 'hi']],
  });
});

test('scanCast finds a needle whole, split across two events and coloured, at the event it starts in; a clean cast has none', () => {
  assert.deepEqual(scanCast(WHOLE, [TOKEN]), [{ kind: 'needle 1', at: 0 }]);
  assert.deepEqual(scanCast(SPLIT, [TOKEN]), [{ kind: 'needle 1', at: 0 }]);
  assert.deepEqual(scanCast(COLOURED, [TOKEN]), [{ kind: 'needle 1', at: 0 }]);
  assert.deepEqual(scanCast(CLEAN, [TOKEN]), []);
  assert.deepEqual(scanCast(AWS), [{ kind: 'aws-access-key', at: 1 }]);
  assert.deepEqual(scanCast(`{"version":2,"width":80,"height":24,"title":"${TOKEN}"}\n[0.1, "i", "x"]\n`, ['zz', TOKEN]), [{ kind: 'needle 2', at: 'header' }]);
  assert.throws(() => scanCast('not json\n'));
  assert.equal(castTranscript(CLEAN), '$ fxctl run 7\n42\n');
});

test('scanCast finds a key at the end of an event before a letter in the next event', () => {
  assert.deepEqual(scanCast(AWS_BEFORE_PROMPT), [{ kind: 'aws-access-key', at: 1 }]);
});

test('scanCast refuses an empty needle on a recording with events', () => {
  let hits;
  assert.throws(() => { hits = scanCast(CLEAN, ['']); }, { name: 'Error', message: 'needle 1 is empty' });
  assert.equal(hits, undefined);
});

test('scanCast refuses an empty needle on a recording without events', () => {
  let hits;
  assert.throws(() => { hits = scanCast(cast(), ['']); }, { name: 'Error', message: 'needle 1 is empty' });
  assert.equal(hits, undefined);
});

test('scanCast numbers a refusal for the second needle as needle 2', () => {
  let hits;
  assert.throws(() => { hits = scanCast(WHOLE, [TOKEN, '']); }, { name: 'Error', message: 'needle 2 is empty' });
  assert.equal(hits, undefined);
});

test('scanCast matches a single space as a literal needle', () => {
  assert.deepEqual(scanCast(cast([0.1, 'o', 'a b']), [' ']), [{ kind: 'needle 1', at: 0 }]);
});

test('scanCast returns no hit for a non-empty needle on a recording without events', () => {
  assert.deepEqual(scanCast(cast(), ['absent']), []);
});

function tmp(prefix) { return mkdtempSync(join(tmpdir(), prefix)); }
const cli = (...a) => spawnSync(process.execPath, [BIN, 'teach', ...a], { env: testEnv(), encoding: 'utf8', timeout: 30000 });

test('teach cast check exits 0 when clean, 1 with a hit line per needle that never holds the token, 2 on no asciicast; transcript is escaped', () => {
  const dir = tmp('rv-cast-cli-');
  try {
    const f = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
    const clean = cli('cast', 'check', f('clean.cast', CLEAN), '--needle', TOKEN);
    assert.deepEqual([clean.status, clean.stdout], [0, 'cast: clean\n']);
    for (const [name, text] of [['whole', WHOLE], ['split', SPLIT], ['coloured', COLOURED]]) {
      const r = cli('cast', 'check', f(`${name}.cast`, text), '--needle', 'absent', '--needle', TOKEN);
      assert.equal(r.status, 1, name);
      assert.equal(r.stdout, `secret ${join(dir, `${name}.cast`)}: needle 2 at event 0\n`);
      assert.ok(!r.stdout.includes('FAKE') && !r.stderr.includes('FAKE'));
    }
    const bad = cli('cast', 'check', f('bad.cast', `{"version":3, "x": "${TOKEN}"\n`));
    assert.equal(bad.status, 2);
    assert.ok(!bad.stderr.includes('FAKE'));
    assert.equal(cli('cast', 'check', join(dir, 'clean.cast'), '--needle').status, 2);
    const t = cli('cast', 'transcript', f('lt.cast', cast([0.1, 'o', 'a <b> & c\r\n'])));
    assert.deepEqual([t.status, t.stdout], [0, 'a &lt;b&gt; &amp; c\n']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The fixture lesson's own replay, and the cast it plays: its <pre> is `teach cast transcript` of the cast.
const FIX_REPLAY = /<([a-z][a-z0-9]*)\b[^>]*\bdata-cast="([^"]+)"[^>]*><\/\1>\s*<pre>([\s\S]*?)<\/pre>\n/;

test('fixture lesson 0004 replays a v3 cast that passes the scan, and the <pre> after it is teach cast transcript of that cast', () => {
  const m = FIX_REPLAY.exec(readFileSync(join(FIX, 'lessons', '0004-tool-fxctl.html'), 'utf8'));
  assert.ok(m, 'no data-cast element followed by a <pre> in lessons/0004-tool-fxctl.html');
  const file = join(FIX, 'lessons', m[2]);
  assert.ok(file.startsWith(join(FIX, 'assets')), m[2]);
  const text = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(text.split('\n')[0]).version, 3);
  assert.deepEqual(scanCast(text), []);
  assert.deepEqual(cli('cast', 'check', file).stdout, 'cast: clean\n');
  assert.equal(m[3], cli('cast', 'transcript', file).stdout);
});

// A bound repo (fixture vault at research/) holding a copy of the teach fixture at ws/, with lesson 0004's replay
// swapped for one of assets/fx.cast followed by its transcript, and that lesson passed by the gate.
const REPLAY = `<div data-cast="../assets/fx.cast"></div>\n<pre>$ fxctl run 7\n42\n</pre>\n`;
function replayRepo({ castText = CLEAN, replay = REPLAY } = {}) {
  const repo = tmp('rv-cast-ws-');
  const vault = fixtureVault(join(repo, 'research'));
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  const ws = join(repo, 'ws');
  cpSync(FIX, ws, { recursive: true });
  mkdirSync(join(ws, 'assets'), { recursive: true });
  if (castText !== null) writeFileSync(join(ws, 'assets', 'fx.cast'), castText);
  const p = join(ws, 'lessons', '0004-tool-fxctl.html');
  const html = readFileSync(p, 'utf8');
  assert.match(html, FIX_REPLAY);
  writeFileSync(p, html.replace(FIX_REPLAY, () => replay));
  claimsFixture(teachGate, repo, p, 'PASS');
  acceptFixtureFit(repo, p);
  return { repo, vault, ws };
}
const castLines = (ws, vault) => cli('lint', ws, '--vault', vault).stdout.split('\n').filter((l) => l.includes('CAST'));

test('teach lint: LESSON_CAST_MISSING, _INVALID, _SECRET, _TRANSCRIPT_MISSING and _PLAYER_HASH; a clean replay and a pinned player add no line', () => {
  const cases = [
    [{}, []],
    [{ castText: null }, ['LESSON_CAST_MISSING  lessons/0004-tool-fxctl.html: replay 1: data-cast ../assets/fx.cast is no file under assets/ that teach serve returns']],
    [{ replay: REPLAY.replace('../assets/fx.cast', '../lessons/0001-good.html') }, ['LESSON_CAST_MISSING  lessons/0004-tool-fxctl.html: replay 1: data-cast ../lessons/0001-good.html is no file under assets/ that teach serve returns']],
    [{ castText: 'not a cast\n' }, ['LESSON_CAST_INVALID  lessons/0004-tool-fxctl.html: replay 1: assets/fx.cast is not an asciicast v2 or v3 file']],
    [{ castText: AWS }, ['LESSON_CAST_SECRET  lessons/0004-tool-fxctl.html: replay 1: assets/fx.cast matches aws-access-key at event 1; record it again with the value masked']],
    [{ replay: REPLAY.replace('<pre>', '<p>x</p><pre>') }, ['LESSON_CAST_TRANSCRIPT_MISSING  lessons/0004-tool-fxctl.html: replay 1: no <pre> transcript right after the element naming ../assets/fx.cast']],
  ];
  for (const [opts, want] of cases) {
    const { repo, vault, ws } = replayRepo(opts);
    try { assert.deepEqual(castLines(ws, vault), want, JSON.stringify(opts)); } finally { rmSync(repo, { recursive: true, force: true }); }
  }
  const { repo, vault, ws } = replayRepo();
  try {
    writeFileSync(join(ws, 'assets', 'asciinema-player.css'), 'not the release\n');
    assert.deepEqual(castLines(ws, vault), [`LESSON_CAST_PLAYER_HASH  assets/asciinema-player.css: sha256 ${createHash('sha256').update('not the release\n').digest('hex')} is not the pinned asciinema-player 3.18.0 value ${PLAYER_FILES['asciinema-player.css']}`]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('a marked transcript example clears the token in its recorded replay', (t) => {
  const token = 'AKIAIOSFODNN7EXAMPLE';
  const { repo, ws, vault } = replayRepo({
    castText: AWS, replay: REPLAY.replace('42', '<span data-example-secret>' + token + '</span>'),
  });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const result = cli('lint', ws, '--vault', vault);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes(token));
  assert.deepEqual(result.stdout.split('\n').filter((line) => /^LESSON_(?:CAST_)?SECRET /.test(line)), []);
});

const EXAMPLE_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----';
function privateKeyReplay(t) {
  const fixture = replayRepo({
    castText: cast([0.1, 'o', '$ fxctl run 7\r\n42\r\n'], [0.1, 'o', EXAMPLE_PRIVATE_KEY.replaceAll('\n', '\r\n') + '\r\n']),
    replay: REPLAY.replace('</pre>', () => '<span data-example-secret>' + EXAMPLE_PRIVATE_KEY + '</span>\n</pre>'),
  });
  t.after(() => rmSync(fixture.repo, { recursive: true, force: true }));
  return fixture;
}

test('teach lint clears a replay private key marked in the transcript', (t) => {
  const { ws, vault } = privateKeyReplay(t);
  const result = cli('lint', ws, '--vault', vault);
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  assert.ok(!(result.stdout + result.stderr).includes('-----BEGIN PRIVATE KEY-----'));
  assert.deepEqual(result.stdout.split('\n').filter((line) => /^LESSON_(?:CAST_)?SECRET /.test(line)), []);
});

test('teach export copies a replay private key marked in the transcript', (t) => {
  const { repo, vault, ws } = privateKeyReplay(t);
  const out = join(repo, 'export');
  const result = cli('export', ws, '--vault', vault, '--skip-ungated', '--out', out);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(readFileSync(join(out, 'lessons/0004-tool-fxctl.html'), 'utf8').includes(EXAMPLE_PRIVATE_KEY));
});

test('a token in an unmarked replay has a cast finding only', (t) => {
  const token = 'AKIAIOSFODNN7EXAMPLE';
  const { repo, ws, vault } = replayRepo({ castText: AWS });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const result = cli('lint', ws, '--vault', vault);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes(token));
  assert.deepEqual(result.stdout.split('\n').filter((line) => /^LESSON_(?:CAST_)?SECRET /.test(line)), [
    'LESSON_CAST_SECRET  lessons/0004-tool-fxctl.html: replay 1: assets/fx.cast matches aws-access-key at event 1; record it again with the value masked',
  ]);
});

test('teach lint reports a replay key at the end of an event before a prompt', (t) => {
  const { repo, ws, vault } = replayRepo({ castText: AWS_BEFORE_PROMPT });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const result = cli('lint', ws, '--vault', vault);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes('AKIAIOSFODNN7EXAMPLE'));
  assert.deepEqual(result.stdout.split('\n').filter((line) => /^LESSON_(?:CAST_)?SECRET /.test(line)), [
    'LESSON_CAST_SECRET  lessons/0004-tool-fxctl.html: replay 1: assets/fx.cast matches aws-access-key at event 1; record it again with the value masked',
  ]);
});

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('teach serve returns a replay lesson with its element and transcript, and the cast from assets/', async () => {
  const { repo, ws } = replayRepo();
  const { server } = createServer(ws, { schema: loadTeachSchema(ROOT) });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const page = await get(port, '/lessons/0004-tool-fxctl.html');
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(REPLAY));
    assert.deepEqual(await get(port, '/assets/fx.cast'), { status: 200, body: CLEAN });
  } finally {
    server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('teach export copies the cast, inlines its text on the replay element, keeps the transcript and names no network URL there', () => {
  const { repo, vault, ws } = replayRepo();
  try {
    const r = exportWorkspace(ws, { vaultPath: vault, entries: buildManifest(vault).entries, skipUngated: true });
    assert.equal(r.code, 0);
    assert.equal(r.files.get('assets/fx.cast').toString('utf8'), CLEAN);
    const page = r.files.get('lessons/0004-tool-fxctl.html');
    const esc = CLEAN.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    assert.ok(page.includes(`<div data-cast="../assets/fx.cast" data-cast-text="${esc}"></div>\n<pre>$ fxctl run 7\n42\n</pre>`));
    assert.doesNotMatch(page, /\s(?:src|data-cast)\s*=\s*["']?(?:https?:)?\/\//i);
    // Every other page is exported as before: no data-cast-text on it.
    assert.deepEqual([...r.files].filter(([p, b]) => p.endsWith('.html') && String(b).includes('data-cast-text')).map(([p]) => p), ['lessons/0004-tool-fxctl.html']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('mountReplays hands each data-cast element to the player, the inlined text when present, and does nothing without a player', () => {
  const els = [{ dataset: { cast: '../assets/a.cast' } }, { dataset: { cast: '../assets/b.cast', castText: 'TEXT' } }];
  const root = { querySelectorAll: (sel) => (sel === '[data-cast]' ? els : []) };
  const calls = [];
  mountReplays(root, { create: (src, el) => calls.push([src, el]) });
  assert.deepEqual(calls, [['../assets/a.cast', els[0]], [{ data: 'TEXT' }, els[1]]]);
  mountReplays(root, undefined);
  assert.equal(calls.length, 2);
});

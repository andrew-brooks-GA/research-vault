// Plan 2026-11-18 browser terminal, commit 1: `teach serve --terminal`, one shell in a pseudo-terminal (a python3 pty
// helper) on three routes, with the lab address, the lab cookie and the lab POST checks. Skipped without python3 and
// its pty module. Every shell a test starts is stopped, and every connection closed, before the file ends.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join, dirname, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { once } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from '../bin/lib/teach-server.ts';
import { labPin, readLabs } from '../bin/lib/labs.ts';
import { HELPER, PENDING_INPUT_MAX, ptyAvailable, shellTerminal } from '../bin/lib/terminal.ts';
import { buttonKind, endedLine, inputQueue, paneLine, parseTarget, runText } from '../skills/research-teach/terminal/terminal.mjs';
import { loadTeachSchema } from '../bin/lib/schema.ts';
import { fixtureVault, testEnv } from './helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON_CWD = parse(ROOT).root;
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const SCHEMA = loadTeachSchema(ROOT);
const SHELL = ['/bin/bash', '--noprofile', '--norc', '-i'];
const TERM_DIR = join(ROOT, 'skills', 'research-teach', 'terminal');
const OWN_LESSON = '0001-intro';
const LAB_LESSON = '0002-lab';
const TERM_TARGET_HEADER = 'x-terminal-target';
const skip = spawnSync('python3', ['-I', '-c', 'import pty'], { cwd: PYTHON_CWD, env: testEnv() }).status !== 0 && 'needs python3 with its pty module';
const newT = () => randomBytes(32).toString('hex');
const made = [];
const tempDir = (prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); made.push(d); return d; };
const workspace = () => {
  const ws = tempDir('rv-term-');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  mkdirSync(join(ws, 'lessons'));
  writeFileSync(join(ws, 'lessons', `${OWN_LESSON}.html`), '<!doctype html><title>Intro</title>\n');
  return ws;
};
const servers = [];

async function start(ws, opts = {}) {
  const result = createServer(ws, { schema: SCHEMA, shell: SHELL, env: testEnv(), ...opts });
  const { server } = result;
  servers.push(result);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { ...result, port: server.address().port };
}

// node:http rather than fetch: fetch will not send a caller-chosen Host header.
function req(port, { method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve) => {
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    if (body !== undefined && !('Content-Length' in h)) h['Content-Length'] = Buffer.byteLength(body);
    const r = request({ host: '127.0.0.1', port, method, path, headers: h, setHost: false, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    r.on('error', (e) => resolve({ status: 0, error: e.code }));
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const terminalPath = (route, lesson) => `/term/${route}${lesson === null ? '' : '?lesson=' + encodeURIComponent(lesson)}`;
const post = (port, route, body, { cookie, origin = `http://127.0.0.1:${port}`, headers = {}, lesson = OWN_LESSON } = {}) => req(port, {
  method: 'POST', path: terminalPath(route, lesson), body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, ...headers },
});
const openCookie = async (port, t) => (await req(port, { path: `/labs/open?t=${t}` })).headers['set-cookie']?.[0]?.split(';')[0];

for (const [kind, body] of [['a number', '3'], ['text', '"echo untouched"']]) {
  test(`POST /term/input rejects ${kind} and leaves the shell stopped`, { timeout: 5000 }, async () => {
    const token = newT();
    const { port } = await start(workspace(), { terminal: true, openToken: token });
    const cookie = await openCookie(port, token);
    const { status, text } = await post(port, 'input', body, { cookie });
    assert.deepEqual([status, text], [400, 'body must be {"data": "<text>"}\n']);
    const probe = await post(port, 'input', { data: 'echo probe\n' }, { cookie });
    assert.deepEqual([probe.status, probe.text], [409, 'terminal not running\n']);
  });
}

// A streamed GET /term/stream: `s.text` grows as output comes; `s.ended` once the server ends it.
function openStream(port, cookie, lesson = OWN_LESSON) {
  return new Promise((resolve) => {
    const s = { text: '', ended: false };
    const r = request({ host: '127.0.0.1', port, path: terminalPath('stream', lesson), headers: { Host: `127.0.0.1:${port}`, ...(cookie && { Cookie: cookie }) }, setHost: false, agent: false }, (res) => {
      Object.assign(s, { status: res.statusCode, headers: res.headers });
      res.setEncoding('utf8');
      res.on('data', (c) => { s.text += c; });
      res.on('end', () => { s.complete = res.complete; s.ended = true; });
      res.on('error', () => { s.ended = true; });
      resolve(s);
    });
    r.on('error', () => { s.ended = true; resolve(s); });
    s.close = () => r.destroy();
    r.end();
  });
}
async function until(cond, what, ms = 8000) {
  const t0 = Date.now();
  let result = cond();
  while (!result) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await new Promise((r) => setTimeout(r, 20));
    result = cond();
  }
  return result;
}
// Bash can move to column one with CR after sending a bracketed-paste toggle.
// The leading ^, \r or \n prevents matches in the middle of a line. The wrapper
// drops the original pattern's flags.
const shellOutput = (re) => new RegExp(`(?:^|[\\r\\n])(?:${re.source})`);
const waitFor = (s, re, ms) => until(() => re.exec(s.text), () => `${re}\n--- stream tail:\n${JSON.stringify(s.text.slice(-600))}`, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const doneChecks = shellOutput(/done-checks\r?\n/);
const workspaceOutput = (ws) => shellOutput(new RegExp(`${esc(ws)}\\r?\\n`));
const resizedOutput = shellOutput(/40 120\r?\n/);
const bgPidOutput = shellOutput(/bg-pid (\d+)\r?\n/);

after(() => {
  for (const { server, killShell } of servers.splice(0)) { killShell?.(); server.closeAllConnections(); server.close(); }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('shell output matches the captured bash streams with bracketed paste', () => {
  const replay = 'echo "done""-checks"\r\n\u001b[?2004hbash-5.3$ echo "done""-checks"\r\n\u001b[?2004l\rdone-checks\r\n' +
    '\u001b[?2004hbash-5.3$ pwd\r\n\u001b[?2004l\r/tmp/rv-term-erPNzZ\r\n' +
    '\u001b[?2004hbash-5.3$ \r\u001b[K\rbash-5.3$ stty size\r\n\u001b[?2004l\r40 120\r\n\u001b[?2004hbash-5.3$ ';
  const job = 'sleep 300 &\r\n\u001b[?2004l\r[1] 7544\r\n\u001b[?2004hbash-5.3$ echo "bg""-pid" $!\r\n\u001b[?2004l\rbg-pid 7544\r\n';
  assert.match(replay, doneChecks);
  assert.match(replay, workspaceOutput('/tmp/rv-term-erPNzZ'));
  assert.match(replay, resizedOutput);
  assert.equal(bgPidOutput.exec(job)?.[1], '7544');
});

test('shell output matches after a plain CRLF and rejects echoed commands', () => {
  for (const [command, output, re] of [
    ['echo "done""-checks"', 'done-checks', doneChecks],
    ['pwd', '/tmp/rv-term-erPNzZ', workspaceOutput('/tmp/rv-term-erPNzZ')],
    ['stty size', '40 120', resizedOutput],
    ['echo "bg""-pid" $!', 'bg-pid 7544', bgPidOutput],
  ]) {
    const echo = `${command}\r\n`;
    const plain = `${echo}bash-5.3$ ${echo}`;
    assert.match(`${plain}${output}\r\n`, re);
    assert.doesNotMatch(plain, re);
    assert.doesNotMatch(`${echo}\u001b[?2004hbash-5.3$ ${echo}\u001b[?2004l\r`, re);
    const promptEcho = `bash-5.3$ echo ${output}\r\n`;
    assert.doesNotMatch(promptEcho, re);
    assert.doesNotMatch(`\r${promptEcho}`, re);
  }
});

test('without --terminal the three routes are 404, as at 15e6685', { skip }, async () => {
  for (const opts of [{}, { labs: true, openToken: newT(), env: {} }]) {
    const { port } = await start(workspace(), opts);
    const cookie = opts.openToken && await openCookie(port, opts.openToken);
    const got = [await req(port, { path: terminalPath('stream', OWN_LESSON), headers: { Cookie: cookie } }),
      await post(port, 'input', { data: 'x' }, { cookie }), await post(port, 'resize', { rows: 2, cols: 2 }, { cookie })];
    assert.deepEqual(got.map((r) => [r.status, r.text]), Array(3).fill([404, 'not found\n']), JSON.stringify(opts));
  }
});

test('the framing headers: SAMEORIGIN and self with --terminal, with or without --labs; DENY and none with --labs alone', { skip }, async () => {
  const frame = (r) => [r.headers['x-frame-options'], r.headers['content-security-policy']];
  for (const [opts, want] of [[{ terminal: true }, ['SAMEORIGIN', "frame-ancestors 'self'"]], [{ terminal: true, labs: true }, ['SAMEORIGIN', "frame-ancestors 'self'"]],
    [{ labs: true }, ['DENY', "frame-ancestors 'none'"]]]) {
    const t = newT();
    const { port } = await start(workspace(), { ...opts, openToken: t, env: {} });
    for (const r of [await req(port, { path: '/' }), await req(port, { path: '/nope' }), await req(port, { path: '/', headers: { Host: 'localhost' } }),
      await req(port, { path: `/labs/open?t=${t}` }), await req(port, { path: terminalPath('stream', OWN_LESSON) })]) {
      assert.deepEqual(frame(r), want, `${JSON.stringify(opts)} ${r.status}`);
    }
  }
});

test('--terminal alone makes the lab address work; next may be /term/lessons/<lesson id>.html only under --terminal', { skip }, async () => {
  const t = newT();
  const { port } = await start(workspace(), { terminal: true, openToken: t });
  const r = await req(port, { path: `/labs/open?t=${t}&next=/term/lessons/0001-intro.html` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/term/lessons/0001-intro.html');
  assert.match(r.headers['set-cookie'][0], new RegExp(`^rv-labs-${port}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/$`));
  assert.equal((await req(port, { path: `/labs/open?t=${t}&next=/lessons/0001-intro.html` })).headers.location, '/lessons/0001-intro.html');
  for (const next of ['/term/lessons/x.html', '/term/lessons/../MISSION.md', '/term/stream', '/term/lessons/0001-intro.html?x']) {
    assert.equal((await req(port, { path: `/labs/open?t=${t}&next=${encodeURIComponent(next)}` })).headers.location, '/', next);
  }
  assert.equal((await req(port, { path: `/labs/open?t=${newT()}` })).status, 403, 'a wrong t');
  const labsOnly = await start(workspace(), { labs: true, openToken: t, env: {} });
  assert.equal((await req(labsOnly.port, { path: `/labs/open?t=${t}&next=/term/lessons/0001-intro.html` })).headers.location, '/', '--labs alone');
  assert.throws(() => createServer(workspace(), { schema: SCHEMA, terminal: true }), /64 hex/);
});

// One server and one shell for the tests below, in order. `type` sends one input and expects 200 ok.
let port, cookie, ws, first;
const type = async (data) => {
  const r = await post(port, 'input', { data }, { cookie });
  assert.deepEqual([r.status, r.text], [200, 'ok\n'], data);
};
before(async () => {
  if (skip) return;
  const t = newT();
  ws = workspace();
  ({ port } = await start(ws, { terminal: true, openToken: t, env: testEnv({ CLAUDE_TERM_TEST: 'agent' }) }));
  cookie = await openCookie(port, t);
});

test('each route without the cookie is 403, and starts nothing', { skip }, async () => {
  const no = 'no terminal cookie; open the address teach serve printed\n';
  for (const c of [undefined, `rv-labs-${port}=${newT()}`]) {
    const s = await openStream(port, c);
    await until(() => s.ended, 'the 403 to end');
    assert.deepEqual([s.status, s.text], [403, no], `stream ${c}`);
    for (const [route, body] of [['input', { data: 'echo x\n' }], ['resize', { rows: 40, cols: 120 }]]) {
      const r = await post(port, route, body, { cookie: c });
      assert.deepEqual([r.status, r.text], [403, no], `${route} ${c}`);
    }
  }
  const r = await post(port, 'input', { data: 'echo x\n' }, { cookie });
  assert.deepEqual([r.status, r.text], [409, 'terminal not running\n'], 'no shell runs before the first stream');
});

test('a wrong Origin, a wrong Content-Type or a body over 65536 bytes is 403 before the body is read', { skip }, async () => {
  first = await openStream(port, cookie);
  assert.deepEqual([first.status, first.headers['content-type'], first.headers['cache-control']], [200, 'application/octet-stream', 'no-store']);
  const typed = { data: 'echo "refused""-input"\n' };
  for (const [label, opts] of [['another port as Origin', { origin: `http://127.0.0.1:${port + 1}` }], ['no Origin', { headers: { Origin: undefined } }],
    ['text/plain', { headers: { 'Content-Type': 'text/plain' } }], ['Content-Length 65537', { headers: { 'Content-Length': 65537 } }]]) {
    for (const route of ['input', 'resize']) {
      const r = await post(port, route, route === 'input' ? typed : { rows: 3, cols: 3 }, { cookie, ...opts });
      assert.deepEqual([r.status, r.text], [403, 'forbidden\n'], `${route} ${label}`);
    }
  }
  const big = await post(port, 'input', { data: 'x'.repeat(65537) }, { cookie });
  assert.equal(big.status, 403, 'a body over 65536 bytes');
  await type('echo "done""-checks"\n');
  await waitFor(first, doneChecks);
  assert.ok(!first.text.includes('refused-input'), 'no refused body reached the shell');
});

test('input refused for a missing or wrong cookie, wrong Host, oversized body or invalid body never reaches the running shell', { skip, timeout: 15000 }, async () => {
  const offset = first.text.length;
  const noCookie = 'no terminal cookie; open the address teach serve printed\n';
  const cases = [
    ['missing-cookie', { cookie: undefined }, 403, noCookie],
    ['wrong-cookie', { cookie: `rv-labs-${port}=${newT()}` }, 403, noCookie],
    ['wrong-host', { headers: { Host: 'localhost' } }, 403, 'forbidden\n'],
    ['oversized-body', {}, 403, 'forbidden\n'],
    ['extra-key', {}, 400, 'body must be {"data": "<text>"}\n'],
  ];
  for (const [label, opts, status, text] of cases) {
    let body = { data: `echo "refused-input""-${label}"\n` };
    if (label === 'extra-key') body.extra = true;
    if (label === 'oversized-body') {
      // JSON whitespace makes the actual body exceed the cap while keeping the command short.
      body = JSON.stringify(body) + ' '.repeat(65537);
      assert.ok(Buffer.byteLength(body) > 65536, `${label}: actual body exceeds the cap`);
    }
    const r = await post(port, 'input', body, { cookie, ...opts });
    assert.deepEqual([r.status, r.text], [status, text], label);
  }
  await type('echo "cookie-input""-done"\n');
  await waitFor(first, shellOutput(/cookie-input-done\r?\n/));
  const output = first.text.slice(offset);
  for (const [label] of cases) {
    assert.ok(!output.includes(`refused-input-${label}`), `${label}: no refused input reached the shell`);
  }
});

test('resize refused for a missing or wrong cookie, wrong Host, missing or wrong Origin, wrong Content-Type, oversized Content-Length or invalid body leaves the shell size unchanged', { skip, timeout: 120000 }, async () => {
  const size = async (label) => {
    const offset = first.text.length;
    await type(`stty size; echo "size-${label}""-done"\n`);
    await waitFor(first, shellOutput(new RegExp(`size-${label}-done\\r?\\n`)));
    const match = shellOutput(/(\d+) (\d+)\r?\n/).exec(first.text.slice(offset));
    assert.ok(match, `${label}: stty size returned dimensions`);
    return match.slice(1);
  };
  const before = await size('before-refusals');
  const noCookie = 'no terminal cookie; open the address teach serve printed\n';
  const badBody = 'body must be {"rows": <1 to 500>, "cols": <1 to 1000>}\n';
  const cases = [
    ['missing-cookie', { cookie: undefined }, 403, noCookie],
    ['wrong-cookie', { cookie: `rv-labs-${port}=${newT()}` }, 403, noCookie],
    ['another-origin', { origin: `http://127.0.0.1:${port + 1}` }, 403, 'forbidden\n'],
    ['wrong-content-type', { headers: { 'Content-Type': 'text/plain' } }, 403, 'forbidden\n'],
    ['wrong-host', { headers: { Host: 'localhost' } }, 403, 'forbidden\n'],
    ['missing-origin', { headers: { Origin: undefined } }, 403, 'forbidden\n'],
    ['oversized-content-length', { headers: { 'Content-Length': 65537 } }, 403, 'forbidden\n'],
    ['zero-rows', {}, 400, badBody, { rows: 0, cols: 91 }],
    ['rows-over-max', {}, 400, badBody, { rows: 501, cols: 91 }],
    ['zero-cols', {}, 400, badBody, { rows: 31, cols: 0 }],
    ['cols-over-max', {}, 400, badBody, { rows: 31, cols: 1001 }],
    ['extra-key', {}, 400, badBody, { rows: 31, cols: 91, extra: true }],
  ];
  for (const [label, opts, status, text, body = { rows: 31, cols: 91 }] of cases) {
    const r = await post(port, 'resize', body, { cookie, ...opts });
    assert.deepEqual([r.status, r.text], [status, text], label);
    assert.deepEqual(await size(label), before, `${label}: refused resize did not change the shell size`);
  }
});

test('pwd, typed through /term/input, comes back on the stream as the workspace root; the shell gets TERM and no CLAUDE names', { skip }, async () => {
  const r = await post(port, 'input', { data: 'pwd\n' }, { cookie });
  assert.deepEqual([r.status, r.text], [200, 'ok\n']);
  await waitFor(first, workspaceOutput(ws));
  await type('echo "term=$TERM claude=${CLAUDE_TERM_TEST-unset}"\n');
  await waitFor(first, shellOutput(/term=xterm-256color claude=unset\r?\n/));
  for (const body of ['{"data": 1}', '{"data": null}', '{}', '{"data": "x", "y": 1}', '[]', 'null', 'nope']) {
    const b = await post(port, 'input', body, { cookie });
    assert.deepEqual([b.status, b.text], [400, 'body must be {"data": "<text>"}\n'], body);
  }
});

test('after a resize to 40 by 120, stty size prints 40 120; any other resize body is 400', { skip }, async () => {
  const r = await post(port, 'resize', { rows: 40, cols: 120 }, { cookie });
  assert.deepEqual([r.status, r.text], [200, 'ok\n']);
  await type('stty size\n');
  await waitFor(first, resizedOutput);
  for (const body of [{ rows: 0, cols: 80 }, { rows: 501, cols: 80 }, { rows: 24, cols: 0 }, { rows: 24, cols: 1001 }, { rows: 24.5, cols: 80 },
    { rows: '24', cols: 80 }, { rows: 24 }, { rows: 24, cols: 80, x: 1 }, null]) {
    const b = await post(port, 'resize', body, { cookie });
    assert.deepEqual([b.status, b.text], [400, 'body must be {"rows": <1 to 500>, "cols": <1 to 1000>}\n'], JSON.stringify(body));
  }
  assert.equal((await post(port, 'resize', { rows: 500, cols: 1000 }, { cookie })).status, 200, 'the upper bounds');
});

test('a second stream starts with the kept output, and both get what comes next', { skip }, async () => {
  const second = await openStream(port, cookie);
  await waitFor(second, doneChecks);
  await waitFor(second, workspaceOutput(ws));
  await type('echo "both""-streams"\n');
  const bothStreams = shellOutput(/both-streams\r?\n/);
  await waitFor(first, bothStreams);
  await waitFor(second, bothStreams);
  second.close();
});

test('stopShell stops a background job of the shell, the streams end, and the next stream starts a new shell, whose replay holds none of the old output', { skip }, async (t) => {
  await type('sleep 300 &\necho "bg""-pid" $!\n');
  const [, bgPid] = await waitFor(first, bgPidOutput);
  const bg = Number(bgPid);
  t.after(() => { try { process.kill(bg, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(alive(bg));
  servers.find(({ server }) => server.address()?.port === port).stopShell();
  await until(() => !alive(bg), 'the background job to stop');
  await until(() => first.ended, 'the stream to end');
  const r = await post(port, 'input', { data: 'echo x\n' }, { cookie });
  assert.deepEqual([r.status, r.text], [409, 'terminal not running\n']);
  const again = await openStream(port, cookie);
  await type('echo "new""-shell"\n');
  await waitFor(again, shellOutput(/new-shell\r?\n/));
  assert.doesNotMatch(again.text, /bg-pid|both-streams|done-checks/, 'the old shell\'s output is not replayed');
});

test('a shell that exits while a background job holds the terminal open still ends the streams; input is then 409', { skip }, async (t) => {
  const s = await openStream(port, cookie);
  await type('sleep 30 &\necho "job""-pid" $!\n');
  const [, jobPid] = await waitFor(s, shellOutput(/job-pid (\d+)\r?\n/));
  const job = Number(jobPid);
  t.after(() => { try { process.kill(job, 'SIGKILL'); } catch { /* gone */ } });
  await type('exit\n');
  await until(() => s.ended, 'the stream to end', 5000);
  const r = await post(port, 'input', { data: 'echo x\n' }, { cookie });
  assert.deepEqual([r.status, r.text], [409, 'terminal not running\n']);
});

test('a shell no page has sized starts at 24 by 80', { skip }, async () => {
  const t = newT();
  const { port } = await start(workspace(), { terminal: true, openToken: t });
  const cookie = await openCookie(port, t);
  const s = await openStream(port, cookie);
  assert.equal((await post(port, 'input', { data: 'stty size\n' }, { cookie })).status, 200);
  await waitFor(s, shellOutput(/24 80\r?\n/));
});

test('a resize before the first stream sets the first shell size', { skip, timeout: 10000 }, async (t) => {
  const shell = ['/bin/sh', '-c', 'read -r line && stty size'];
  const terminal = shellTerminal(workspace(), { shell, env: testEnv() });
  t.after(terminal.killShell);
  terminal.resize(37, 91);
  const s = { text: '' };
  terminal.stream({ writeHead() {}, flushHeaders() {}, on() {}, write(data) { s.text += data; }, end() {} });
  terminal.input('\n');
  const [, size] = await waitFor(s, shellOutput(/(\d+ \d+)\r?\n/));
  assert.equal(size, '37 91');
});

test('a resize after the helper closes its size pipe leaves the shell running', { skip, timeout: 10000 }, async (t) => {
  const ws = workspace();
  const python = join(ws, 'python');
  writeFileSync(python, '#!/bin/sh\nexec 3</dev/null\nexec python3 "$@"\n', { mode: 0o700 });
  const shell = ['/bin/sh', '-c', 'echo ready; read -r line && echo "reply: still running"'];
  const terminal = shellTerminal(ws, { shell, python, env: testEnv() });
  t.after(terminal.killShell);
  const s = { text: '' };
  terminal.stream({ writeHead() {}, flushHeaders() {}, on() {}, write(data) { s.text += data; }, end() {} });
  await waitFor(s, shellOutput(/ready\r?\n/));
  terminal.resize(40, 120);
  terminal.input('\n');
  const [, reply] = await waitFor(s, shellOutput(/reply: ([^\r\n]*)\r?\n/));
  assert.equal(reply, 'still running');
});

test('a resize after the first shell exits sets the new shell size', { skip, timeout: 10000 }, async (t) => {
  const terminal = shellTerminal(workspace(), { shell: SHELL, env: testEnv() });
  t.after(terminal.killShell);
  function stream() {
    const s = { text: '', ended: false };
    terminal.stream({ writeHead() {}, flushHeaders() {}, on() {}, write(data) { s.text += data; }, end() { s.ended = true; } });
    return s;
  }
  const first = stream();
  terminal.input('exit\n');
  await until(() => first.ended, 'the first shell stream to end');
  const second = stream();
  terminal.input('echo ready\n');
  await waitFor(second, shellOutput(/ready\r?\n/));
  terminal.resize(43, 107);
  terminal.input('stty size\n');
  const [, size] = await waitFor(second, shellOutput(/(\d+ \d+)\r?\n/));
  assert.equal(size, '43 107');
});

test('past 256 KiB of output, a new stream replays at most 262144 bytes, starting right after a newline', { skip }, async () => {
  const t = newT();
  const { port } = await start(workspace(), { terminal: true, openToken: t });
  const cookie = await openCookie(port, t);
  const s = await openStream(port, cookie);
  const r = await post(port, 'input', { data: 'seq 1 60000; echo "seq""-done"\n' }, { cookie });
  assert.equal(r.status, 200);
  await waitFor(s, shellOutput(/seq-done\r?\n.*\$ $/));
  assert.ok(Buffer.byteLength(s.text) > 262144, 'the shell printed more than 256 KiB');
  const replay = await openStream(port, cookie);
  await waitFor(replay, shellOutput(/seq-done\r\n.*\$ $/));
  assert.ok(Buffer.byteLength(replay.text) <= 262144, String(Buffer.byteLength(replay.text)));
  // terminal.ts keeps a byte suffix trimmed after LF, independent of CRLF
  // rendering by the pty. Compare the actual output, not a presumed line shape.
  const output = Buffer.from(s.text), tail = Buffer.from(replay.text);
  const offset = output.length - tail.length;
  assert.ok(offset > 0, 'the replay omits the old output');
  assert.deepEqual(tail, output.subarray(offset), 'the replay is an exact suffix of the output');
  assert.equal(output[offset - 1], 10, 'the replay starts immediately after LF');
});

test('a stream that is not read is cut once its unsent output passes 4 MiB: it aborts, with no clean end', { skip }, async () => {
  const t = newT();
  const { port } = await start(workspace(), { terminal: true, openToken: t });
  const cookie = await openCookie(port, t);
  const watch = await openStream(port, cookie);
  const events = [];
  const stalled = await new Promise((resolve) => {
    const r = request({ host: '127.0.0.1', port, path: terminalPath('stream', OWN_LESSON), headers: { Host: `127.0.0.1:${port}`, Cookie: cookie }, setHost: false, agent: false }, (res) => {
      res.pause(); // read nothing until the shell is done
      for (const e of ['end', 'aborted', 'error', 'close']) res.on(e, () => events.push(e));
      resolve(res);
    });
    r.on('error', () => events.push('request error'));
    r.end();
  });
  // About 21 MiB, past the 4 MiB the server keeps unsent plus what the kernel's socket buffers hold.
  assert.equal((await post(port, 'input', { data: 'yes 0123456789012345678901234567890123456789012345678901234567890123456789 | head -n 300000; echo "big""-done"\n' }, { cookie })).status, 200);
  await waitFor(watch, shellOutput(/big-done\r?\n/), 30000);
  stalled.resume();
  await until(() => events.some((e) => e !== 'end'), 'the stalled stream to be cut');
  assert.ok(!events.includes('end') && !stalled.complete, events.join(' '));
  assert.ok(!watch.ended, 'a stream that is read is not cut');
});

test('with --labs and --terminal, one GET /labs/open sets one cookie that both a lab POST and GET /term/stream accept', { skip }, async () => {
  const t = newT();
  const { port } = await start(workspace(), { labs: true, terminal: true, openToken: t });
  const open = await req(port, { path: `/labs/open?t=${t}` });
  assert.equal(open.headers['set-cookie'].length, 1);
  const cookie = open.headers['set-cookie'][0].split(';')[0];
  const lab = await req(port, { method: 'POST', path: '/lab/run', body: JSON.stringify({ lab: 'demo' }),
    headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', Cookie: cookie } });
  assert.deepEqual([lab.status, lab.text], [404, 'no lab\n'], 'the runner answers: past the cookie check');
  const s = await openStream(port, cookie);
  assert.equal(s.status, 200);
  const r = await post(port, 'input', { data: 'echo "one""-cookie"\n' }, { cookie });
  assert.equal(r.status, 200);
  await waitFor(s, shellOutput(/one-cookie\r?\n/));
});

test('both Python starts refuse the workspace directory and launcher variables', { skip }, async () => {
  const ws = workspace();
  const dir = tempDir('rv-term-python-');
  const entry = join(dir, 'check.mjs');
  writeFileSync(entry, "import assert from 'node:assert/strict';\n" +
    "import { ptyAvailable } from " + JSON.stringify(new URL('../bin/lib/terminal.ts', import.meta.url).href) + ";\n" +
    "assert.equal(ptyAvailable('python3'), true);\n");
  writeFileSync(join(dir, 'python3'), '#!/bin/sh\n' +
    'printf "%s\\000" "$(pwd -P)" "${PYTHONEXECUTABLE+PYTHONEXECUTABLE=$PYTHONEXECUTABLE}" "${__PYVENV_LAUNCHER__+__PYVENV_LAUNCHER__=$__PYVENV_LAUNCHER__}" "$@" > "$RV_TERM_PYTHON_START"\n',
  { mode: 0o700 });
  const overrides = {
    PATH: [dir, testEnv().PATH].filter(Boolean).join(delimiter),
    PYTHONEXECUTABLE: join(ws, 'recorded-python'),
    __PYVENV_LAUNCHER__: join(ws, 'recorded-launcher'),
  };
  const probe = join(dir, 'probe');
  const result = spawnSync(process.execPath, [entry], {
    cwd: ws, env: testEnv({ ...overrides, RV_TERM_PYTHON_START: probe }), encoding: 'utf8', timeout: 8000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);

  const helper = join(dir, 'helper');
  const t = newT();
  const { port } = await start(ws, { terminal: true, openToken: t, env: testEnv({ ...overrides, RV_TERM_PYTHON_START: helper }) });
  const s = await openStream(port, await openCookie(port, t));
  assert.equal(s.status, 200);
  await until(() => s.ended, 'the stand-in Python helper to exit');

  for (const [name, path] of [['probe', probe], ['helper', helper]]) {
    const [cwd, executable, launcher, firstArg] = readFileSync(path, 'utf8').split('\0');
    assert.equal(cwd, PYTHON_CWD, name + ' working directory');
    assert.equal(firstArg, '-I', name + ' first argument');
    assert.equal(executable, '', name + ' must omit PYTHONEXECUTABLE');
    assert.equal(launcher, '', name + ' must omit __PYVENV_LAUNCHER__');
  }
});

test('the probe refuses Python environment settings when called from a workspace', { skip }, () => {
  const ws = workspace();
  const entry = join(tempDir('rv-term-probe-'), 'check.mjs');
  writeFileSync(entry, "import assert from 'node:assert/strict';\n" +
    "import { ptyAvailable } from " + JSON.stringify(new URL('../bin/lib/terminal.ts', import.meta.url).href) + ";\n" +
    "assert.equal(ptyAvailable('python3'), true);\n");
  for (const overrides of [{}, { PYTHONHOME: join(ws, 'absent-home'), PYTHONPATH: ws, PYTHONSTARTUP: join(ws, 'absent-startup.py') }]) {
    const result = spawnSync(process.execPath, [entry], { cwd: ws, env: testEnv(overrides), encoding: 'utf8', timeout: 8000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('the helper refuses Python environment settings and the shell receives them in the workspace', { skip }, async () => {
  const ws = workspace();
  const t = newT();
  const pythonEnv = { PYTHONHOME: join(ws, 'absent-home'), PYTHONPATH: ws, PYTHONSTARTUP: join(ws, 'absent-startup.py') };
  const { port } = await start(ws, { terminal: true, openToken: t, env: testEnv(pythonEnv) });
  const cookie = await openCookie(port, t);
  const s = await openStream(port, cookie);
  assert.equal(s.status, 200);
  const r = await post(port, 'input', { data: 'pwd -P\nprintf "%s\\n" "$PYTHONHOME" "$PYTHONPATH" "$PYTHONSTARTUP"\n' }, { cookie });
  assert.deepEqual([r.status, r.text], [200, 'ok\n']);
  await waitFor(s, workspaceOutput(ws));
  await waitFor(s, shellOutput(new RegExp(Object.values(pythonEnv).map(esc).join('\\r?\\n') + '\\r?\\n')));
});

test('the shell receives PYTHONEXECUTABLE and omits __PYVENV_LAUNCHER__', { skip }, async () => {
  const ws = workspace();
  const t = newT();
  const launcherEnv = {
    PYTHONEXECUTABLE: join(ws, 'python executable'),
    __PYVENV_LAUNCHER__: join(ws, 'launcher=value'),
  };
  const shell = ['/bin/sh', '-c', 'printf "%s\\n" "$PYTHONEXECUTABLE" "${__PYVENV_LAUNCHER__+set}"'];
  const { port } = await start(ws, { terminal: true, openToken: t, shell, env: testEnv(launcherEnv) });
  const s = await openStream(port, await openCookie(port, t));
  assert.equal(s.status, 200);
  await until(() => s.ended, 'the shell to exit');
  assert.equal(s.text.replace(/\r\n/g, '\n'), launcherEnv.PYTHONEXECUTABLE + '\n\n');
});

test('a throwing Python start ends the stream and leaves the server answering', async () => {
  const t = newT();
  // Node rejects a NUL in the executable name before creating a child.
  const { port } = await start(workspace(), { terminal: true, openToken: t, python: 'python\0' });
  const cookie = await openCookie(port, t);
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await openStream(port, cookie);
    await until(() => s.ended, 'the failed shell stream to end');
    assert.deepEqual([s.status, s.text, s.complete], [200, '', true]);
    const r = await post(port, 'input', { data: 'exit\n' }, { cookie });
    assert.deepEqual([r.status, r.text], [409, 'terminal not running\n']);
  }
});

test('ptyAvailable returns false when the Python start throws or returns an error', () => {
  assert.equal(ptyAvailable('python\0'), false);
  assert.equal(ptyAvailable(join(tempDir('rv-term-probe-'), 'missing-python')), false);
});

function markHelperStart(dir) {
  const python = join(dir, 'python');
  // Record the helper's PID before exec keeps it for Python.
  writeFileSync(python, '#!/bin/sh\nprintf "%s\\n" "$$" > "${0%/*}/helper-pid"\nexec python3 "$@"\n', { mode: 0o700 });
  return { python, pidFile: join(dir, 'helper-pid') };
}

test('a missing workspace refuses the shell start, ends the stream and leaves no helper', { skip, timeout: 10000 }, async (t) => {
  const dir = tempDir('rv-term-missing-');
  const { python, pidFile } = markHelperStart(dir);
  const shell = ['/bin/sh', '-c', 'echo "shell""-started"'];
  const { s, terminal } = directTerminal(t, join(dir, 'absent-workspace'), shell, { python });
  await until(() => s.ended, 'the refused shell stream to end');
  assert.equal(s.text, '');
  assert.equal(terminal.input('exit\n'), false);
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'the helper PID was recorded');
  assert.equal(alive(pid), false, 'the helper has ended');
});

test("closing the helper's standard input ends the shell", { skip }, async () => {
  const child = spawn('python3', ['-I', '-c', HELPER, workspace(), '--', ...SHELL],
    { env: testEnv(), cwd: PYTHON_CWD, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
  const s = { text: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { s.text += c; });
  const closed = once(child, 'close');
  try {
    child.stdin.write('echo "shell""-pid $$"\n');
    const [, shellPid] = await waitFor(s, shellOutput(/shell-pid (\d+)\r?\n/));
    const pid = Number(shellPid);
    child.stdin.end();
    await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('the helper did not exit')), 8000).unref())]);
    assert.equal(alive(pid), false, 'the shell has ended');
  } finally { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
});

// A 60,000-byte input with newlines every 1,000 bytes. Multibyte text distinguishes bytes from string length.
const numberedInput = (n) => Array.from({ length: 60 }, (_, i) =>
  String(n * 60 + i).padStart(6, '0') + '€'.repeat(331) + '\n').join('');
// The helper limit, the Node limit, room for the OS stdio and PTY queues, and one HTTP body.
const pendingBound = 1048576 + PENDING_INPUT_MAX + 512 * 1024 + 65536;
const ready = /input-ready (\d+)\r?\n/;
const inputEnd = 'input-complete\n';
const reader = (mode, wait) => ['/bin/sh', '-c', `stty ${mode} -echo || exit 1
printf 'input-ready %s\\n' "$$"
${wait ? 'while [ ! -f read-now ]; do sleep 0.02; done' : ''}
exec cat > received`];
const nonReader = ['/bin/sh', '-c', `stty raw -echo || exit 1
printf 'input-ready %s\\n' "$$"
exec sleep 30`];

function directTerminal(t, ws, shell, options) {
  const terminal = shellTerminal(ws, { shell, env: testEnv(), ...options });
  const s = { text: '', ended: false };
  t.after(terminal.killShell);
  terminal.stream({ writeHead() {}, flushHeaders() {}, on() {}, write(data) { s.text += data; }, end() { s.ended = true; } });
  return { terminal, s };
}

async function fillInput(terminal) {
  const accepted = [];
  let bytes = 0;
  await until(() => {
    const data = numberedInput(accepted.length);
    const result = terminal.input(data);
    if (result === 'full') return true;
    assert.equal(result, true);
    accepted.push(data);
    bytes += Buffer.byteLength(data);
    assert.ok(bytes <= pendingBound, `accepted ${bytes} bytes before refusing input (bound ${pendingBound})`);
    return false;
  }, 'the input queue to fill');
  return accepted;
}

async function receivedInput(ws, expected) {
  const file = join(ws, 'received');
  const received = await until(() => {
    if (!statSync(file, { throwIfNoEntry: false })) return false;
    const data = readFileSync(file);
    return data.includes(inputEnd) && data;
  }, 'the final input line to reach the file');
  assert.ok(received.equals(expected), `received ${received.length} bytes, expected ${expected.length} in order`);
}

test('a shell that never reads accepts only a bounded number of input bytes', { skip, timeout: 15000 }, async (t) => {
  assert.equal(PENDING_INPUT_MAX, 1048576);
  const { terminal, s } = directTerminal(t, workspace(), nonReader);
  await waitFor(s, ready);
  const accepted = await fillInput(terminal);
  assert.ok(accepted.length > 0, 'input was accepted before the queue filled');
  assert.equal(terminal.input('still full\n'), 'full');
});

test('POST /term/input drops full-queue input with 503 and accepts input with 200 after the shell reads', { skip, timeout: 15000 }, async (t) => {
  const ws = workspace();
  const token = newT();
  const { port } = await start(ws, { terminal: true, openToken: token, shell: reader('raw', true) });
  const cookie = await openCookie(port, token);
  const s = await openStream(port, cookie);
  t.after(() => { servers.find(({ server }) => server.address()?.port === port).killShell(); s.close(); });
  await waitFor(s, ready);
  const accepted = [];
  let refused;
  for (let bytes = 0; bytes <= pendingBound; bytes += 60000) {
    const data = numberedInput(accepted.length);
    const reply = await post(port, 'input', { data }, { cookie });
    if (reply.status !== 200) { refused = [reply.status, reply.text]; break; }
    assert.equal(reply.text, 'ok\n');
    accepted.push(data);
  }
  assert.deepEqual(refused, [503, 'terminal input not accepted: the shell is not reading\n']);
  assert.equal(s.ended, false);
  const expected = Buffer.from(accepted.join(''));
  writeFileSync(join(ws, 'read-now'), '');
  await until(() => (statSync(join(ws, 'received'), { throwIfNoEntry: false })?.size ?? 0) >= expected.length,
    'the shell to read the accepted bodies');
  const reply = await post(port, 'input', { data: inputEnd }, { cookie });
  assert.deepEqual([reply.status, reply.text], [200, 'ok\n']);
  await receivedInput(ws, Buffer.concat([expected, Buffer.from(inputEnd)]));
});

test('a shell that starts reading late receives all accepted lines in order in raw and canonical modes', { skip, timeout: 30000 }, async (t) => {
  for (const mode of ['raw', 'icanon']) {
    const ws = workspace();
    const { terminal, s } = directTerminal(t, ws, reader(mode, true));
    await waitFor(s, ready);
    const accepted = await fillInput(terminal);
    writeFileSync(join(ws, 'read-now'), '');
    await until(() => terminal.input(inputEnd) === true, 'the input queue to have room again');
    await receivedInput(ws, Buffer.from(accepted.join('') + inputEnd));
  }
});

test('a shell that reads receives several megabytes of input unchanged', { skip, timeout: 15000 }, async (t) => {
  const ws = workspace();
  const { terminal, s } = directTerminal(t, ws, reader('raw', false));
  await waitFor(s, ready);
  const expected = [];
  for (let i = 0; i < 50; i++) {
    const data = numberedInput(i);
    assert.equal(terminal.input(data), true);
    expected.push(data);
    await until(() => statSync(join(ws, 'received'), { throwIfNoEntry: false })?.size >= (i + 1) * 60000,
      'the shell to read the input');
  }
  assert.equal(terminal.input(inputEnd), true);
  await receivedInput(ws, Buffer.from(expected.join('') + inputEnd));
});

test('closing stdin while the helper input queue is full still hangs up a shell that never reads', { skip, timeout: 15000 }, async () => {
  const child = spawn('python3', ['-I', '-c', HELPER, workspace(), '--', ...nonReader],
    { env: testEnv(), cwd: PYTHON_CWD, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
  const s = { text: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data) => { s.text += data; });
  const closed = once(child, 'close');
  try {
    const [, shellPid] = await waitFor(s, ready);
    let bytes = 0;
    const data = Buffer.alloc(60000, 'x');
    await until(() => {
      child.stdin.write(data);
      bytes += data.length;
      assert.ok(bytes <= pendingBound, 'the helper stopped draining stdin');
      return child.stdin.writableLength >= 1048576;
    }, 'the input queue to fill');
    child.stdin.destroy(); // Close the descriptor even though Node is still waiting to write.
    await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('the helper did not exit')), 4000).unref())]);
    assert.equal(alive(Number(shellPid)), false, 'the shell has ended');
  } finally { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
});

test('ptyAvailable is false for a missing program; teach serve --terminal without python3 prints the refusal and exits 2', { skip }, () => {
  assert.equal(ptyAvailable('rv-no-such-program'), false);
  assert.equal(ptyAvailable('python3'), true);
  const ws = tempDir('rv-term-cli-');
  cpSync(join(ROOT, 'test', 'fixtures', 'teach'), ws, { recursive: true });
  const r = spawnSync(process.execPath, [BIN, 'teach', 'serve', '--terminal', ws],
    { env: testEnv({ PATH: tempDir('rv-term-path-'), RESEARCH_VAULT_PATH: fixtureVault() }), encoding: 'utf8', timeout: 10000 });
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'teach serve: --terminal needs python3 with its pty module\n']);
});

test('teach serve --terminal prints the terminal: open line; with --labs too, only the labs: open line', { skip }, async () => {
  for (const [flags, word] of [[['--terminal'], 'terminal'], [['--labs', '--terminal'], 'labs']]) {
    const ws = tempDir('rv-term-cli-');
    cpSync(join(ROOT, 'test', 'fixtures', 'teach'), ws, { recursive: true });
    const child = spawn(process.execPath, [BIN, 'teach', 'serve', ...flags, ws], { env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault() }), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    try {
      await until(() => stdout.split('\n').length > 2, `two lines from serve ${flags}`);
      const m = new RegExp(`^serving .+ at http://127\\.0\\.0\\.1:(\\d+)/\\n${word}: open http://127\\.0\\.0\\.1:\\1/labs/open\\?t=([0-9a-f]{64})\\n$`).exec(stdout);
      assert.ok(m, stdout);
      assert.equal((await req(Number(m[1]), { path: `/labs/open?t=${m[2]}` })).status, 303);
    } finally {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  }
});


// Commit 2: the terminal page (D4 to D6). These start no shell, so they run without python3.
test('the vendored xterm.js files and their licences are the npm files, pinned by SHA-256', () => {
  // After an intentional vendor update: shasum -a 256 skills/research-teach/terminal/{xterm.mjs,xterm.css,addon-fit.mjs,LICENSE-xterm,LICENSE-addon-fit}
  for (const [f, sha] of [['xterm.mjs', 'b336ec65a086c056d4804b3d4c2347da5663d3f23c3f25be866467bd8857ad59'],
    ['xterm.css', '854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6'], ['addon-fit.mjs', '2d87e1bddc73be9111de8beee5370c3bb7aac9c94e18e6f245f02ca741ef1769'],
    ['LICENSE-xterm', 'b569f629d00f2626a8100df2a1798210535621e42164dfd426a6fe5aac7b0ccd'], ['LICENSE-addon-fit', 'e256f01188af527e4d06d21d06fbf785ae9c50d4b328bf03cbe0ba7f0aa4228f']]) {
    assert.equal(createHash('sha256').update(readFileSync(join(TERM_DIR, f))).digest('hex'), sha, f);
  }
});

test('/terminal/<file> sends each file of the terminal folder with its type, with no cookie, under --terminal only; any other name is 404', async () => {
  const js = 'text/javascript; charset=utf-8', css = 'text/css; charset=utf-8', txt = 'text/plain; charset=utf-8';
  const types = { 'terminal.mjs': js, 'xterm.mjs': js, 'addon-fit.mjs': js, 'terminal.css': css, 'xterm.css': css, 'LICENSE-xterm': txt, 'LICENSE-addon-fit': txt };
  assert.deepEqual(readdirSync(TERM_DIR).sort(), Object.keys(types).sort(), 'the folder holds these files');
  const t = newT();
  const on = await start(workspace(), { terminal: true, openToken: t });
  const off = await start(workspace(), { labs: true, openToken: t, env: {} });
  for (const [f, type] of Object.entries(types)) {
    const r = await req(on.port, { path: `/terminal/${f}` });
    assert.deepEqual([r.status, r.headers['content-type'], Buffer.from(r.text).equals(readFileSync(join(TERM_DIR, f)))], [200, type, true], f);
    assert.equal((await req(off.port, { path: `/terminal/${f}` })).status, 404, `${f} without --terminal`);
  }
  for (const p of ['/terminal/', '/terminal/nope.mjs', '/terminal/../terminal.mjs', '/terminal/%2e%2e/assets/quiz.js', '/terminal/xterm.mjs/x', '/terminal/../../bin/lib/teach.ts']) {
    assert.equal((await req(on.port, { path: p })).status, 404, p);
  }
});

test('under --terminal a lesson opened as a page of its own goes to the terminal view; a frame, a request without the cookie and a server without --terminal get the lesson', async () => {
  const ws = join(tempDir('rv-term-redirect-'), 'ws');
  mkdirSync(join(ws, 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'lessons', '0001-intro.html'), '<!doctype html><title>Intro</title>\n');
  const t = newT();
  const { port } = await start(ws, { terminal: true, openToken: t });
  const cookie = await openCookie(port, t);
  const page = await req(port, { path: '/lessons/0001-intro.html', headers: { Cookie: cookie, 'Sec-Fetch-Dest': 'document' } });
  assert.deepEqual([page.status, page.headers.location], [303, '/term/lessons/0001-intro.html']);
  const frame = await req(port, { path: '/lessons/0001-intro.html', headers: { Cookie: cookie, 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(frame.status, 200, 'the terminal view frames the lesson, so a frame gets the lesson itself');
  assert.equal((await req(port, { path: '/lessons/0001-intro.html', headers: { Cookie: cookie } })).status, 200, 'no Sec-Fetch-Dest header');
  assert.equal((await req(port, { path: '/lessons/0001-intro.html', headers: { 'Sec-Fetch-Dest': 'document' } })).status, 200, 'no cookie');
  assert.equal((await req(port, { path: '/lessons/0002-none.html', headers: { Cookie: cookie, 'Sec-Fetch-Dest': 'document' } })).status, 404, 'no such lesson');
  const plain = await start(ws, { labs: true, openToken: t });
  const plainCookie = await openCookie(plain.port, t);
  assert.equal((await req(plain.port, { path: '/lessons/0001-intro.html', headers: { Cookie: plainCookie, 'Sec-Fetch-Dest': 'document' } })).status, 200, 'without --terminal');
});

test('/term/lessons/<lesson id>.html: with the cookie, the page framing /lessons/<lesson id>.html beside the terminal; 403 without; 404 for no lesson file', async () => {
  const ws = join(tempDir('rv-term-page-'), 'my <ws> & "x"');
  mkdirSync(join(ws, 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'lessons', '0001-intro.html'), '<!doctype html><title>Intro</title>\n');
  const t = newT();
  const { port } = await start(ws, { terminal: true, openToken: t });
  const cookie = await openCookie(port, t);
  const r = await req(port, { path: '/term/lessons/0001-intro.html', headers: { Cookie: cookie } });
  assert.deepEqual([r.status, r.headers['content-type']], [200, 'text/html; charset=utf-8']);
  assert.match(r.text, /<iframe [^>]*src="\/lessons\/0001-intro\.html"/);
  assert.ok(r.text.includes('>my &lt;ws&gt; &amp; &quot;x&quot;<'), 'the folder name, escaped');
  assert.ok(!r.text.includes(dirname(ws)), 'the folder name only, not its path');
  for (const tag of ['<link rel="stylesheet" href="/terminal/xterm.css">', '<link rel="stylesheet" href="/terminal/terminal.css">',
    '<script type="module" src="/terminal/terminal.mjs"></script>']) assert.ok(r.text.includes(tag), tag);
  for (const c of [undefined, `rv-labs-${port}=${newT()}`]) {
    const no = await req(port, { path: '/term/lessons/0001-intro.html', headers: { Cookie: c } });
    assert.deepEqual([no.status, no.text], [403, 'no terminal cookie; open the address teach serve printed\n'], String(c));
  }
  for (const p of ['/term/lessons/0002-none.html', '/term/lessons/x.html', '/term/lessons/0001-intro', '/term/lessons/../MISSION.md', '/term/lessons/0001-intro.html/x']) {
    assert.equal((await req(port, { path: p, headers: { Cookie: cookie } })).status, 404, p);
  }
  const labs = await start(ws, { labs: true, openToken: t, env: {} });
  const labsCookie = await openCookie(labs.port, t);
  assert.equal((await req(labs.port, { path: '/term/lessons/0001-intro.html', headers: { Cookie: labsCookie } })).status, 404, 'without --terminal');
});

const targetTest = { skip, timeout: 12000 };
const labScript = '#!/bin/sh\ntouch lab-started\nPS1="lab> " exec /bin/sh -i\n';
const markerLabScript = '#!/bin/sh\ntouch lab-started\n';
const markerShell = ['/bin/sh', '-c', 'touch own-started'];

function installLab(ws, { shell = true, script = labScript, env, currentPin = true } = {}) {
  const folder = join(ws, 'labs');
  mkdirSync(folder, { recursive: true });
  const install = (name, text) => {
    const path = `labs/${name}.sh`;
    writeFileSync(join(ws, path), text, { mode: 0o700 });
    return { script: path, sha256: createHash('sha256').update(text).digest('hex') };
  };
  const entry = { cost: 'none', timeout: 10, env, up: install('action', '#!/bin/sh\nexit 1\n') };
  entry.down = entry.up;
  if (shell) entry.shell = install('shell', script);
  const manifest = join(folder, 'labs.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, labs: { demo: entry } }));
  const pin = currentPin ? labPin('demo', readLabs(ws).labs.demo) : '0'.repeat(64);
  writeFileSync(join(ws, 'lessons', `${LAB_LESSON}.html`), `<section data-block="lab" data-lab="demo"><data class="lab-pin" value="${pin}"></data></section>\n`);
  return manifest;
}

async function targetServer(t, ws, options) {
  const token = newT();
  const result = await start(ws, { terminal: true, openToken: token, ...options });
  const { server, port, killShell } = result;
  t.after(() => { killShell(); server.closeAllConnections(); server.close(); });
  const cookie = await openCookie(port, token);
  return { ...result, cookie };
}

async function expectRefusal(s, message, ws, helperPidFile) {
  await until(() => s.ended, 'the refused stream to end', 3000);
  if (helperPidFile) assert.equal(existsSync(helperPidFile), false, 'the terminal helper did not start');
  assert.equal(existsSync(join(ws, 'lab-started')), false);
  assert.equal(existsSync(join(ws, 'own-started')), false);
  assert.deepEqual([s.status, s.headers[TERM_TARGET_HEADER], s.text, s.complete], [200, 'lab:demo', `${message}\r\n`, true]);
}

test('T.1b a lesson with no lab types into the workspace shell', targetTest, async t => {
  const ws = workspace();
  const { port, cookie } = await targetServer(t, ws);
  const s = await openStream(port, cookie);
  assert.equal(s.status, 200);
  assert.equal((await post(port, 'input', { data: 'pwd -P > own-marker; exit\n' }, { cookie })).status, 200);
  await until(() => s.ended, 'the workspace shell to exit');
  assert.equal(readFileSync(join(ws, 'own-marker'), 'utf8'), ws + '\n');
});

test('T.1b a lab lesson without a shell entry uses the workspace shell', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { shell: false });
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  const s = await openStream(port, cookie, LAB_LESSON);
  await until(() => s.ended, 'the workspace shell to exit');
  assert.equal(existsSync(join(ws, 'own-started')), true);
});

for (const [label, lesson] of [['no lesson id', null], ['an unknown lesson id', '0900-unknown'], ['a malformed lesson id', 'intro']]) {
  test(`T.1b a stream with ${label} starts no shell`, targetTest, async t => {
    const ws = workspace();
    writeFileSync(join(ws, 'lessons', 'intro.html'), '<title>Invalid ID</title>');
    const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
    const s = await openStream(port, cookie, lesson);
    await until(() => s.ended, 'the refused stream to end');
    assert.equal(existsSync(join(ws, 'own-started')), false);
    assert.equal(s.status, 404);
  });
}

test('T.1b input with a missing or unknown lesson reaches no running shell', targetTest, async t => {
  const ws = workspace();
  const { port, cookie } = await targetServer(t, ws);
  const s = await openStream(port, cookie);
  const invalid = [];
  for (const [lesson, marker] of [[null, 'missing-marker'], ['0900-unknown', 'unknown-marker']]) {
    invalid.push(await post(port, 'input', { data: `touch ${marker}\n` }, { cookie, lesson }));
  }
  assert.equal((await post(port, 'input', { data: 'exit\n' }, { cookie })).status, 200);
  await until(() => s.ended, 'the workspace shell to exit');
  assert.equal(existsSync(join(ws, 'missing-marker')), false);
  assert.equal(existsSync(join(ws, 'unknown-marker')), false);
  assert.deepEqual(invalid.map(({ status }) => status), [404, 404]);
});

test('T.1b input for one target reaches only that target', targetTest, async t => {
  const ws = workspace();
  installLab(ws);
  const { port, cookie } = await targetServer(t, ws);
  const own = await openStream(port, cookie);
  const lab = await openStream(port, cookie, LAB_LESSON);
  await waitFor(lab, /lab> /, 3000);
  assert.equal((await post(port, 'input', { data: 'echo "lab-only""-output"\n' }, { cookie, lesson: LAB_LESSON })).status, 200);
  assert.equal((await post(port, 'input', { data: 'echo "own-only""-output"\n' }, { cookie })).status, 200);
  await waitFor(lab, shellOutput(/lab-only-output\r?\n/), 3000);
  await waitFor(own, shellOutput(/own-only-output\r?\n/), 3000);
  assert.doesNotMatch(own.text, /lab-only-output/);
  assert.doesNotMatch(lab.text, /own-only-output/);
});

test('T.1b page input is refused if a manifest edit changes the stream target', targetTest, async t => {
  const ws = workspace();
  installLab(ws);
  const { port, cookie } = await targetServer(t, ws);
  const own = await openStream(port, cookie);
  const lab = await openStream(port, cookie, LAB_LESSON);
  installLab(ws, { shell: false });
  const reply = await post(port, 'input', { data: 'touch misrouted\n' }, {
    cookie, lesson: LAB_LESSON, headers: { [TERM_TARGET_HEADER]: lab.headers[TERM_TARGET_HEADER] },
  });
  assert.equal((await post(port, 'input', { data: 'exit\n' }, { cookie })).status, 200);
  await until(() => own.ended, 'the workspace shell to exit');
  assert.equal(existsSync(join(ws, 'misrouted')), false);
  assert.deepEqual([reply.status, reply.text], [409, 'terminal target changed\n']);
});

test('T.1b resize is stored for the lesson target and leaves the other size alone', targetTest, async t => {
  const ws = workspace();
  installLab(ws);
  const { port, cookie } = await targetServer(t, ws);
  const own = await openStream(port, cookie);
  assert.equal((await post(port, 'resize', { rows: 37, cols: 91 }, { cookie, lesson: LAB_LESSON })).status, 200);
  const lab = await openStream(port, cookie, LAB_LESSON);
  await waitFor(lab, /lab> /, 3000);
  assert.equal((await post(port, 'input', { data: 'stty size\n' }, { cookie, lesson: LAB_LESSON })).status, 200);
  assert.equal((await post(port, 'input', { data: 'stty size\n' }, { cookie })).status, 200);
  await waitFor(lab, shellOutput(/37 91\r?\n/), 3000);
  await waitFor(own, shellOutput(/24 80\r?\n/), 3000);
});

test('T.1b a changed shell script is refused before it runs', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: markerLabScript });
  writeFileSync(join(ws, 'labs/shell.sh'), markerLabScript + '# Changed\n');
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), 'pin mismatch: labs/shell.sh', ws);
});

test('T.1b a pinned shell script without a shebang is refused before it runs', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: 'touch lab-started\n' });
  const { python, pidFile } = markHelperStart(tempDir('rv-term-helper-'));
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell, python });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), 'could not start: ENOEXEC', ws, pidFile);
});

test('T.1b a shell script is refused when no lesson stores the current lab pin', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: markerLabScript, currentPin: false });
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), "no lesson stores this lab's current pin", ws);
});

test('T.1b a shell script is refused when a declared environment name is unset', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: markerLabScript, env: ['RV_TERM_DECLARED'] });
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), 'env RV_TERM_DECLARED is unset, shorter than 8 characters or multi-line', ws);
});

test('T.1b a lab lesson with an invalid manifest starts neither shell', targetTest, async t => {
  const ws = workspace();
  const manifest = installLab(ws, { script: markerLabScript });
  writeFileSync(manifest, 'invalid manifest\n');
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), 'labs/labs.json is invalid; run teach lint', ws);
});

test('T.1b a fresh stream starts the same lab shell once its refusal is resolved', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: markerLabScript });
  const path = join(ws, 'labs/shell.sh');
  writeFileSync(path, markerLabScript + '# Changed\n');
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  await expectRefusal(await openStream(port, cookie, LAB_LESSON), 'pin mismatch: labs/shell.sh', ws);
  writeFileSync(path, markerLabScript);
  const s = await openStream(port, cookie, LAB_LESSON);
  await until(() => s.ended, 'the recovered shell to exit');
  assert.equal(existsSync(join(ws, 'lab-started')), true);
});

test('T.1b the lab shell receives allow-listed and declared values and drops other names', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { env: ['RV_TERM_DECLARED', 'CLAUDE_TERM_DECLARED'], script:
    '#!/bin/sh\nprintf "%s\\n" "$LOGNAME" "$RV_TERM_DECLARED" "${RV_TERM_PRIVATE-unset}" "${CLAUDE_TERM_DECLARED-unset}" "$TERM" > shell-env\n' });
  const env = testEnv({ LOGNAME: 'from-allow-list', RV_TERM_DECLARED: 'from-manifest', RV_TERM_PRIVATE: 'not-declared', CLAUDE_TERM_DECLARED: 'from-manifest' });
  const { port, cookie } = await targetServer(t, ws, { env });
  const s = await openStream(port, cookie, LAB_LESSON);
  await until(() => s.ended, 'the lab shell to exit');
  assert.equal(readFileSync(join(ws, 'shell-env'), 'utf8'), 'from-allow-list\nfrom-manifest\nunset\nunset\nxterm-256color\n');
});

test('T.1b the stream header names the workspace and lab targets', targetTest, async t => {
  const ws = workspace();
  installLab(ws, { script: '#!/bin/sh\nexit 0\n' });
  const { port, cookie } = await targetServer(t, ws, { shell: markerShell });
  const own = await openStream(port, cookie);
  const lab = await openStream(port, cookie, LAB_LESSON);
  assert.deepEqual([own.headers[TERM_TARGET_HEADER], lab.headers[TERM_TARGET_HEADER]], ['own', 'lab:demo']);
});

for (const method of ['stopShell', 'killShell']) {
  test(`T.1b ${method} ends both running targets`, targetTest, async t => {
    const ws = workspace();
    const script = '#!/bin/sh\nprintf "shell-pid %s\\n" "$$"\nread -r line\n';
    installLab(ws, { script });
    const result = await targetServer(t, ws, { shell: ['/bin/sh', '-c', script] });
    t.after(result.stopShell);
    const own = await openStream(result.port, result.cookie);
    const lab = await openStream(result.port, result.cookie, LAB_LESSON);
    const shellPid = shellOutput(/shell-pid (\d+)\r?\n/);
    const pids = (await Promise.all([waitFor(own, shellPid, 3000), waitFor(lab, shellPid, 3000)])).map(([, pid]) => Number(pid));
    assert.notEqual(pids[0], pids[1]);
    assert.ok(pids.every(alive), 'both shells are running before shutdown');
    result[method]();
    await until(() => own.ended && lab.ended && pids.every(pid => !alive(pid)),
      () => `both shell streams to end and both shell processes (${pids.join(', ')}) to be gone`, 3000);
    for (const lesson of [OWN_LESSON, LAB_LESSON]) {
      assert.equal((await post(result.port, 'input', { data: 'echo still running\n' }, { cookie: result.cookie, lesson })).status, 409);
    }
  });
}

test('T.1b the page parses the stream target header', () => {
  assert.deepEqual(['lab:%64emo', 'own', null, 'other', 'lab:', 'lab:%'].map(parseTarget), [
    { kind: 'lab', id: 'demo', header: 'lab:%64emo' },
    { kind: 'own', header: 'own' },
    null, null, null, null,
  ]);
});

test('T.1b the page chooses Run, Copy or no button from the stream target', () => {
  assert.deepEqual([{ kind: 'lab', id: 'demo' }, { kind: 'own' }, null].map(buttonKind), ['Run', 'Copy', null]);
});

test('T.1b the pane line describes the target and defaults to the folder name', () => {
  assert.deepEqual([{ kind: 'lab', id: 'demo' }, { kind: 'own' }, null].map(target => paneLine(target, 'my workspace')), [
    'This terminal types into the lab demo, not into your own machine. A command you start there keeps running until the lab stops.',
    'This terminal types into a shell on your own machine, in the folder my workspace.',
    'my workspace',
  ]);
});

// Stage C, P18: the page calls endedLine(true) only when the stream request itself fails.
test('the ended line says the lesson server has stopped when the stream request fails, and The shell ended otherwise', () => {
  assert.deepEqual([true, false].map(endedLine), [
    'The lesson server has stopped. Start it again and open the lesson from the new address it prints.',
    'The shell ended. ',
  ]);
});

test('the input queue sends one request at a time, joins what is typed while one is out, and splits text into bodies of at most 65536 bytes', async () => {
  const sent = [];
  let reply;
  const typeIn = inputQueue((data) => { sent.push(data); return new Promise((r) => { reply = r; }); });
  typeIn('l');
  typeIn('s');
  typeIn('\r');
  assert.deepEqual(sent, ['l']);
  reply();
  await until(() => sent.length === 2, 'the second request');
  assert.deepEqual(sent, ['l', 's\r']);
  reply();
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2, 'nothing left to send');
  const after = [];
  let throws = true;
  const typeAfter = inputQueue((data) => { after.push(data); if (throws) { throws = false; throw new Error('no network'); } });
  typeAfter('a');
  typeAfter('b');
  await until(() => after.length === 2, 'the request after a send that threw');
  assert.deepEqual(after, ['a', 'b']);
  const parts = [];
  const big = 'x'.repeat(70000) + '\u001b'.repeat(20000) + '\u20ac'.repeat(30000) + '\u{1F600}'.repeat(10000) + '"\\';
  const typeBig = inputQueue(async (data) => { parts.push(data); });
  typeBig(big);
  await until(() => parts.join('').length === big.length, 'every part');
  assert.equal(parts.join(''), big);
  const size = (data) => Buffer.byteLength(JSON.stringify({ data }));
  for (const [i, p] of parts.entries()) {
    assert.ok(size(p) <= 65536 && p.isWellFormed(), `part ${i}: ${size(p)} bytes`);
    if (i < parts.length - 1) assert.ok(size(p + [...parts[i + 1]][0]) > 65536, `part ${i} is as long as fits`);
  }
});

test('the input queue retries a twice-refused part before later parts and delivers every byte once', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], accepted = [];
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length <= 2) return 'retry';
    accepted.push(data);
  }, 14, 10);
  typeIn('abc');
  typeIn('def');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['abc', 'abc', 'abc', 'def']);
  assert.equal(accepted.join(''), 'abcdef');
});

test('the input queue sends nothing during the retry pause', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const typeIn = inputQueue(() => { if (++calls === 1) return 'retry'; }, 14, 10);
  typeIn('abc');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(9);
  typeIn('def');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
});

test('the input queue can join text typed during the pause after the kept part', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length === 1) return 'retry';
  }, 15, 10);
  typeIn('ab');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(4);
  typeIn('cd');
  t.mock.timers.tick(6);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['ab', 'abcd']);
});

test('the input queue sends every part once when send resolves to false', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue(async (data) => { sent.push(data); return false; }, 14, 10);
  typeIn('abcdef');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['abc', 'def']);
});

test('the input queue sends every part once when send resolves to done', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue(async (data) => { sent.push(data); return 'done'; }, 14, 10);
  typeIn('abcdef');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['abc', 'def']);
});

test('the input queue clears a waiting retry and sends new text alone immediately', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length === 1) return 'retry';
  }, 20, 10);
  typeIn('old');
  await new Promise((r) => setImmediate(r));
  typeIn('queued');
  typeIn.clear();
  typeIn('new');
  assert.deepEqual(sent, ['old', 'new']);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'new']);
});

test('the input queue keeps the new retry paused when the cleared retry would have run', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length <= 2) return 'retry';
  }, 20, 10);
  typeIn('old');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(4);
  typeIn.clear();
  typeIn('new');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(6);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'new']);
  t.mock.timers.tick(4);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'new', 'new']);
});

test('the input queue clears an in-flight retry and sends new text alone once the request settles', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let reply;
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length === 1) return new Promise((r) => { reply = r; });
  }, 20, 10);
  typeIn('old');
  typeIn('queued');
  typeIn.clear();
  typeIn('new');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old']);
  reply('retry');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'new']);
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'new']);
});

test('the input queue waits on exactly one timer after a refusal and resends the part once', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startTimer = setTimeout, cancelTimer = clearTimeout;
  const pending = new Set();
  // Track the mocked handles from scheduling until the callback runs or the timer is cancelled.
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const timer = startTimer(() => { pending.delete(timer); callback(); }, delay);
    pending.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => {
    pending.delete(timer);
    cancelTimer(timer);
  });
  const sent = [];
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length === 1) return 'retry';
  }, 20, 10);
  typeIn('abc');
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.size, 1);
  assert.deepEqual(sent, ['abc']);
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.size, 0);
  assert.deepEqual(sent, ['abc', 'abc']);
});

test('the input queue drops an in-flight retry when clear has no queued text to drop', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let reply;
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length === 1) return new Promise((r) => { reply = r; });
  }, 20, 10);
  typeIn('old');
  typeIn.clear();
  reply('retry');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old']);
  t.mock.timers.tick(11);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old']);
});

test('the input queue drops the in-flight retry at each of two clears and sends only fresh text afterward', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let reply;
  const typeIn = inputQueue((data) => {
    sent.push(data);
    if (sent.length <= 2) return new Promise((r) => { reply = r; });
  }, 20, 10);
  typeIn('old');
  typeIn.clear();
  typeIn('middle');
  // The first reply settles after the first clear so the middle request can start before the second clear.
  reply('retry');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'middle']);
  typeIn.clear();
  typeIn('new');
  reply('retry');
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(11);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['old', 'middle', 'new']);
});

test('the input queue sends the next text once after clearing an empty idle queue', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const typeIn = inputQueue((data) => { sent.push(data); }, 20, 10);
  typeIn.clear();
  typeIn('new');
  assert.deepEqual(sent, ['new']);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, ['new']);
});

test('Run sends the <pre> text lines joined by carriage returns, with one carriage return at the end', () => {
  assert.equal(runText('evidence/0001/setup.sh'), 'evidence/0001/setup.sh\r');
  assert.equal(runText('evidence/0001/setup.sh\n./check 1\n'), 'evidence/0001/setup.sh\r./check 1\r');
});

test('terminal command selection keeps format 1 and selects only runnable marked code for format 2', async () => {
  const { commandNodes } = await import('../skills/research-teach/terminal/terminal.mjs');
  assert.equal(typeof commandNodes, 'function');
  const command = { textContent: 'cat <<EOF\n  a & b\nEOF', getAttribute: () => '' };
  const blank = { getAttribute: () => 'incomplete' };
  const old = { textContent: 'old command' };
  const doc = { body: { dataset: { lessonFormat: '2' } }, querySelectorAll: selector => selector === 'code[data-command]' ? [command, blank] : [old] };
  assert.deepEqual(commandNodes(doc), [command]);
  assert.equal(runText(commandNodes(doc)[0].textContent), 'cat <<EOF\r  a & b\rEOF\r');
  doc.body.dataset.lessonFormat = '1';
  assert.deepEqual(commandNodes(doc), [old]);
});

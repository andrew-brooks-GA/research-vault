// Spec 49: the lab manifest, pins, lab address and every refusal of `teach serve --labs` (commit 1), and the runner,
// the redactor, the widget and the export's refusals (commit 2). Every script a test here starts is written by the test
// under a temp directory, and every test leaves no process of a group it started.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, symlinkSync, rmSync, unlinkSync, chmodSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { labStepsHtml } from '../bin/lib/teach.ts';
import { readmeDraft } from '../bin/lib/teach-pages.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { readLabs, labPin, lessonLab, lineRedactor, secretHits, isLabText } from '../bin/lib/labs.ts';
import { lintWorkspace } from '../bin/lib/lesson.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { labOutput } from '../skills/research-teach/assets/quiz.js';
import { fixtureVault, testEnv } from './helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = loadTeachSchema(ROOT);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const newT = () => randomBytes(32).toString('hex');
// Every temp directory a test makes is removed once that test ends: exactly the directories made here, nothing else.
const made = [];
const tempDir = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); made.push(d); return d; };
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

// A workspace with one lab, `demo`, whose up.sh would write up-ran; the lesson stores the pin, computed here
// as spec 49 D2 words it (SHA-256 of JSON.stringify([id, entry]), the entry's keys in D1's order).
function labWorkspace({ extra = {}, pin } = {}) {
  const ws = tempDir('rv-labs-');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  mkdirSync(join(ws, 'lessons', 'files', '0001-lab'), { recursive: true });
  mkdirSync(join(ws, 'labs'));
  const script = (rel, body) => { writeFileSync(join(ws, rel), body, { mode: 0o755 }); return { script: rel, sha256: sha(body) }; };
  const up = script('lessons/files/0001-lab/up.sh', '#!/bin/sh\necho up > up-ran\n');
  const down = script('lessons/files/0001-lab/down.sh', '#!/bin/sh\nrm -f up-ran\n');
  const entry = { cost: 'About one second, no downloads', timeout: 60, ...extra, up, down };
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: entry } }, null, 2) + '\n');
  writeLesson(ws, '0001-lab', 'demo', pin ?? sha(JSON.stringify(['demo', entry])));
  return { ws, entry, script };
}
function writeLesson(ws, id, lab, pin) {
  writeFileSync(join(ws, 'lessons', `${id}.html`), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lab ${id}</title></head>
<body data-lesson="${id}">
<section data-block="lab" aria-label="lab" data-lab="${lab}"><data class="lab-pin" value="${pin}"></data><p>It writes one file.</p><pre>up</pre></section>
</body></html>
`);
}

async function start(ws, opts = {}) {
  const { server, stopLabs } = createServer(ws, { schema: SCHEMA, ...opts });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port, stopLabs };
}

// node:http rather than fetch: fetch will not send a caller-chosen Host header.
// `signal` aborts the request (an AbortSignal.timeout gives it a time limit).
function req(port, { method = 'GET', path = '/', headers = {}, body, chunked = false, signal }) {
  return new Promise((resolve) => {
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    if (body !== undefined && !chunked && !('Content-Length' in h)) h['Content-Length'] = Buffer.byteLength(body);
    if (chunked) h['Transfer-Encoding'] = 'chunked';
    const r = request({ host: '127.0.0.1', port, method, path, headers: h, setHost: false, signal }, (res) => {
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

// The cookie pair (`rv-labs-<port>=<value>`) the lab address sets, or undefined.
async function openLab(port, t) {
  const r = await req(port, { path: `/labs/open?t=${t}` });
  return { r, cookie: r.headers['set-cookie']?.[0]?.split(';')[0] };
}
const post = (port, action, body, { cookie, origin = `http://127.0.0.1:${port}`, headers = {}, signal } = {}) => req(port, {
  method: 'POST', path: `/lab/${action}`, body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, ...headers }, signal,
});
const show = (label, r) => console.log(`${label} -> ${r.status} ${JSON.stringify(r.text)}`);

for (const [kind, body] of [['null', 'null'], ['a number', '3'], ['text', '"demo"']]) {
  test(`POST /lab/run rejects ${kind} before the lab runs or logs`, { timeout: 5000 }, async (t) => {
    const { ws } = labWorkspace();
    const token = newT();
    const logs = [];
    const { server, port, stopLabs } = await start(ws, { labs: true, openToken: token, env: {}, log: (line) => logs.push(line) });
    t.after(async () => { await stopLabs(); server.closeAllConnections(); server.close(); });
    const { cookie } = await openLab(port, token);
    const { status, text } = await post(port, 'run', body, { cookie, signal: AbortSignal.timeout(3000) });
    assert.deepEqual([status, text], [400, 'body must be {"lab": "<id>"}\n']);
    assert.equal(existsSync(join(ws, 'up-ran')), false);
    assert.deepEqual(logs, []);
  });
}

test('spec 49 test 3 (a): a lab id not in the manifest is 404 no lab, and nothing runs', async () => {
  const { ws } = labWorkspace();
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const { cookie } = await openLab(port, t);
    const r = await post(port, 'run', { lab: 'nope' }, { cookie });
    show('POST /lab/run {"lab":"nope"}', r);
    assert.equal(r.status, 404);
    assert.equal(r.text, 'no lab\n');
    assert.equal(existsSync(join(ws, 'up-ran')), false);
  } finally { server.close(); }
});

test('spec 49 test 3 (b): up.sh with one byte changed is 409 pin mismatch, and nothing runs', async () => {
  const { ws } = labWorkspace();
  writeFileSync(join(ws, 'lessons/files/0001-lab/up.sh'), '#!/bin/sh\necho Up > up-ran\n', { mode: 0o755 });
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const { cookie } = await openLab(port, t);
    const r = await post(port, 'run', { lab: 'demo' }, { cookie });
    show('POST /lab/run {"lab":"demo"} after one byte of up.sh changed', r);
    assert.equal(r.status, 409);
    assert.equal(r.text, 'pin mismatch: lessons/files/0001-lab/up.sh\n');
    assert.equal(existsSync(join(ws, 'up-ran')), false);
  } finally { server.close(); }
});

test('spec 49 test 3 (c): another port as Origin, with the lab cookie, is 403, and nothing runs', async () => {
  const { ws } = labWorkspace();
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const { cookie } = await openLab(port, t);
    const r = await post(port, 'run', { lab: 'demo' }, { cookie, origin: `http://127.0.0.1:${port + 1}` });
    show(`POST /lab/run Origin http://127.0.0.1:<port + 1> with cookie ${cookie ? 'set' : 'unset'}`, r);
    assert.ok(cookie, 'the lab address set a cookie');
    assert.equal(r.status, 403);
    assert.equal(r.text, 'forbidden\n');
    assert.equal(existsSync(join(ws, 'up-ran')), false);
  } finally { server.close(); }
});

test('the lab address: 303 with the exact cookie, reusable for the life of the server with one session value; a wrong t and next kept on the server', async () => {
  const { ws } = labWorkspace();
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const status = async (path) => (await req(port, { path })).status;
    assert.equal((await req(port, { method: 'HEAD', path: `/labs/open?t=${t}` })).status, 405, 'HEAD');
    for (const [label, q] of [['a wrong t', `t=${newT()}`], ['t twice', `t=${t}&t=${t}`], ['a short t', `t=${t.slice(0, 63)}`], ['an empty t', 't='],
      ['no t', ''], ['t upper-case', `t=${t.toUpperCase()}`], ['t[]', `t[]=${t}`]]) {
      const r = await req(port, { path: `/labs/open?${q}` });
      assert.deepEqual([r.status, r.headers['set-cookie']], [403, undefined], label);
    }
    const first = await req(port, { path: `/labs/open?t=${t}&next=/lessons/0001-lab.html` });
    console.log(`GET /labs/open?t=<t>&next=/lessons/0001-lab.html -> ${first.status} Location ${first.headers.location} Set-Cookie ${first.headers['set-cookie'][0].replace(/=[0-9a-f]{64}/, '=<64 hex>')}`);
    assert.equal(first.status, 303);
    assert.equal(first.headers.location, '/lessons/0001-lab.html');
    const [setCookie, ...more] = first.headers['set-cookie'];
    assert.equal(more.length, 0);
    const m = /^rv-labs-(\d+)=([0-9a-f]{64}); HttpOnly; SameSite=Strict; Path=\/$/.exec(setCookie);
    assert.ok(m, setCookie);
    assert.equal(Number(m[1]), port);
    assert.notEqual(m[2], t, 'the session value is not t');
    assert.equal(first.text, '');
    // A second open (a browser restart, a second browser) is 303 again with the same cookie, which passes check 4.
    const again = await req(port, { path: `/labs/open?t=${t}` });
    console.log(`GET /labs/open?t=<t> a second time -> ${again.status} same cookie: ${again.headers['set-cookie']?.[0] === setCookie}`);
    assert.deepEqual([again.status, again.headers.location, again.headers['set-cookie']], [303, '/', [setCookie]]);
    assert.deepEqual(await post(port, 'run', { lab: 'demo' }, { cookie: `rv-labs-${port}=${m[2]}` }).then((r) => [r.status, r.text]), [200, 'lab: exit 0\n']);
    assert.equal((await post(port, 'run', { lab: 'demo' }, { cookie: `rv-labs-${port}=${t}` })).status, 403, 't as the cookie');
    for (const next of ['//evil.example/', 'https://evil.example/', '/lessons/../MISSION.md', '/lessons/0001-lab.html/x', '/lessons/x.html',
      '/lessons/0001-lab.html\r\nX: y', '/%2F%2Fevil.example', '/\\evil.example', '/lessons/0001-lab.html?x=1', '/lessons/0001-lab.html#x']) {
      const r = await req(port, { path: `/labs/open?t=${t}&next=${encodeURIComponent(next)}` });
      assert.deepEqual([r.status, r.headers.location], [303, '/'], next);
    }
    assert.equal(await status(`/labs/open?t=${t}`), 303, 't is still valid');
  } finally { server.close(); }
});

test('under --labs every response forbids framing; without --labs no response carries the two headers (spec 49 D4)', async () => {
  const { ws } = labWorkspace();
  const t = newT();
  const frame = (r) => [r.headers['x-frame-options'], r.headers['content-security-policy']];
  const probes = (port) => [req(port, { path: '/' }), req(port, { path: '/lessons/0001-lab.html' }), req(port, { path: '/nope' }),
    req(port, { path: '/', headers: { Host: 'localhost' } }), req(port, { path: `/labs/open?t=${t}` }), post(port, 'run', { lab: 'demo' })];
  for (const labs of [true, false]) {
    const { server, port } = await start(ws, labs ? { labs, openToken: t, env: {} } : {});
    try {
      for (const r of await Promise.all(probes(port))) {
        assert.deepEqual(frame(r), labs ? ['DENY', "frame-ancestors 'none'"] : [undefined, undefined], `${labs} ${r.status}`);
      }
    } finally { server.close(); }
  }
});

test('cookie, body and pin-reader edge cases (security review B8)', async () => {
  const { ws, entry } = labWorkspace();
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const { cookie } = await openLab(port, t);
    const session = cookie.split('=')[1];
    const name = `rv-labs-${port}`;
    for (const [c, status] of [[`${name}=${newT()}; ${name}=${session}`, 200], [`${name}="${session}"`, 403], [`x${name}=${session}`, 403],
      [`${name}x=${session}`, 403], [`${name}=${session}x`, 403], [`${name}=`, 403], [`${name}`, 403]]) {
      assert.equal((await post(port, 'run', { lab: 'demo' }, { cookie: c })).status, status, c);
    }
    for (const [body, status] of [['{"__proto__": {"lab": "demo"}}', 400], ['{"lab": "demo", "__proto__": {}}', 400], ['{"lab": "nope", "lab": "demo"}', 200], ['{"lab": "demo", "lab": "nope"}', 404]]) {
      assert.equal((await post(port, 'run', body, { cookie })).status, status, body);
    }
    // Check 9 reads lessons/<lesson id>.html regular files only.
    writeLesson(ws, '0001-lab', 'demo', 'a'.repeat(64));
    writeFileSync(join(ws, 'lessons', 'notes.html'), `<!-- <section data-block="lab" data-lab="demo"><data class="lab-pin" value="${sha(JSON.stringify(['demo', entry]))}"></data></section> -->\n`);
    const elsewhere = tempDir('rv-labs-lesson-');
    mkdirSync(join(elsewhere, 'lessons'));
    writeLesson(elsewhere, '0002-real', 'demo', sha(JSON.stringify(['demo', entry])));
    symlinkSync(join(elsewhere, 'lessons', '0002-real.html'), join(ws, 'lessons', '0002-link.html'));
    assert.equal((await post(port, 'run', { lab: 'demo' }, { cookie })).text, "no lesson stores this lab's current pin\n");
  } finally { server.close(); }
  // The data-lab and lab-pin readers skip attribute values whole.
  const l = lessonLab(`<section data-block="lab" title=" data-lab='evil'" data-lab="x"><data title=" class='lab-pin' value='bad'" class="lab-pin" value="good"></data></section>`);
  assert.deepEqual([l.id, l.pin], ['x', 'good']);
});

test('without --labs every lab path is as before: POST 404 not found, /labs/open 404 with no cookie', async () => {
  const { ws } = labWorkspace();
  const { server, port } = await start(ws);
  try {
    for (const a of ['run', 'stop', 'reset', 'verify']) {
      const r = await post(port, a, { lab: 'demo' });
      assert.deepEqual([r.status, r.text], [404, 'not found\n'], a);
    }
    const o = await req(port, { path: `/labs/open?t=${newT()}` });
    console.log(`no --labs: GET /labs/open -> ${o.status} ${JSON.stringify(o.text)} Set-Cookie ${o.headers['set-cookie'] ?? 'none'}`);
    assert.deepEqual([o.status, o.text, o.headers['set-cookie']], [404, 'not found\n', undefined]);
    const page = await req(port, { path: '/lessons/0001-lab.html' });
    assert.ok(page.text.includes('<details class="lab-scripts"><summary>What the Run and Reset buttons run on this computer</summary>') && !page.text.includes('lab-open'));
  } finally { server.close(); }
  assert.throws(() => createServer(ws, { schema: SCHEMA, labs: true }), /64 hex/);
  assert.throws(() => createServer(ws, { schema: SCHEMA, labs: true, openToken: 'short' }), /64 hex/);
});

test('lab POSTs refused before the runner start no script and log no action', { timeout: 15000 }, async () => {
  const { ws, entry, script } = labWorkspace();
  entry.up = script('lessons/files/0001-lab/up.sh', '#!/bin/sh\necho up >> starts\n');
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: entry } }));
  writeLesson(ws, '0001-lab', 'demo', sha(JSON.stringify(['demo', entry])));
  const logs = [];
  const t = newT();
  const { server, port, stopLabs } = await start(ws, { labs: true, openToken: t, log: (line) => logs.push(line) });
  try {
    const { cookie } = await openLab(port, t);
    const headers = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', Cookie: cookie };
    const body = '{"lab":"demo"}';
    const noCookie = 'no lab cookie; open the lab address teach serve printed\n';
    const badBody = 'body must be {"lab": "<id>"}\n';
    const cases = [
      ['wrong Host', { headers: { Host: `localhost:${port}` } }],
      ['no Origin', { headers: { Origin: undefined } }],
      ['another Origin', { headers: { Origin: `http://127.0.0.1:${port + 1}` } }],
      ['wrong Content-Type', { headers: { 'Content-Type': 'text/plain' } }],
      ['Content-Length over 256', { body: body.padEnd(257) }],
      ['chunked body over 256', { body: body.padEnd(257), chunked: true }],
      ['no cookie', { headers: { Cookie: undefined } }, 403, noCookie],
      ['wrong cookie', { headers: { Cookie: `rv-labs-${port}=${newT()}` } }, 403, noCookie],
      ['body with an extra key', { body: '{"lab":"demo","extra":true}' }, 400, badBody],
    ];
    for (const [label, opts, status = 403, text = 'forbidden\n'] of cases) {
      const refused = await req(port, { method: 'POST', path: '/lab/run', body, ...opts, headers: { ...headers, ...opts.headers } });
      assert.deepEqual([refused.status, refused.text], [status, text], label);
      // The runner takes the slot and spawns synchronously. A refused run either still
      // occupies that slot or has finished and left its append and log behind.
      const allowed = await post(port, 'run', { lab: 'demo' }, { cookie });
      assert.deepEqual([allowed.status, allowed.text], [200, 'lab: exit 0\n'], `${label}: the allowed run finishes, not already running`);
      assert.equal(readFileSync(join(ws, 'starts'), 'utf8'), 'up\n', `${label}: only the allowed script started`);
      assert.deepEqual(logs, ['lab demo run: 200 lab: exit 0'], `${label}: no refused action was logged`);
      writeFileSync(join(ws, 'starts'), '');
      logs.length = 0;
    }
  } finally { await stopLabs(); server.close(); }
});

test('every refusal of checks 1 to 11 and 13, in order, with its status and body; nothing echoes the request; past them the action runs', async () => {
  const { ws, script } = labWorkspace({ extra: { env: ['LAB_TOKEN'], checks: [] } });
  // A second lab with a verify and a check; a third lab no lesson stores the pin of.
  const check = script('labs/ready.sh', '#!/bin/sh\nexit 0\n');
  mkdirSync(join(ws, 'evidence', '0002'), { recursive: true });
  const verify = script('evidence/0002/check.sh', '#!/bin/sh\ntrue\n');
  const doc = JSON.parse(readFileSync(join(ws, 'labs', 'labs.json'), 'utf8'));
  doc.labs.full = { cost: 'Two seconds', timeout: 5, checks: [{ ...check, message: 'Not ready.' }], up: doc.labs.demo.up, down: doc.labs.demo.down, verify };
  doc.labs.orphan = { cost: 'None', timeout: 5, up: doc.labs.demo.up, down: doc.labs.demo.down };
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify(doc));
  writeLesson(ws, '0002-full', 'full', sha(JSON.stringify(['full', doc.labs.full])));
  const env = { LAB_TOKEN: 'abc' };
  const logs = [];
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env, log: (s) => logs.push(s) });
  try {
    const { cookie } = await openLab(port, t);
    const session = cookie.split('=')[1];
    const rows = [];
    const check1 = async (label, p, status, text) => {
      const r = await p;
      rows.push(`${label} -> ${r.status} ${JSON.stringify(r.text)}`);
      assert.deepEqual([r.status, r.text], [status, text], label);
      for (const s of [t, session, 'abc']) assert.ok(!r.text.includes(s), `${label} echoes nothing secret`);
    };
    const own = `http://127.0.0.1:${port}`;
    await check1('1 Host localhost', req(port, { method: 'POST', path: '/lab/run', body: '{"lab":"demo"}', headers: { Host: `localhost:${port}`, Origin: own, 'Content-Type': 'application/json', Cookie: cookie } }), 403, 'forbidden\n');
    await check1('2 POST /lab/start', req(port, { method: 'POST', path: '/lab/start', body: '{"lab":"demo"}', headers: { Origin: own, 'Content-Type': 'application/json', Cookie: cookie } }), 404, 'not found\n');
    await check1('2 POST /lab/run/', req(port, { method: 'POST', path: '/lab/run/', body: '{"lab":"demo"}', headers: { Origin: own, 'Content-Type': 'application/json', Cookie: cookie } }), 404, 'not found\n');
    await check1('3 no Origin', post(port, 'run', { lab: 'demo' }, { cookie, headers: { Origin: undefined } }), 403, 'forbidden\n');
    await check1('3 Origin null', post(port, 'run', { lab: 'demo' }, { cookie, origin: 'null' }), 403, 'forbidden\n');
    await check1('3 Content-Type text/plain', post(port, 'run', { lab: 'demo' }, { cookie, headers: { 'Content-Type': 'text/plain' } }), 403, 'forbidden\n');
    await check1('3 Content-Length 257', post(port, 'run', 'x'.repeat(257), { cookie }), 403, 'forbidden\n');
    await check1('3 chunked body over 256', req(port, { method: 'POST', path: '/lab/run', body: `{"lab":"${'a'.repeat(300)}"}`, chunked: true, headers: { Origin: own, 'Content-Type': 'application/json', Cookie: cookie } }), 403, 'forbidden\n');
    const noCookie = 'no lab cookie; open the lab address teach serve printed\n';
    await check1('4 no cookie', post(port, 'run', { lab: 'demo' }), 403, noCookie);
    await check1('4 t as the cookie', post(port, 'run', { lab: 'demo' }, { cookie: `rv-labs-${port}=${t}` }), 403, noCookie);
    await check1('4 a wrong cookie', post(port, 'run', { lab: 'demo' }, { cookie: `rv-labs-${port}=${newT()}` }), 403, noCookie);
    await check1('4 the session under another port\'s name', post(port, 'run', { lab: 'demo' }, { cookie: `rv-labs-${port + 1}=${session}` }), 403, noCookie);
    await check1('4 the session value with a byte added', post(port, 'run', { lab: 'demo' }, { cookie: `${cookie}0` }), 403, noCookie);
    await check1('4 before 5: no cookie and a bad body', post(port, 'run', 'not json'), 403, noCookie);
    const badBody = 'body must be {"lab": "<id>"}\n';
    for (const [label, body] of [['not JSON', '{"lab":'], ['an extra key', { lab: 'demo', x: 1 }], ['an array', ['demo']], ['an id that fails LAB_ID_RE', { lab: '../demo' }], ['an upper-case id', { lab: 'Demo' }], ['a number', { lab: 7 }], ['a lesson key', { lab: 'demo', lesson: '0001-lab' }]]) {
      await check1(`5 ${label}`, post(port, 'run', body, { cookie }), 400, badBody);
    }
    await check1('7 an id the manifest lacks', post(port, 'run', { lab: 'nope' }, { cookie }), 404, 'no lab\n');
    await check1('7 constructor', post(port, 'run', { lab: 'constructor' }, { cookie }), 404, 'no lab\n');
    await check1('8 verify on a lab with none', post(port, 'verify', { lab: 'demo' }, { cookie }), 404, 'no verify\n');
    await check1('9 no lesson stores the pin', post(port, 'run', { lab: 'orphan' }, { cookie }), 409, "no lesson stores this lab's current pin\n");
    await check1('11 env unset is named, not valued', post(port, 'reset', { lab: 'demo' }, { cookie }), 409, 'env LAB_TOKEN is unset, shorter than 8 characters or multi-line\n');
    env.LAB_TOKEN = 'abcdefg\nh';
    await check1('11 a multi-line value', post(port, 'run', { lab: 'demo' }, { cookie }), 409, 'env LAB_TOKEN is unset, shorter than 8 characters or multi-line\n');
    env.LAB_TOKEN = 'abcdefgh';
    await check1('13 stop with nothing running', post(port, 'stop', { lab: 'demo' }, { cookie }), 409, 'not running\n');
    for (const [a, end] of [['run', 'lab: exit 0\n'], ['reset', 'lab: exit 0\n'], ['verify', 'lab: verify pass\n']]) await check1(`all checks pass: ${a}`, post(port, a, { lab: a === 'verify' ? 'full' : 'demo' }, { cookie }), 200, end);
    // 10: a check's script, then verify's, each hashed by the action that runs it.
    writeFileSync(join(ws, 'labs', 'ready.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await check1('10 run hashes a check', post(port, 'run', { lab: 'full' }, { cookie }), 409, 'pin mismatch: labs/ready.sh\n');
    await check1('10 reset does not run the check', post(port, 'reset', { lab: 'full' }, { cookie }), 200, 'lab: exit 0\n');
    writeFileSync(join(ws, 'evidence', '0002', 'check.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await check1('10 verify hashes verify', post(port, 'verify', { lab: 'full' }, { cookie }), 409, 'pin mismatch: evidence/0002/check.sh\n');
    await check1('10 stop hashes nothing', post(port, 'stop', { lab: 'full' }, { cookie }), 409, 'not running\n');
    writeFileSync(join(ws, 'labs', 'labs.json'), '{"version": 1, "labs": {"demo": {}}}');
    await check1('6 an invalid manifest', post(port, 'run', { lab: 'demo' }, { cookie }), 500, 'labs/labs.json is invalid; run teach lint\n');
    await check1('5 before 6: a bad body and an invalid manifest', post(port, 'run', { lab: 'demo', x: 1 }, { cookie }), 400, badBody);
    console.log(rows.join('\n'));
    console.log(logs.join('\n'));
    assert.ok(logs.length > 0 && logs.every((l) => /^lab [a-z][a-z0-9-]* (run|stop|reset|verify): \d{3} /.test(l)), 'one log line per request past check 5');
    for (const s of [t, session, 'abcdefgh']) assert.ok(!logs.join('\n').includes(s));
    assert.equal(existsSync(join(ws, 'up-ran')), false);
  } finally { server.close(); }
});

test('the lab section on a served lesson: the steps; under --labs the lab-open line without the cookie; never t or the session', async () => {
  const { ws, entry } = labWorkspace({ extra: { env: ['LAB_TOKEN'] } });
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const plain = await req(port, { path: '/lessons/0001-lab.html' });
    const steps = `<p class="lab-cost">${entry.cost}</p><details class="lab-scripts"><summary>What the Run and Reset buttons run on this computer</summary><pre>lessons/files/0001-lab/up.sh</pre><pre>lessons/files/0001-lab/down.sh</pre></details>`;
    const open = '<p class="lab-open">To run this lab from the page, open the lab address teach serve printed when it started.</p>';
    console.log(`plain address: ${/<section data-block="lab"[\s\S]*?<\/section>/.exec(plain.text)[0]}`);
    assert.ok(plain.text.includes(`data-lab="demo">${steps}${open}<data class="lab-pin"`), plain.text);
    assert.ok(!/<button|data-lab-live/.test(plain.text));
    const { cookie } = await openLab(port, t);
    const live = await req(port, { path: '/lessons/0001-lab.html', headers: { Cookie: cookie } });
    assert.ok(live.text.includes(`data-lab="demo" data-lab-live>${steps}<data class="lab-pin"`) && !live.text.includes('lab-open'));
    for (const r of [plain, live]) for (const s of [t, cookie.split('=')[1]]) assert.ok(!r.text.includes(s));
    // An id the manifest lacks, and an invalid manifest, add nothing.
    writeLesson(ws, '0002-other', 'other', 'x');
    const other = await req(port, { path: '/lessons/0002-other.html' });
    assert.equal(other.text.includes('lab-cost') || other.text.includes('lab-open'), false);
    writeFileSync(join(ws, 'labs', 'labs.json'), '{');
    const broken = await req(port, { path: '/lessons/0001-lab.html' });
    assert.equal(broken.text.includes('lab-cost') || broken.text.includes('lab-open'), false);
  } finally { server.close(); }
  assert.equal(labStepsHtml({ cost: '<b>&"', up: { script: 'a' }, down: { script: 'b' }, verify: { script: 'c' } }),
    '<p class="lab-cost">&lt;b&gt;&amp;&quot;</p><details class="lab-scripts"><summary>What the Run, Check my work and Reset buttons run on this computer</summary><pre>a</pre><pre>c</pre><pre>b</pre></details>');
});

test('readLabs: the shape D1 lists, the pin over the entry as returned, and every path rule (spec 49 D1, D2)', () => {
  const { ws, entry, script } = labWorkspace({ extra: { env: ['LAB_TOKEN', 'B_KEY'] } });
  const got = readLabs(ws);
  assert.deepEqual(Object.keys(got.labs.demo), ['cost', 'timeout', 'env', 'up', 'down']);
  assert.equal(labPin('demo', got.labs.demo), sha(JSON.stringify(['demo', entry])));
  assert.deepEqual(readLabs(tempDir('rv-labs-none-')), { version: 1, labs: {} });
  const outside = tempDir('rv-labs-out-');
  writeFileSync(join(outside, 'x.sh'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync(join(outside, 'x.sh'), join(ws, 'labs', 'link.sh'));
  symlinkSync(join(ws, 'lessons/files/0001-lab/up.sh'), join(ws, 'lessons', 'files', 'up-link.sh'));
  mkdirSync(join(ws, 'evidence'));
  symlinkSync(outside, join(ws, 'evidence', '0009'));
  const ok = script('labs/ok.sh', '#!/bin/sh\n');
  const problems = (cmd) => {
    writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: { ...entry, up: { ...ok, ...cmd } } } }));
    try { readLabs(ws); return []; } catch (e) { return e.problems; }
  };
  const cases = {
    'labs/link.sh': 'lab demo: up labs/link.sh resolves outside labs/',
    'lessons/files/up-link.sh': 'lab demo: up lessons/files/up-link.sh is a symlink',
    'evidence/0009/x.sh': 'lab demo: up evidence/0009/x.sh resolves outside evidence/',
    'labs/../MISSION.md': 'lab demo: up labs/../MISSION.md has an empty segment or one starting with .',
    '/etc/hosts': 'lab demo: up /etc/hosts has an empty segment or one starting with .',
    'labs/%2e%2e/x.sh': 'lab demo: up script does not match ^[A-Za-z0-9._/-]+$',
    'labs//ok.sh': 'lab demo: up labs//ok.sh has an empty segment or one starting with .',
    'MISSION.md': 'lab demo: up MISSION.md is not under labs/, evidence/, lessons/files/',
    'lessons/0001-lab.html': 'lab demo: up lessons/0001-lab.html is not under labs/, evidence/, lessons/files/',
    'labs/missing.sh': 'lab demo: up labs/missing.sh is not a regular file',
    'labs': 'lab demo: up labs is not under labs/, evidence/, lessons/files/',
  };
  for (const [path, line] of Object.entries(cases)) assert.deepEqual(problems({ script: path }), [line], path);
  assert.deepEqual(problems({ sha256: 'ABC' }), ['lab demo: up sha256 must be 64 lowercase hex characters']);
  assert.deepEqual(problems({ args: ['x'] }), ['lab demo: up must have exactly script, sha256']);
  // A symlinked root that leads outside the workspace.
  const ws2 = labWorkspace().ws;
  rmSync(join(ws2, 'labs'), { recursive: true });
  mkdirSync(join(outside, 'labs'));
  writeFileSync(join(outside, 'labs', 'up.sh'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(outside, 'labs', 'labs.json'), '{"version": 1, "labs": {}}');
  symlinkSync(join(outside, 'labs'), join(ws2, 'labs'));
  assert.throws(() => readLabs(ws2), /labs\/labs\.json is not a regular file inside the workspace/);
  // The evidence/ root a symlink that leads outside.
  rmSync(join(ws, 'evidence'), { recursive: true });
  symlinkSync(outside, join(ws, 'evidence'));
  assert.deepEqual(problems({ script: 'evidence/x.sh' }), ['lab demo: up evidence/x.sh has a root, evidence/, that resolves outside the workspace']);
  unlinkSync(join(ws2, 'labs'));
  mkdirSync(join(ws2, 'labs'));
  writeFileSync(join(ws2, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: { cost: 'c', timeout: 1, up: { script: 'lessons/files/up.sh', sha256: 'a'.repeat(64) }, down: { script: 'lessons/files/0001-lab/down.sh', sha256: 'a'.repeat(64) } } } }));
  symlinkSync(join(outside, 'labs'), join(ws2, 'lessons', 'files', 'x'));
  rmSync(join(ws2, 'lessons', 'files', '0001-lab'), { recursive: true });
  symlinkSync(outside, join(ws2, 'lessons', 'files', '0001-lab'));
  writeFileSync(join(outside, 'down.sh'), '#!/bin/sh\n');
  assert.throws(() => readLabs(ws2), (e) => assert.deepEqual(e.problems,
    ['lab demo: up lessons/files/up.sh is not a regular file', 'lab demo: down lessons/files/0001-lab/down.sh resolves outside lessons/files/']) ?? true);
  // Top level, ids and fields.
  const bad = (doc) => { writeFileSync(join(ws, 'labs', 'labs.json'), typeof doc === 'string' ? doc : JSON.stringify(doc)); try { readLabs(ws); return []; } catch (e) { return e.problems; } };
  assert.deepEqual(bad('{'), ['labs/labs.json is not JSON']);
  assert.deepEqual(bad({ version: 2, labs: {}, x: 1 }), ['the top level must have exactly version and labs', 'version must be 1']);
  assert.deepEqual(bad({ version: 1, labs: { Bad: {}, ['a'.repeat(41)]: {} } }), ['lab "Bad": the id does not match ^[a-z][a-z0-9-]{0,39}$', `lab "${'a'.repeat(41)}": the id does not match ^[a-z][a-z0-9-]{0,39}$`]);
  assert.deepEqual(bad({ version: 1, labs: { demo: { ...entry, cost: '', timeout: 7201, env: ['A', 'A', 'b'], checks: Array(11).fill({}), extra: 1 } } }), [
    'lab demo: must have cost, timeout, up and down, and may have env, checks, verify and shell, and nothing else',
    'lab demo: cost must be 1 to 200 characters, with no control, line-separator or bidi character', 'lab demo: timeout must be whole seconds, 1 to 7200',
    'lab demo: env must be distinct names matching ^[A-Z_][A-Z0-9_]*$', 'lab demo: checks must be a list of at most 10']);
  assert.deepEqual(bad({ version: 1, labs: { demo: { ...entry, checks: [{ ...ok, message: '' }] } } }), ['lab demo: check 1 message must be 1 to 200 characters, with no control, line-separator or bidi character']);
  for (const cost of ["two\nlines", "tab\there", "rtl \u202e", "c1 \u0085", "ls \u2028", "iso \u2066"]) {
    assert.deepEqual(bad({ version: 1, labs: { demo: { ...entry, cost } } }), ['lab demo: cost must be 1 to 200 characters, with no control, line-separator or bidi character'], JSON.stringify(cost));
  }
  assert.deepEqual(bad({ version: 1, labs: { "x\u0085y": {} } }), ['lab "x\\u0085y": the id does not match ^[a-z][a-z0-9-]{0,39}$']);
  mkdirSync(join(ws, 'labs', 'dir.sh'));
  assert.deepEqual(problems({ script: 'labs/dir.sh' }), ['lab demo: up labs/dir.sh is not a regular file']);
});

test('T.1a readLabs accepts shell and returns it after verify', () => {
  const { ws, entry, script } = labWorkspace();
  const shell = script('labs/shell.sh', '#!/bin/sh\nexit 0\n');
  const verify = script('labs/verify.sh', '#!/bin/sh\nexit 0\n');
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: { shell, ...entry, verify } } }));
  const lab = readLabs(ws).labs.demo;
  assert.deepEqual(lab.shell, shell);
  assert.deepEqual(Object.keys(lab), ['cost', 'timeout', 'up', 'down', 'verify', 'shell']);
});

test('T.1a readLabs refuses a malformed shell as it refuses a malformed up', () => {
  const { ws, entry } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = JSON.stringify({ version: 1, labs: { demo: { ...entry, shell: { script: 'labs/shell.sh' } } } });
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: ['lab demo: shell must have exactly script, sha256'] });
  assert.deepEqual(readdirSync(join(ws, 'labs')), ['labs.json']);
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('T.1a a lab without shell keeps its legacy pin', () => {
  const { ws } = labWorkspace();
  // SHA-256 of the fixture's pre-shell canonical JSON, computed independently.
  assert.equal(labPin('demo', readLabs(ws).labs.demo), '2d86f510289937f3e283ca2567e5a3c2108748e3c4a973b4eed93a4542fef0ca');
});

test('readLabs attaches LAB_MANIFEST_INVALID and the individual problems to the joined error', () => {
  const { ws } = labWorkspace();
  const path = join(ws, 'labs', 'labs.json');
  const raw = '{"version":2,"labs":{},"extra":true}';
  writeFileSync(path, raw);
  assert.throws(() => readLabs(ws), {
    code: 'LAB_MANIFEST_INVALID',
    message: 'the top level must have exactly version and labs\nversion must be 1',
    problems: ['the top level must have exactly version and labs', 'version must be 1'],
  });
  assert.deepEqual(readdirSync(join(ws, 'labs')), ['labs.json']);
  assert.equal(readFileSync(path, 'utf8'), raw);
});

for (const [name, env] of [
  ['refuses a lowercase env name', ['a']],
  ['refuses an array in place of an env name', [['A']]],
  ['refuses duplicate env names', ['A', 'A']],
]) {
  test(`readLabs ${name}`, () => {
    const { ws } = labWorkspace({ extra: { env } });
    const file = join(ws, 'labs', 'labs.json');
    const raw = readFileSync(file);
    assert.throws(() => readLabs(ws), { problems: ['lab demo: env must be distinct names matching ^[A-Z_][A-Z0-9_]*$'] });
    assert.deepEqual(readFileSync(file), raw);
  });
}

for (const timeout of [0, 7201]) {
  test(`readLabs refuses a timeout of ${timeout} seconds`, () => {
    const { ws } = labWorkspace({ extra: { timeout } });
    const file = join(ws, 'labs', 'labs.json');
    const raw = readFileSync(file);
    assert.throws(() => readLabs(ws), { problems: ['lab demo: timeout must be whole seconds, 1 to 7200'] });
    assert.deepEqual(readFileSync(file), raw);
  });
}

test('readLabs accepts a timeout of 1 second', () => {
  const { ws } = labWorkspace({ extra: { timeout: 1 } });
  assert.equal(readLabs(ws).labs.demo.timeout, 1);
});

test('readLabs accepts a timeout of 7200 seconds', () => {
  const { ws } = labWorkspace({ extra: { timeout: 7200 } });
  assert.equal(readLabs(ws).labs.demo.timeout, 7200);
});

test('readLabs accepts a 40-character lab id', () => {
  const { ws, entry } = labWorkspace();
  const id = 'abcdefghijklmnopqrstuvwxyz0123456789-lab';
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { [id]: entry } }));
  assert.deepEqual(Object.keys(readLabs(ws).labs), ['abcdefghijklmnopqrstuvwxyz0123456789-lab']);
});

test('lab POST bodies accept a 40-character id and refuse a 41-character id', { timeout: 10000 }, async () => {
  const { ws } = labWorkspace();
  const path = join(ws, 'labs', 'labs.json');
  const manifest = readFileSync(path);
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  try {
    const { cookie } = await openLab(port, t);
    const valid = await post(port, 'run', { lab: 'a'.repeat(40) }, { cookie });
    assert.deepEqual([valid.status, valid.text], [404, 'no lab\n']);
    const invalid = await post(port, 'run', { lab: 'a'.repeat(41) }, { cookie });
    assert.deepEqual([invalid.status, invalid.text], [400, 'body must be {"lab": "<id>"}\n']);
    assert.deepEqual(readFileSync(path), manifest);
    assert.equal(existsSync(join(ws, 'up-ran')), false);
  } finally { server.close(); }
});

test('teach lint: every LAB_* code, and lintLab reads labs/ (spec 49 D3)', () => {
  const { ws, entry, script } = labWorkspace();
  const vault = fixtureVault();
  const ctx = { entries: buildManifest(vault).entries, vaultPath: vault, schema: loadSchema(ROOT), teachSchema: SCHEMA, now: '2026-11-11' };
  const lab = (extra = {}) => lintWorkspace(ws, { ...ctx, ...extra }).filter((f) => f.code.startsWith('LAB_') || f.code === 'WARN_LAB_BYPASSED').map((f) => `${f.code}  ${f.file}: ${f.message}`);
  const pin = sha(JSON.stringify(['demo', entry]));
  const section = (inner, attrs = 'data-lab="demo"') => `<section data-block="lab" aria-label="lab" ${attrs}>${inner}</section>`;
  const page = (body, shape = '') => writeFileSync(join(ws, 'lessons', '0001-lab.html'), `<!doctype html><html><head><title>L</title></head><body data-lesson="0001-lab"${shape}>${body}</body></html>\n`);
  const good = `<data class="lab-pin" value="${pin}"></data><p>It writes one file <a data-cite="2026-01-01-fx-experiment">[1]</a>.</p><pre>up</pre>`;
  page(section(good));
  assert.deepEqual(lab(), []);
  page(section('<p>No output.</p>'));
  assert.deepEqual(lab(), [
    "LAB_OUTPUT_MISSING  lessons/0001-lab.html: lab section has no <pre> of the author's run",
    'LAB_OUTPUT_MISSING  lessons/0001-lab.html: lab section cites no experiment entry',
    `LAB_PIN_STALE  lessons/0001-lab.html: lab section has no lab-pin element; the lab's pin is ${pin}`]);
  page(section(good.replace(pin, 'a'.repeat(64))) + '<!-- ' + section(good) + ' -->');
  assert.deepEqual(lab(), [
    'LAB_PIN_STALE  lessons/0001-lab.html: the stored pin is ' + 'a'.repeat(64) + `; the lab's pin is ${pin}`,
    'LAB_SECTION_DUPLICATE  lessons/0001-lab.html: 2 opening tags whose data-block is lab; a lesson has one lab section',
    'LAB_SECTION_DUPLICATE  lessons/0001-lab.html: a lab section inside an HTML comment']);
  page(section(good, 'data-lab="nope"'));
  assert.deepEqual(lab(), ['LAB_UNKNOWN  lessons/0001-lab.html: data-lab nope is not in labs/labs.json']);
  page(section(good, ''));
  assert.deepEqual(lab(), ['LAB_UNKNOWN  lessons/0001-lab.html: lab section has no data-lab']);
  page(section(good), ' data-shape="project"');
  assert.deepEqual(lab(), ["LAB_VERIFY_MISSING  lessons/0001-lab.html: lab demo has no verify; a project lesson's lab needs one"]);
  page(section(good));
  // The manifest's scripts: one byte changed, no executable bit, no #!, unreadable.
  writeFileSync(join(ws, 'lessons/files/0001-lab/up.sh'), '#!/bin/sh\necho Up > up-ran\n');
  chmodSync(join(ws, 'lessons/files/0001-lab/up.sh'), 0o644);
  writeFileSync(join(ws, 'lessons/files/0001-lab/down.sh'), 'rm -f up-ran\n');
  assert.deepEqual(lab(), [
    `LAB_HASH_MISMATCH  labs/labs.json: lessons/files/0001-lab/up.sh changed: read the change, then copy sha256 ${sha('#!/bin/sh\necho Up > up-ran\n')} into labs.json`,
    `LAB_HASH_MISMATCH  labs/labs.json: lessons/files/0001-lab/down.sh changed: read the change, then copy sha256 ${sha('rm -f up-ran\n')} into labs.json`,
    'LAB_SCRIPT_NOT_RUNNABLE  labs/labs.json: lessons/files/0001-lab/up.sh has no owner executable bit',
    'LAB_SCRIPT_NOT_RUNNABLE  labs/labs.json: lessons/files/0001-lab/down.sh does not start with #!']);
  chmodSync(join(ws, 'lessons/files/0001-lab/up.sh'), 0o000);
  assert.ok(lab().includes('LAB_HASH_MISMATCH  labs/labs.json: lessons/files/0001-lab/up.sh cannot be read'));
  chmodSync(join(ws, 'lessons/files/0001-lab/up.sh'), 0o755);
  // An invalid manifest: its problems, and no lesson code that needs the manifest.
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: { ...entry, up: { script: '/etc/hosts', sha256: entry.up.sha256 } } } }));
  assert.deepEqual(lab(), ['LAB_MANIFEST_INVALID  labs/labs.json: lab demo: up /etc/hosts has an empty segment or one starting with .']);
  // lintLab (the binding's lab block) reads .sh files under labs/ too.
  script('labs/wrap.sh', '#!/bin/sh\nkind create cluster\n');
  assert.ok(lab({ lab: { docs: ['LAB.txt'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] } }).includes("WARN_LAB_BYPASSED  labs/wrap.sh: line 2: kind create cluster; the binding's lab is LAB.txt"));
});

test('T.1a teach lint reports shell bytes that differ from the pinned hash', () => {
  const { ws, entry, script } = labWorkspace();
  const shell = script('labs/shell.sh', '#!/bin/sh\necho original\n');
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: { ...entry, shell } } }));
  const changed = '#!/bin/sh\necho changed > shell-ran\n';
  writeFileSync(join(ws, shell.script), changed);
  const findings = lintWorkspace(ws, { entries: [], schema: loadSchema(ROOT), teachSchema: SCHEMA, now: '2026-11-11' });
  assert.deepEqual(findings.filter(finding => finding.code === 'LAB_HASH_MISMATCH').map(finding => finding.message),
    ['labs/shell.sh changed: read the change, then copy sha256 ' + sha(changed) + ' into labs.json']);
  assert.equal(existsSync(join(ws, 'shell-ran')), false);
  assert.equal(readFileSync(join(ws, shell.script), 'utf8'), changed);
});

test('teach lint reports each manifest problem as its own LAB_MANIFEST_INVALID finding', () => {
  const { ws } = labWorkspace();
  writeFileSync(join(ws, 'labs', 'labs.json'), '{"version":2,"labs":{},"extra":true}');
  const vault = fixtureVault();
  const findings = lintWorkspace(ws, { entries: buildManifest(vault).entries, vaultPath: vault, schema: loadSchema(ROOT), teachSchema: SCHEMA, now: '2026-11-11' });
  assert.deepEqual(findings.filter(({ file }) => file === 'labs/labs.json'), [
    { code: 'LAB_MANIFEST_INVALID', file: 'labs/labs.json', message: 'the top level must have exactly version and labs', warning: false },
    { code: 'LAB_MANIFEST_INVALID', file: 'labs/labs.json', message: 'version must be 1', warning: false },
  ]);
});

test('teach readme prints one Labs row per manifest lab after the lessons/files/ rows (spec 49 D9)', () => {
  const { ws } = labWorkspace({ extra: { env: ['LAB_TOKEN', 'B_KEY'] } });
  const doc = JSON.parse(readFileSync(join(ws, 'labs', 'labs.json'), 'utf8'));
  doc.labs.other = { cost: 'One | two', timeout: 1, up: doc.labs.demo.up, down: doc.labs.demo.down };
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify(doc));
  const labs = readmeDraft(ws).split('## Labs')[1];
  console.log(labs.trim());
  assert.equal(labs, `\n\n| Lesson | Files | Needs on the learner's machine | Fallback |\n|---|---|---|---|\n| 0001-lab | lessons/files/0001-lab/ |  |  |\n| 0001-lab | labs/labs.json: demo | About one second, no downloads; env: LAB_TOKEN, B_KEY |  |\n|  | labs/labs.json: other | One \\| two; env: none |  |\n`);
  writeFileSync(join(ws, 'labs', 'labs.json'), '{');
  assert.ok(!readmeDraft(ws).includes('labs/labs.json'));
});

// Balance delimiters without counting braces in comments, strings or regex literals.
// This is a boundary finder for named source guards, not a JavaScript parser.
function balanced(source, start, open, close) {
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\n\\])+\/[dgimsuvy]*|[\s\S]/g;
  tokens.lastIndex = start;
  let depth = 0;
  for (let m; (m = tokens.exec(source));) {
    if (m[0] === open) depth++;
    if (m[0] === close && --depth === 0) return tokens.lastIndex;
  }
  assert.fail(`unclosed ${open} at ${start}`);
}

function functionBody(source, name) {
  const declaration = new RegExp(`\\b(?:function\\s+${name}\\s*|(?:const|let)\\s+${name}\\s*=\\s*)\\(`).exec(source);
  assert.ok(declaration, `missing function ${name}`);
  const params = source.indexOf('(', declaration.index);
  const start = source.indexOf('{', balanced(source, params, '(', ')'));
  assert.ok(start >= 0, `missing body ${name}`);
  return source.slice(start, balanced(source, start, '{', '}'));
}

// Guard the serve-path process boundary and checked launch sites: exercising a finite set of
// requests cannot establish that no other branch imports or starts a process, or bypasses a check.
test('source scan: serve-path process imports, call sites and launch options stay confined', () => {
  const serve = ['bin/lib/labs.ts', 'bin/lib/task-runtime.ts', 'bin/lib/task-requirements.ts', 'bin/lib/terminal.ts', 'bin/lib/git.ts', 'bin/lib/gate.ts', 'bin/lib/teach.ts', 'bin/lib/teach-pages.ts', 'bin/lib/teach-export.ts', 'bin/lib/teach-server.ts', 'bin/lib/serve-file.ts', 'bin/lib/lesson.ts', 'bin/lib/lesson-format.ts', 'bin/lib/escape.ts', 'bin/commands/teach.ts', 'bin/lib/args.ts', 'skills/research-teach/assets/quiz.js'];
  const read = (f) => readFileSync(join(ROOT, f), 'utf8');
  const count = (src, name) => [...src.matchAll(new RegExp('\\b' + name + '\\s*\\(', 'g'))].length;
  const walk = (d) => readdirSync(join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.mjs') || (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) ? [join(d, e.name)] : []));
  assert.deepEqual(walk('bin').filter((f) => read(f).includes('child_process')).sort(), ['bin/lib/codex-review.ts', 'bin/lib/git.ts', 'bin/lib/host-install.ts', 'bin/lib/labs.ts', 'bin/lib/task-runtime.ts', 'bin/lib/terminal.ts']);
  for (const file of serve) {
    const src = read(file);
    assert.doesNotMatch(src, /from\s*['"][^'"]*(?:codex-review\.ts|host-install\.ts)['"]/, file);
    assert.doesNotMatch(src, /\bshell\s*:\s*true\b|(?<![.\w])(?:exec|execSync|execFile|eval)\s*\(|\bnew\s+Function\b/, file);
    const expected = file === 'bin/lib/git.ts' ? [0, 0, 1] : file === 'bin/lib/terminal.ts' ? [1, 1, 0] : /\/(?:labs\.ts|task-runtime\.ts)$/.test(file) ? [1, 0, 0] : [0, 0, 0];
    assert.deepEqual(['spawn', 'spawnSync', 'execFileSync'].map((name) => count(src, name)), expected, file);
    if (expected.some((n) => n !== 0)) {
      const imports = [...src.matchAll(/\bimport\s*(?:([^;'"]*?)\s*from\s*)?(['"])(?:node:)?child_process\2/g)];
      assert.equal(imports.length, 1, file);
      assert.match(imports[0][1] ?? '', /^\{\s*\w+(?:\s*,\s*\w+)*\s*,?\s*\}$/, file);
      const names = imports[0][1].slice(1, -1).split(',').map((name) => name.trim()).filter(Boolean).sort();
      assert.deepEqual(names, ['spawn', 'spawnSync', 'execFileSync'].filter((_, i) => expected[i]).sort(), file);
    }
    if (expected.every((n) => n === 0)) assert.doesNotMatch(src, /child_process|\bspawn\b/, file);
  }
  const gate = read('bin/lib/gate.ts');
  assert.match(gate, /import\s*\{[^}]*\brunGit\b[^}]*\}\s*from\s*['"]\.\/git\.ts['"]/);
  assert.match(gate, /\brunGit\s*\(/);
  assert.match(read('bin/lib/git.ts'), /\bexecFileSync\s*\(\s*['"]git['"]\s*,/);
  for (const [file, name] of [['task-runtime', 'runGroup'], ['labs', 'launch'], ['terminal', 'startShell']]) {
    const body = functionBody(read('bin/lib/' + file + '.ts'), name);
    assert.equal(count(body, 'spawn'), 1, name);
    assert.match(body, /\bdetached\s*:\s*true\b/);
    if (file !== 'terminal') {
      assert.match(body, /\bshell\s*:\s*false\b/);
      assert.match(body, /\bcwd\s*:\s*ws\b/);
      assert.match(body, /\benv\b/);
      assert.match(body, /\bstdio\s*:\s*\[\s*['"]ignore['"]/);
      assert.match(body, /['"]pipe['"]/);
    }
  }
  const task = read('bin/lib/task-runtime.ts');
  const group = functionBody(task, 'runGroup');
  assert.match(group, /\bspawn\s*\(\s*join\s*\(\s*ws\s*,\s*['"]evidence['"]\s*,\s*lessonNumber\s*,\s*name\s*,?\s*\)\s*,\s*\[\s*\]\s*,/);
  assert.equal([...group.matchAll(/\binherit\s*\?\s*['"]inherit['"]\s*:\s*['"]pipe['"]/g)].length, 2);
  assert.equal(count(task, 'runGroup'), 3);
  assert.deepEqual([...task.matchAll(/\brunGroup\s*\(\s*ws\s*,\s*lessonNumber\s*,\s*['"]([^'"]+)['"]/g)].map((m) => m[1]), ['check.sh', 'setup.sh']);
  const terminal = read('bin/lib/terminal.ts');
  assert.equal(count(functionBody(terminal, 'ptyAvailable'), 'spawnSync'), 1);
  for (const name of ['ptyAvailable', 'startShell']) {
    const body = functionBody(terminal, name);
    for (const token of [/['"]-I['"]/, /['"]-c['"]/, /\bcwd\s*:\s*PYTHON_CWD\b/, /\benv\s*:\s*pythonEnv\b/]) assert.match(body, token, name);
  }
  assert.match(functionBody(terminal, 'ptyAvailable'), /['"]import pty['"]/);
  assert.match(functionBody(terminal, 'ptyAvailable'), /\bstdio\s*:\s*['"]ignore['"]/);
  const shell = functionBody(terminal, 'startShell');
  for (const token of [/\bHELPER\b/, /\bworkspace\b/, /\.\.\.\s*launcherArgs\b/, /['"]--['"]/, /\.\.\.\s*start\.command\b/, /\bstdio\s*:\s*\[\s*['"]pipe['"]\s*,\s*['"]pipe['"]\s*,\s*['"]ignore['"]\s*,\s*['"]pipe['"]\s*,?\s*\]/]) assert.match(shell, token);
  const labs = read('bin/lib/labs.ts');
  const check = functionBody(labs, 'checkPinnedScript');
  assert.match(check, /\breturn readLabScript\(ws, cmd\.script, cmd\.sha256\)/);
  assert.doesNotMatch(check, /\bawait\b/);
  const readScript = functionBody(labs, 'readLabScript');
  assert.match(readScript, /\bscriptProblem\s*\(\s*ws\s*,\s*path\s*,?\s*\)/);
  assert.match(readScript, /\bconst hash = sha256Hex\(bytes\)/);
  assert.match(readScript, /\bmatchesPin: pin === undefined \|\| hash === pin\b/);
  assert.doesNotMatch(readScript, /\bawait\b/);
  const refusal = functionBody(labs, 'scriptStartRefusal');
  assert.match(refusal, /\bconst script = checkPinnedScript\(ws, cmd\);[\s\S]*?if \(!script\?\.matchesPin\) return /);
  assert.doesNotMatch(refusal, /\bawait\b/);
  assert.match(functionBody(labs, 'labShell'), /\bscriptStartRefusal\(ws, script\)/);
  const launch = functionBody(labs, 'launch');
  assert.match(launch, /\bconst refusal = scriptStartRefusal\(ws, cmd\);[\s\S]*?if \(refusal !== null\) return [^\n]+[\s\S]*?\bspawn\s*\(/);
  assert.match(launch, /\bspawn\s*\(\s*join\s*\(\s*ws\s*,\s*cmd\s*\.\s*script\s*,?\s*\)\s*,\s*\[\s*\]\s*,/);
  assert.doesNotMatch(launch, /\bawait\b/);
});

const ENV = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmpdir(), LANG: 'C' };
const FAST = { STOP_GRACE: 300, KILL_WAIT: 1000, CHECK_TIMEOUT: 2000, LAB_QUIET: 600_000 };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const gone = async (pid, group = true, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    try { process.kill(group ? -pid : pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
  }
  return false;
};

// A workspace with one lab, `demo`, whose scripts are the given bodies, written under labs/ with mode 755; one lesson
// stores the lab's pin.
function runWs({ up, down = '#!/bin/sh\nexit 0\n', verify, checks = [], env, timeout = 30 } = {}) {
  const ws = tempDir('rv-labs-run-');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  mkdirSync(join(ws, 'labs'));
  mkdirSync(join(ws, 'lessons'));
  const script = (rel, body) => { writeFileSync(join(ws, rel), body, { mode: 0o755 }); return { script: rel, sha256: sha(body) }; };
  const entry = {
    cost: 'Seconds', timeout, ...(env ? { env } : {}),
    ...(checks.length ? { checks: checks.map(([body, message], i) => ({ ...script(`labs/check-${i + 1}.sh`, body), message })) } : {}),
    up: script('labs/up.sh', up), down: script('labs/down.sh', down), ...(verify ? { verify: script('labs/verify.sh', verify) } : {}),
  };
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: entry } }));
  writeLesson(ws, '0001-lab', 'demo', sha(JSON.stringify(['demo', entry])));
  return { ws, entry };
}

// A --labs server on `ws` with the lab cookie: act(action) posts {"lab": "demo"}; read() follows a reply as it streams.
async function labServer(ws, { env = ENV, limits = FAST } = {}) {
  const t = newT();
  const logs = [];
  const { server, port, stopLabs } = await start(ws, { labs: true, openToken: t, env, limits, log: (s) => logs.push(s) });
  const { cookie } = await openLab(port, t);
  const base = `http://127.0.0.1:${port}`;
  const act = (action, signal) => fetch(`${base}/lab/${action}`, { method: 'POST', signal, headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: '{"lab":"demo"}' });
  const close = async () => { await stopLabs(); server.closeAllConnections(); server.close(); };
  return { stopLabs, port, t, session: cookie.split('=')[1], logs, act, close };
}
function read(reply) {
  const r = { chunks: [], text: '', status: 0 };
  let waiting = [];
  r.done = reply.then(async (res) => {
    r.status = res.status;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (let c; !(c = await reader.read()).done;) {
        const s = dec.decode(c.value, { stream: true });
        r.chunks.push([Date.now(), s]);
        r.text += s;
        waiting = waiting.filter(([re, ok]) => (re.test(r.text) ? (ok(), false) : true));
      }
    } catch { r.aborted = true; }
    r.end = Date.now();
    return r;
  }, () => { r.aborted = true; return r; });
  r.until = (re) => new Promise((ok, fail) => {
    if (re.test(r.text)) return ok();
    waiting.push([re, ok]);
    r.done.then(() => (re.test(r.text) ? ok() : fail(new Error(`no ${re} in ${JSON.stringify(r.text)}`))));
  });
  return r;
}
const text = async (reply) => { const res = await reply; return [res.status, await res.text()]; };

test('spec 49 test 1: two unrelated labs on the same code', async () => {
  // A: up keeps a background sleep, a stand-in service, in its foreground; verify checks it while up runs.
  const a = runWs({
    // The shell's own stderr goes to /dev/null: under load it can report the stopped sleep ("Terminated") before it is stopped itself.
    up: '#!/bin/sh\nexec 2>/dev/null\nsleep 61 &\necho $! > service.pid\necho ready\nwait\n',
    verify: '#!/bin/sh\nkill -0 "$(cat service.pid)"\n',
    down: '#!/bin/sh\nrm -f service.pid\n',
  });
  const s = await labServer(a.ws);
  try {
    const run = read(s.act('run'));
    await run.until(/ready\n/);
    const svc = Number(readFileSync(join(a.ws, 'service.pid'), 'utf8'));
    assert.deepEqual(await text(s.act('verify')), [200, 'lab: verify pass\n']);
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    assert.equal((await run.done).text, 'ready\nlab: stopped\n');
    assert.ok(await gone(svc, false), 'the stand-in service ended with its group');
    assert.deepEqual(await text(s.act('reset')), [200, 'lab: exit 0\n']);
    assert.equal(existsSync(join(a.ws, 'service.pid')), false);
    console.log(`A: run ${JSON.stringify(run.text)}; ${s.logs.join(' | ')}`);
  } finally { await s.close(); }
  // B: up runs node -e to write a file and exits.
  const b = runWs({
    up: `#!/bin/sh\nnode -e "require('fs').writeFileSync('built.txt', 'built')"\n`,
    verify: '#!/bin/sh\ntest -f built.txt\n',
    down: '#!/bin/sh\nrm -f built.txt\n',
  });
  const s2 = await labServer(b.ws);
  try {
    assert.deepEqual(await text(s2.act('run')), [200, 'lab: exit 0\n']);
    assert.deepEqual(await text(s2.act('verify')), [200, 'lab: verify pass\n']);
    assert.deepEqual(await text(s2.act('reset')), [200, 'lab: exit 0\n']);
    assert.deepEqual(await text(s2.act('verify')), [200, 'lab: verify fail (exit 1)\n']);
    console.log(`B: ${s2.logs.join(' | ')}`);
  } finally { await s2.close(); }
});

// Guard topic independence across all branches; running two labs cannot exclude a hidden topic special case.
test('source scan: no topic-specific word in the runner or the lab widget', () => {
  const quiz = readFileSync(join(ROOT, 'skills/research-teach/assets/quiz.js'), 'utf8');
  const widget = quiz.slice(quiz.search(/export\s+const\s+LAB_ENDED_EARLY\b/), quiz.search(/if\s*\(\s*typeof\s+document\s*!==/));
  for (const [f, src] of [['bin/lib/labs.ts', readFileSync(join(ROOT, 'bin/lib/labs.ts'), 'utf8')], ['quiz.js renderLab and labStatus', widget]]) {
    assert.ok(src.length > 1000, f);
    assert.doesNotMatch(src, /\b(docker|podman|kubectl|helm|kubernetes|vcluster|python|pip|venv)\b/i, f);
  }
});

test('spec 49 test 2: Run streams line by line, Stop ends the group, Reset is refused while up runs and runs down after', async () => {
  const { ws } = runWs({
    up: '#!/bin/sh\nexec 2>/dev/null\necho "pid $$"\necho up > up-file\nwhile true; do echo tick; sleep 0.1; done\n',
    down: '#!/bin/sh\nrm -f up-file\necho removed\n',
  });
  const s = await labServer(ws);
  try {
    const run = read(s.act('run'));
    await run.until(/tick\ntick\ntick\n/);
    const pid = Number(/^pid (\d+)$/m.exec(run.text)[1]);
    assert.deepEqual(await text(s.act('reset')), [409, 'busy: demo run\n']);
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    await run.done;
    console.log(`${run.chunks.length} chunks; the reply ended ${run.end - run.chunks[0][0]} ms after the first`);
    assert.ok(run.chunks.length >= 3 && run.end - run.chunks[0][0] >= 200, 'the first line arrived before the action ended');
    assert.match(run.text, /^pid \d+\n(tick\n)+lab: stopped\n$/);
    assert.ok(await gone(pid), 'kill(-pid, 0) throws ESRCH');
    assert.ok(existsSync(join(ws, 'up-file')));
    assert.deepEqual(await text(s.act('reset')), [200, 'removed\nlab: exit 0\n']);
    assert.equal(existsSync(join(ws, 'up-file')), false);
    assert.deepEqual(s.logs, ['lab demo reset: 409 busy: demo run', 'lab demo stop: 200 lab: stopped', 'lab demo run: 200 lab: stopped', 'lab demo reset: 200 lab: exit 0']);
  } finally { await s.close(); }
});

test('spec 49 test 2: a page that closes during up stops its group; one that closes during down does not stop down', async () => {
  const { ws } = runWs({
    up: '#!/bin/sh\necho "pid $$"\nsleep 61\n',
    down: '#!/bin/sh\necho "pid $$"\nsleep 0.5\necho done > down-done\n',
  });
  const s = await labServer(ws);
  try {
    let ac = new AbortController();
    const run = read(s.act('run', ac.signal));
    await run.until(/pid \d+\n/);
    const pid = Number(/pid (\d+)/.exec(run.text)[1]);
    ac.abort();
    assert.ok(await gone(pid), 'up\'s group is gone after the page closed');
    await sleep(100);
    assert.deepEqual(s.logs, ['lab demo run: 200 lab: stopped']);
    ac = new AbortController();
    const reset = read(s.act('reset', ac.signal));
    await reset.until(/pid \d+\n/);
    ac.abort();
    await sleep(900);
    assert.equal(readFileSync(join(ws, 'down-done'), 'utf8'), 'done\n', 'down ran to its end');
    assert.deepEqual(s.logs.at(-1), 'lab demo reset: 200 lab: exit 0');
  } finally { await s.close(); }
});

test('spec 49 test 4: checks run before up; one failing leaves up unstarted, and no check output is shown', async () => {
  const fail = runWs({
    checks: [['#!/bin/sh\necho check-one-output\nexit 0\n', 'One is ready.'], ['#!/bin/sh\necho check-two-output >&2\nexit 1\n', 'Start the stand-in, then press Run again.']],
    up: '#!/bin/sh\necho up > up-file\n',
  });
  const s = await labServer(fail.ws);
  try {
    const [status, body] = await text(s.act('run'));
    console.log(`two checks, the second exits 1 -> ${status} ${JSON.stringify(body)}`);
    assert.deepEqual([status, body], [200, 'lab: check 1 ok\nlab: check 2 failed: Start the stand-in, then press Run again.\nlab: not started, 1 check(s) failed\n']);
    assert.equal(existsSync(join(fail.ws, 'up-file')), false);
  } finally { await s.close(); }
  const pass = runWs({ checks: [['#!/bin/sh\nexit 0\n', 'a'], ['#!/bin/sh\necho quiet\n', 'b']], up: '#!/bin/sh\necho up > up-file\necho started\n' });
  const s2 = await labServer(pass.ws);
  try {
    assert.deepEqual(await text(s2.act('run')), [200, 'lab: check 1 ok\nlab: check 2 ok\nstarted\nlab: exit 0\n']);
    assert.ok(existsSync(join(pass.ws, 'up-file')));
  } finally { await s2.close(); }
});

test('CHECK_TIMEOUT kills the check before the failed-check reply ends', { timeout: 15000 }, async () => {
  const { ws } = runWs({ checks: [['#!/bin/sh\necho "$$" > check.pid\nexec sleep 61\n', 'Too slow.']], up: '#!/bin/sh\necho up > up-file\n' });
  const s = await labServer(ws, { limits: { ...FAST, CHECK_TIMEOUT: 300 } });
  try {
    assert.deepEqual(await text(s.act('run', AbortSignal.timeout(10000))), [200, 'lab: check 1 failed: Too slow.\nlab: not started, 1 check(s) failed\n']);
    const pid = Number(readFileSync(join(ws, 'check.pid'), 'utf8'));
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(join(ws, 'up-file')), false);
  } finally { await s.close(); }
});

test('verify is refused while a run is checking', { timeout: 15000 }, async () => {
  const { ws } = runWs({
    checks: [['#!/bin/sh\nexec sleep 61\n', 'Too slow.']], up: '#!/bin/sh\nexit 0\n', verify: '#!/bin/sh\necho verify > verify-file\n',
  });
  const s = await labServer(ws, { limits: { ...FAST, CHECK_TIMEOUT: 10000 } });
  const run = read(s.act('run'));
  try {
    await sleep(300);
    assert.deepEqual(await text(s.act('verify')), [409, 'busy: demo run\n']);
    assert.equal(existsSync(join(ws, 'verify-file')), false);
  } finally {
    await s.close();
    await run.done;
  }
});

test('Stop during the checks ends the run before up starts', { timeout: 15000 }, async () => {
  const { ws } = runWs({ checks: [['#!/bin/sh\nexec sleep 61\n', 'Too slow.']], up: '#!/bin/sh\necho up > up-file\n' });
  const s = await labServer(ws, { limits: { ...FAST, CHECK_TIMEOUT: 10000 } });
  try {
    const run = read(s.act('run'));
    await sleep(300);
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    assert.equal((await run.done).text, 'lab: stopped\n');
    assert.equal(existsSync(join(ws, 'up-file')), false);
  } finally { await s.close(); }
});

test('up is refused when a check rewrites it', { timeout: 15000 }, async () => {
  const { ws } = runWs({ checks: [['#!/bin/sh\nprintf \'#!/bin/sh\\necho swapped > up-file\\n\' > labs/up.sh\n', 'x']], up: '#!/bin/sh\necho up > up-file\n' });
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('run')), [200, 'lab: check 1 ok\nlab: not started, pin mismatch: labs/up.sh\n']);
    assert.equal(existsSync(join(ws, 'up-file')), false);
  } finally { await s.close(); }
});

test('spec 49 test 5: verify shows pass or fail, runs beside the same lab\'s up in its own group, and records nothing under attempts/', async () => {
  const { ws } = runWs({
    up: '#!/bin/sh\necho "pid $$"\necho made > made\nsleep 61\n',
    verify: '#!/bin/sh\necho "verify $$ $(ps -o pgid= -p $$ | tr -d \' \')"\ntest -f made\n',
  });
  const s = await labServer(ws);
  try {
    const alone = await text(s.act('verify'));
    assert.match(alone[1], /^verify \d+ \d+\nlab: verify fail \(exit 1\)\n$/);
    const run = read(s.act('run'));
    await run.until(/pid \d+\n/);
    const upPid = Number(/pid (\d+)/.exec(run.text)[1]);
    const [status, body] = await text(s.act('verify'));
    console.log(`verify beside up (pid ${upPid}) -> ${status} ${JSON.stringify(body)}`);
    const [, vpid, vpgid] = /^verify (\d+) (\d+)\n/.exec(body);
    assert.equal(status, 200);
    assert.equal(vpid, vpgid, 'verify leads its own group');
    assert.notEqual(Number(vpgid), upPid);
    assert.ok(body.endsWith('\nlab: verify pass\n'));
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    await run.done;
    assert.ok(await gone(upPid));
    assert.equal(existsSync(join(ws, 'attempts')), false, 'nothing recorded');
  } finally { await s.close(); }
  // Exit 0 and exit 1 alone, a timeout and a stop.
  for (const [verify, limits, expected] of [['#!/bin/sh\nexit 0\n', FAST, 'lab: verify pass\n'], ['#!/bin/sh\nexit 1\n', FAST, 'lab: verify fail (exit 1)\n']]) {
    const w = runWs({ up: '#!/bin/sh\n', verify });
    const v = await labServer(w.ws, { limits });
    try { assert.deepEqual(await text(v.act('verify')), [200, expected]); } finally { await v.close(); }
  }
  const w = runWs({ up: '#!/bin/sh\nsleep 61\n', verify: '#!/bin/sh\nexec 2>/dev/null\necho "pid $$"\nsleep 61\n', timeout: 1 });
  const v = await labServer(w.ws);
  try {
    const [, body] = await text(v.act('verify'));
    assert.match(body, /^pid \d+\nlab: verify fail \(timed out\)\n$/);
    assert.ok(await gone(Number(/\d+/.exec(body)[0])));
    const r = read(v.act('verify'));
    await r.until(/pid \d+\n/);
    assert.deepEqual(await text(v.act('stop')), [200, 'lab: stopped\n']);
    assert.match((await r.done).text, /^pid \d+\nlab: verify fail \(stopped\)\n$/);
  } finally { await v.close(); }
});

test('check 12: a busy server is 409, and two runs sent together give one 200 and one 409', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\necho "pid $$"\nsleep 61\n', verify: '#!/bin/sh\nsleep 0.5\n' });
  const s = await labServer(ws);
  try {
    const [a, b] = [read(s.act('run')), read(s.act('run'))];
    const busy = await Promise.race([a.done, b.done]);
    console.log(`two runs together: ${busy.status} ${JSON.stringify(busy.text)}`);
    assert.deepEqual([busy.status, busy.text], [409, 'busy: demo run\n']);
    const live = busy === a ? b : a;
    await live.until(/pid \d+\n/);
    assert.equal(live.status, 200);
    // Verify beside this lab's up is allowed; a second verify beside them is busy.
    const v1 = read(s.act('verify'));
    await sleep(100);
    assert.deepEqual(await text(s.act('verify')), [409, 'busy: demo verify\n']);
    assert.deepEqual([(await v1.done).status, v1.text], [200, 'lab: verify pass\n']);
    assert.deepEqual(await text(s.act('reset')), [409, 'busy: demo run\n']);
    assert.deepEqual(await text(s.act('run')), [409, 'busy: demo run\n']);
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    await live.done;
    assert.ok(await gone(Number(/pid (\d+)/.exec(live.text)[1])));
  } finally { await s.close(); }
});

test('spec 49 test 6: a declared value never reaches the reply, the log or a file; whole, split in a two-byte character, on stderr, in a long line, last', async () => {
  const value = 'tok-\u00e9-0123456789abcd'; // 20 characters; the e-acute is two bytes, the 5th and 6th
  assert.equal(value.length, 20);
  const up = ['#!/bin/sh',
    'printf \'whole %s\\n\' "$LAB_TOKEN"',
    'printf \'%s\' "$LAB_TOKEN" | head -c 5; sleep 0.2; printf \'%s\\n\' "$LAB_TOKEN" | tail -c +6',
    'printf \'err %s\\n\' "$LAB_TOKEN" >&2',
    'sleep 0.1; head -c 70000 /dev/zero | tr \'\\0\' a; printf \'%s\' "$LAB_TOKEN"; sleep 0.2; printf \'rest-of-the-long-line\\nafter\\n\'',
    'sleep 0.1; printf \'last %s\' "$LAB_TOKEN"', ''].join('\n');
  const { ws } = runWs({ up, env: ['LAB_TOKEN'] });
  const s = await labServer(ws, { env: { ...ENV, LAB_TOKEN: value } });
  try {
    const run = read(s.act('run'));
    await run.done;
    console.log(`reply: ${JSON.stringify(run.text)}`);
    // stdout and stderr are read side by side, so the err line's place among the others is not fixed.
    const lines = run.text.split('\n');
    assert.deepEqual(lines.slice(-3), ['last [redacted]', 'lab: exit 0', '']);
    assert.deepEqual(lines.slice(0, -3).sort(), ['[redacted]', 'after', 'err [redacted]', 'lab: a line over 65536 characters is not shown', 'whole [redacted]']);
    assert.ok(!run.text.includes(value) && !run.text.includes('rest-of-the-long-line'));
    for (const l of s.logs) for (const x of [value, s.t, s.session]) assert.ok(!l.includes(x), l);
    const files = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
    for (const f of files(ws)) assert.ok(!readFileSync(f).includes(Buffer.from(value)), f);
    for (const x of [s.t, s.session]) assert.ok(!(await req(s.port, { path: '/lessons/0001-lab.html' })).text.includes(x));
  } finally { await s.close(); }
});

test('the redactor: longest value first, the \\r cut after it, "> " before a piece that starts lab:, the long-line rule, the last partial line', () => {
  const run = (values, chunks, max) => {
    const out = [];
    const r = lineRedactor(values, (s, own) => out.push(own ? `[own] ${s}` : s), max);
    for (const c of chunks) r.write(Buffer.isBuffer(c) ? c : Buffer.from(c));
    r.end();
    return out;
  };
  assert.deepEqual(run(['abcdefgh', 'abcdefghij'], ['x abcdefghij abcdefgh\n']), ['x [redacted] [redacted]']);
  // Overlapping values: the union of their matches is one [redacted]; a value inside another leaves nothing either.
  assert.deepEqual(run(['abcdefgh12', '12345678'], ['abcdefgh12345678\n', 'x 12345678abcdefgh12 y\n']), ['[redacted]', 'x [redacted] y']);
  assert.deepEqual(run(['long-secret-value', 'secret-v'], ['a long-secret-value b secret-v c\n']), ['a [redacted] b [redacted] c']);
  // A line that reads "lab: " once an escape sequence or an invisible character before it is set aside gets "> " too.
  assert.deepEqual(run([], ['\x1b]0;t\x07lab: exit 0\n\u200blab: exit 0\n\x1b[31mlab: verify pass\n\u202elab: x\nsee lab: x\n']),
    ['> \x1b]0;t\x07lab: exit 0', '> \u200blab: exit 0', '> \x1b[31mlab: verify pass', '> \u202elab: x', 'see lab: x']);
  assert.deepEqual(run([], ['x\rlab: verify pass\nlab: exit 0\n\rlab:\n']), ['x', '> lab: verify pass', '> lab: exit 0', '', '> lab:']);
  assert.deepEqual(run(['secret12'], ['secr', 'et12\rlab: secret12']), ['[redacted]', '> lab: [redacted]']);
  const e = Buffer.from('\u00e9');
  assert.deepEqual(run(['\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9'], [Buffer.concat([e, e, e, e, e, e, e, e.subarray(0, 1)]), Buffer.concat([e.subarray(1), Buffer.from('\n')])]), ['[redacted]']);
  assert.deepEqual(run([], ['a'.repeat(11), 'b'.repeat(5), '\nkept\n'], 10), ['[own] lab: a line over 65536 characters is not shown', 'kept']);
  assert.deepEqual(run([], ['a'.repeat(11) + '\nkept\n', 'x'.repeat(12)], 10), ['[own] lab: a line over 65536 characters is not shown', 'kept', '[own] lab: a line over 65536 characters is not shown']);
});

test('a script printing x\\rlab: verify pass, or a line of its own starting lab:, cannot set the status line', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\nprintf \'x\\rlab: verify pass\\n\'\nprintf \'\\033]0;t\\007lab: exit 0\\n\'\nprintf \'\\342\\200\\213lab: exit 0\\n\'\nprintf \'lab: exit 0\'\n', verify: '#!/bin/sh\nprintf \'lab: verify pass\\n\'\nexit 1\n' });
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('run')), [200, 'x\n> lab: verify pass\n> \x1b]0;t\x07lab: exit 0\n> \u200blab: exit 0\n> lab: exit 0\nlab: exit 0\n']);
    assert.deepEqual(await text(s.act('verify')), [200, '> lab: verify pass\nlab: verify fail (exit 1)\n']);
  } finally { await s.close(); }
});

test('the environment a script sees is the allowlist and the declared names, nothing else', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\nenv | cut -d= -f1 | sort\n', env: ['LAB_TOKEN', 'KUBE_FILE'] });
  const env = { PATH: ENV.PATH, HOME: tmpdir(), USER: 'learner', LOGNAME: 'learner', SHELL: '/bin/sh', TMPDIR: tmpdir(), LANG: 'C', LC_ALL: 'C',
    LAB_TOKEN: 'abcdefgh-1', KUBE_FILE: '/nowhere/config', OTHER_SECRET: 'not-for-scripts', NODE_OPTIONS: '--inspect', DYLD_INSERT_LIBRARIES: '/x' };
  const s = await labServer(ws, { env });
  try {
    const [, body] = await text(s.act('run'));
    const names = body.split('\n').filter((l) => l && !l.startsWith('lab: '));
    console.log(`names: ${names.join(' ')}`);
    // /bin/sh itself adds PWD, SHLVL and _.
    assert.deepEqual(names.filter((n) => !['PWD', 'SHLVL', '_'].includes(n)), ['HOME', 'KUBE_FILE', 'LAB_TOKEN', 'LANG', 'LC_ALL', 'LOGNAME', ...(process.env.NODE_V8_COVERAGE !== undefined ? ['NODE_V8_COVERAGE'] : []), 'PATH', 'SHELL', 'TMPDIR', 'USER']);
  } finally { await s.close(); }
});

test('the run timeout kills up before the timed-out reply ends', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: '#!/bin/sh\necho "$$" > up.pid\nexec sleep 61\n', timeout: 1 });
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('run', AbortSignal.timeout(10000))), [200, 'lab: timed out after 1 s\n']);
    const pid = Number(readFileSync(join(ws, 'up.pid'), 'utf8'));
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { await s.close(); }
});

test('up exiting stops its background child', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: '#!/bin/sh\nsleep 61 &\necho "child $!"\nexit 3\n' });
  const s = await labServer(ws);
  try {
    const [, body] = await text(s.act('run'));
    assert.match(body, /^child \d+\nlab: exit 3\n$/);
    assert.equal(await gone(Number(/child (\d+)/.exec(body)[1]), false), true);
  } finally { await s.close(); }
});

test('Stop kills up after the grace period when it ignores SIGTERM', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: '#!/bin/sh\ntrap \'\' TERM\necho "pid $$"\nexec sleep 61\n' });
  const s = await labServer(ws);
  try {
    const run = read(s.act('run'));
    await run.until(/pid \d+\n/);
    const t0 = Date.now();
    assert.deepEqual(await text(s.act('stop')), [200, 'lab: stopped\n']);
    console.log(`a child ignoring SIGTERM: stopped after ${Date.now() - t0} ms (STOP_GRACE ${FAST.STOP_GRACE})`);
    assert.ok(Date.now() - t0 >= FAST.STOP_GRACE);
    assert.equal(await gone(Number(/pid (\d+)/.exec(run.text)[1]), true, 50), true);
    assert.match((await run.done).text, /lab: stopped\n$/);
  } finally { await s.close(); }
});

test('a run with a missing script interpreter reports ENOENT', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: '#!/nonexistent/interpreter\necho ran > ran\n' });
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('run')), [200, 'lab: could not start: ENOENT\n']);
    assert.equal(existsSync(join(ws, 'ran')), false);
  } finally { await s.close(); }
});

test('reset with a non-executable script reports EACCES', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: '#!/bin/sh\nexit 0\n', down: '#!/bin/sh\necho ran > ran\n' });
  chmodSync(join(ws, 'labs', 'down.sh'), 0o644);
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('reset')), [200, 'lab: could not start: EACCES\n']);
    assert.equal(existsSync(join(ws, 'ran')), false);
  } finally { await s.close(); }
});

test('a run refuses a script without a shebang before it can execute', { timeout: 15000 }, async () => {
  const { ws } = runWs({ up: 'echo ran > ran\n' });
  const s = await labServer(ws);
  try {
    assert.deepEqual(await text(s.act('run')), [200, 'lab: could not start: ENOEXEC\n']);
    assert.equal(existsSync(join(ws, 'ran')), false);
  } finally { await s.close(); }
});

test('a process that left the group and holds the output pipe: the reply still ends once the group is gone; that process is out of reach', async () => {
  const { ws } = runWs({ up: `#!/bin/sh\nnode -e "const c = require('child_process').spawn('sleep', ['61'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); console.log('escaped ' + c.pid); c.unref()"\necho leader-done\n` });
  const s = await labServer(ws);
  let pid;
  try {
    const [, body] = await text(s.act('run'));
    pid = Number(/escaped (\d+)/.exec(body)[1]);
    assert.equal(body, `escaped ${pid}\nleader-done\nlab: exit 0\n`);
    assert.equal(await gone(pid, false, 100), false, 'a new session is not in the group the Stop sequence reaches');
  } finally {
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    await s.close();
  }
});

test('the output limit: script output past LAB_OUTPUT_MAX is dropped with one line, and the script runs on', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\ni=0\nwhile [ $i -lt 200 ]; do echo "line $i of the output"; i=$((i+1)); done\necho done > finished\n' });
  const s = await labServer(ws, { limits: { ...FAST, LAB_OUTPUT_MAX: 1000 } });
  try {
    const [, body] = await text(s.act('run'));
    const lines = body.split('\n');
    assert.deepEqual(lines.slice(-3), ['lab: output over 1 MiB not shown', 'lab: exit 0', '']);
    assert.ok(Buffer.byteLength(lines.slice(0, -3).join('\n') + '\n') <= 1000);
    assert.ok(existsSync(join(ws, 'finished')));
  } finally { await s.close(); }
});

const QUIET_LIMITS = { ...FAST, LAB_QUIET: 250 };
const QUIET_SCRIPT = '#!/bin/sh\nsleep 2\n';
const SIGN_OF_LIFE = /^lab: still running, \d+ s$/m;

// Capture the runner's reply without an HTTP listener. The lab scripts still run in their own groups.
async function runReply(t, ws, action, limits = QUIET_LIMITS) {
  const { labRunner } = await import('../bin/lib/lab-runner.ts');
  const runner = labRunner(ws, { env: ENV, limits, log() {} });
  t.after(() => runner.stopAll());
  let body = '';
  return new Promise((resolve) => {
    const res = Object.assign(new EventEmitter(), {
      writeHead() {},
      write(line) { body += line; },
      end(line) {
        body += line;
        res.writableEnded = res.writableFinished = true;
        res.emit('close');
        resolve(body);
      },
    });
    assert.equal(runner.post(action, 'demo', res), undefined);
  });
}

test('a quiet start gets a sign of life before its final line', { timeout: 20000 }, async (t) => {
  const { ws } = runWs({ up: QUIET_SCRIPT });
  const body = await runReply(t, ws, 'run');
  assert.match(body, SIGN_OF_LIFE);
  assert.ok(body.endsWith('lab: exit 0\n'));
});

test('a quiet start sends a sign of life while its HTTP reply is still open', { timeout: 20000 }, async () => {
  const { ws } = runWs({ up: '#!/bin/sh\nsleep 5\necho done > finished\n' });
  const s = await labServer(ws, { limits: QUIET_LIMITS });
  try {
    const run = read(s.act('run', AbortSignal.timeout(10000)));
    await run.until(/^lab: still running, \d+ s\n/m);
    assert.equal(existsSync(join(ws, 'finished')), false);
    assert.equal(run.end, undefined);
    assert.doesNotMatch(run.text, /^lab: exit /m);
    await run.done;
    assert.ok(existsSync(join(ws, 'finished')));
    assert.ok(run.text.endsWith('lab: exit 0\n'));
  } finally { await s.close(); }
});

test('a script that prints often gets no sign of life', { timeout: 20000 }, async (t) => {
  const { ws } = runWs({ up: '#!/bin/sh\ni=0\nwhile [ "$i" -lt 50 ]; do\n  echo working\n  sleep 0.1\n  i=$((i+1))\ndone\n' });
  const body = await runReply(t, ws, 'run', { ...FAST, LAB_QUIET: 3000 });
  assert.match(body, /^working$/m);
  assert.doesNotMatch(body, SIGN_OF_LIFE);
});

test('a quiet reply still gets a sign of life after reaching the output limit', { timeout: 20000 }, async (t) => {
  const { ws } = runWs({ up: '#!/bin/sh\necho working\nsleep 2\n' });
  const body = await runReply(t, ws, 'run', { ...QUIET_LIMITS, LAB_OUTPUT_MAX: 1 });
  const afterLimit = body.split('lab: output over 1 MiB not shown\n')[1] ?? '';
  assert.match(afterLimit, SIGN_OF_LIFE);
});

test('a quiet reset reply gets a sign of life', { timeout: 20000 }, async (t) => {
  const { ws } = runWs({ up: '#!/bin/sh\nexit 0\n', down: QUIET_SCRIPT });
  const body = await runReply(t, ws, 'reset');
  assert.match(body, SIGN_OF_LIFE);
});

test('labOutput recognises a sign of life from the runner', { timeout: 20000 }, async (t) => {
  const { ws } = runWs({ up: QUIET_SCRIPT });
  const body = await runReply(t, ws, 'run');
  const line = body.match(SIGN_OF_LIFE)?.[0];
  assert.ok(line, 'the runner sent a sign of life');
  assert.deepEqual(labOutput('', `${line}\n`), { append: '', activity: line, pending: '' });
});

test('teach serve --labs: SIGTERM, SIGHUP and SIGINT during a run leave no process of the group; the start warning names a page holding a declared value', async () => {
  const value = 'made-up-value-0123';
  const { ws } = runWs({ up: '#!/bin/sh\nsleep 61 &\necho "pid $$ child $!"\nwhile true; do sleep 0.1; done\n', env: ['LAB_TOKEN'] });
  writeFileSync(join(ws, 'lessons', '0002-leak.html'), `<p>${value}</p>\n`);
  const overrides = { ...ENV, RESEARCH_VAULT_PATH: fixtureVault(), LAB_TOKEN: value };
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
    const child = spawn(process.execPath, [join(ROOT, 'bin', 'research-vault.mjs'), 'teach', 'serve', '--labs', ws], { env: testEnv(overrides), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    try {
      await new Promise((ok, fail) => {
        child.stdout.on('data', (c) => { stdout += c; if (/labs: open .*\n/.test(stdout)) ok(); });
        child.on('exit', (code) => fail(new Error(`serve exited ${code}: ${stderr}`)));
      });
      const [, port, t] = /127\.0\.0\.1:(\d+)\/labs\/open\?t=([0-9a-f]{64})/.exec(stdout);
      const open = await req(Number(port), { path: `/labs/open?t=${t}` });
      const cookie = open.headers['set-cookie'][0].split(';')[0];
      const base = `http://127.0.0.1:${port}`;
      const run = read(fetch(`${base}/lab/run`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: '{"lab":"demo"}' }));
      await run.until(/pid \d+ child \d+\n/);
      const [, pid, bgPid] = /pid (\d+) child (\d+)/.exec(run.text).map(Number);
      child.kill(sig);
      const [code, signal] = await once(child, 'exit');
      const left = [await gone(pid), await gone(bgPid, false)];
      console.log(`${sig} during a run: server exit ${code ?? signal}; group gone ${left[0]}, background child gone ${left[1]}`);
      assert.deepEqual(left, [true, true], sig);
      assert.equal(code, 0, sig);
      assert.equal(stderr, 'warning: lessons/0002-leak.html holds the value of LAB_TOKEN\n');
      assert.equal(stdout.split('\n').filter((l) => l.includes(t)).length, 1);
      assert.ok(!stdout.includes(value) && !stderr.includes(value));
      assert.equal(existsSync(join(ws, '.teach-serve.json')), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    }
  }
});

test('teach serve --labs marks a multiline reference filename in its startup warning', { timeout: 10000 }, async (t) => {
  const value = 'made-up-value-0123';
  const { ws } = labWorkspace({ extra: { env: ['LAB_TOKEN'] } });
  const vault = fixtureVault(tempDir('rv-labs-vault-'));
  mkdirSync(join(ws, 'reference'));
  writeFileSync(join(ws, 'reference', 'note\nwarning: forged.html'), `<p>${value}</p>\n`);
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'research-vault.mjs'), 'teach', 'serve', '--labs', ws, '--vault', vault], {
    cwd: ws, env: testEnv({ LAB_TOKEN: value }), stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await closed.catch(() => {}); });
  let stdout = '', stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    if (/^labs: open .*\n/m.test(stdout)) child.kill('SIGTERM');
  });
  const [code] = await closed;
  assert.equal(code, 0, stderr);
  assert.equal(stderr, 'warning: "reference/note warning: forged.html" [name screened] holds the value of LAB_TOKEN\n');
});

test('SIGTERM to teach serve --labs runs the Stop sequence before exiting: up\'s own TERM trap runs', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\ntrap \'echo cleaned > cleaned; exit 0\' TERM\necho "pid $$"\nwhile true; do sleep 0.1; done\n' });
  const overrides = { ...ENV, RESEARCH_VAULT_PATH: fixtureVault() };
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'research-vault.mjs'), 'teach', 'serve', '--labs', ws], { env: testEnv(overrides), stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let stdout = '';
    child.stdout.setEncoding('utf8');
    await new Promise((ok, fail) => {
      child.stdout.on('data', (c) => { stdout += c; if (/labs: open .*\n/.test(stdout)) ok(); });
      child.on('exit', (code) => fail(new Error(`serve exited ${code}`)));
    });
    const [, port, t] = /127\.0\.0\.1:(\d+)\/labs\/open\?t=([0-9a-f]{64})/.exec(stdout);
    const cookie = (await req(Number(port), { path: `/labs/open?t=${t}` })).headers['set-cookie'][0].split(';')[0];
    const base = `http://127.0.0.1:${port}`;
    const run = read(fetch(`${base}/lab/run`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: '{"lab":"demo"}' }));
    await run.until(/pid \d+\n/);
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.equal(readFileSync(join(ws, 'cleaned'), 'utf8'), 'cleaned\n', 'the group got SIGTERM before the server exited, so the trap ran');
    assert.ok(await gone(Number(/pid (\d+)/.exec(run.text)[1])));
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
  }
});

test('once the server has begun stopping its labs, a lab POST past check 5 is 503 the server is stopping', async () => {
  const { ws } = runWs({ up: '#!/bin/sh\necho "pid $$"\nsleep 61\n', verify: '#!/bin/sh\nexit 0\n' });
  const s = await labServer(ws);
  try {
    const run = read(s.act('run'));
    await run.until(/pid \d+\n/);
    const stopping = s.stopLabs();
    for (const a of ['run', 'verify', 'reset', 'stop']) assert.deepEqual(await text(s.act(a)), [503, 'the server is stopping\n'], a);
    await stopping;
    assert.equal((await run.done).text.split('\n').at(-2), 'lab: stopped');
    assert.ok(await gone(Number(/pid (\d+)/.exec(run.text)[1])));
  } finally { await s.close(); }
});

test('secretHits skips a declared value under 8 characters, so it gives no start warning and no export refusal', () => {
  const labs = { demo: { env: ['SHORT_ONE', 'LONG_ONE', 'UNSET_ONE'] } };
  const env = { SHORT_ONE: 'abc', LONG_ONE: 'long-value-1', OTHER: 'long-value-2' };
  assert.deepEqual(secretHits([['lessons/a.html', 'abc and long-value-1 and long-value-2'], ['b.sh', Buffer.from('abc')]], labs, env), [['lessons/a.html', 'LONG_ONE']]);
  assert.deepEqual(secretHits([['lessons/a.html', 'abcdefg']], labs, { SHORT_ONE: 'abcdefg' }), []);
  assert.deepEqual(secretHits([['lessons/a.html', 'abcdefgh']], labs, { SHORT_ONE: 'abcdefgh' }), [['lessons/a.html', 'SHORT_ONE']]);
});

// SECURITY.md, Lab runs, "Opening it" and check 4: t and the lab cookie are compared with timingSafeEqual once the
// lengths match. A spy put on node:crypto's timingSafeEqual (syncBuiltinESMExports carries it to teach-server.ts's import)
// sees each comparison: one per same-length value, none for another length, which is refused without throwing.
// Each request has a time limit and the server is closed, connections and all, when the test ends, so a comparison
// that throws fails the test without keeping the file's process alive.
test('t and the lab cookie go through timingSafeEqual when the lengths match; another length is refused without it', { timeout: 30000 }, async (tc) => {
  const crypto = createRequire(import.meta.url)('node:crypto');
  const original = crypto.timingSafeEqual;
  const seen = [];
  crypto.timingSafeEqual = (a, b) => { seen.push([a.length, b.length]); return original(a, b); };
  syncBuiltinESMExports();
  tc.after(() => { crypto.timingSafeEqual = original; syncBuiltinESMExports(); });
  const { ws } = labWorkspace();
  const t = newT();
  const { server, port } = await start(ws, { labs: true, openToken: t, env: {} });
  tc.after(() => { server.closeAllConnections(); server.close(); });
  const limit = () => AbortSignal.timeout(5000);
  const calls = async (send) => { seen.length = 0; const r = await send(); return [r.status, r.headers?.['set-cookie'], seen.splice(0)]; };
  assert.deepEqual(await calls(() => req(port, { path: `/labs/open?t=${newT()}`, signal: limit() })), [403, undefined, [[64, 64]]], 'a wrong t of the same length');
  assert.deepEqual(await calls(() => req(port, { path: `/labs/open?t=${t}0`, signal: limit() })), [403, undefined, []], 'a t one character longer');
  const [status, cookies, compared] = await calls(() => req(port, { path: `/labs/open?t=${t}`, signal: limit() }));
  assert.deepEqual([status, compared], [303, [[64, 64]]], 'the right t');
  const cookie = cookies[0].split(';')[0];
  const name = cookie.split('=')[0];
  const lab = (c) => calls(() => post(port, 'run', { lab: 'nope' }, { cookie: c, signal: limit() }));
  assert.deepEqual(await lab(`${name}=${newT()}`), [403, undefined, [[64, 64]]], 'a wrong cookie of the same length');
  assert.deepEqual(await lab(`${cookie}0`), [403, undefined, []], 'a cookie one character longer');
  assert.deepEqual(await lab(cookie), [404, undefined, [[64, 64]]], 'the right cookie passes check 4');
});

test('isLabText accepts a string of exactly the maximum length', () => {
  assert.equal(isLabText('abc', 3), true);
});

test('isLabText rejects a string one character longer than the maximum', () => {
  assert.equal(isLabText('abcd', 3), false);
});

test('isLabText rejects an empty string', () => {
  assert.equal(isLabText('', 3), false);
});

test('isLabText rejects a boxed string', () => {
  assert.equal(isLabText(Object('abc'), 3), false);
});

test('isLabText rejects a bidi control', () => {
  assert.equal(isLabText('a\u202eb', 3), false);
});

test('readLabs: null at the top level reports the missing object', () => {
  const { ws } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  writeFileSync(file, 'null');
  assert.throws(() => readLabs(ws), { problems: ['the top level must have exactly version and labs', 'version must be 1', 'labs must be an object'] });
  assert.equal(readFileSync(file, 'utf8'), 'null');
});

test('readLabs: an array of labs is refused', () => {
  const { ws } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = '{"version":1,"labs":[]}';
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: ['labs must be an object'] });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('readLabs: a null lab entry reports that an object is required', () => {
  const { ws } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = '{"version":1,"labs":{"demo":null}}';
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: ['lab demo: must be an object'] });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('readLabs: a null up command reports the required keys', () => {
  const { ws, entry } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = JSON.stringify({ version: 1, labs: { demo: { ...entry, up: null } } });
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: ['lab demo: up must have exactly script, sha256'] });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('readLabs: a null check reports its command problem without inspecting a message', () => {
  const { ws, entry } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = JSON.stringify({ version: 1, labs: { demo: { ...entry, checks: [null] } } });
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: ['lab demo: check 1 must have exactly script, sha256, message'] });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('readLabs returns all lab keys in pin order regardless of manifest order', () => {
  const { ws, entry, script } = labWorkspace();
  const check = script('labs/check.sh', '#!/bin/sh\n');
  const verify = script('labs/verify.sh', '#!/bin/sh\n');
  const demo = {
    verify: { sha256: verify.sha256, script: verify.script },
    down: { sha256: entry.down.sha256, script: entry.down.script },
    up: { sha256: entry.up.sha256, script: entry.up.script },
    checks: [{ message: 'check failed', sha256: check.sha256, script: check.script }],
    env: ['LAB_TOKEN'], timeout: entry.timeout, cost: entry.cost,
  };
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo } }));
  const lab = readLabs(ws).labs.demo;
  assert.deepEqual([Object.keys(lab), labPin('demo', lab)], [
    ['cost', 'timeout', 'env', 'checks', 'up', 'down', 'verify'],
    '8db61c835f58a07dc6b997cf85712254cc18f68072498353e20519ad83307d92',
  ]);
});

test('readLabs keeps an explicitly empty env', () => {
  const { ws } = labWorkspace({ extra: { env: [] } });
  assert.deepEqual(readLabs(ws).labs.demo.env, []);
});

test('readLabs keeps explicitly empty checks', () => {
  const { ws } = labWorkspace({ extra: { checks: [] } });
  assert.deepEqual(readLabs(ws).labs.demo.checks, []);
});

test('readLabs omits absent optional keys from the returned entry', () => {
  const { ws } = labWorkspace();
  assert.deepEqual(Object.keys(readLabs(ws).labs.demo), ['cost', 'timeout', 'up', 'down']);
});

test('readLabs reports a malformed check before the command problems in up, down, verify order', () => {
  const { ws, entry } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = JSON.stringify({ version: 1, labs: { demo: {
    ...entry, checks: [{}], up: { script: null, sha256: null }, down: null, verify: null,
  } } });
  writeFileSync(file, raw);
  assert.throws(() => readLabs(ws), { problems: [
    'lab demo: check 1 must have exactly script, sha256, message',
    'lab demo: check 1 message must be 1 to 200 characters, with no control, line-separator or bidi character',
    'lab demo: up script does not match ^[A-Za-z0-9._/-]+$',
    'lab demo: up sha256 must be 64 lowercase hex characters',
    'lab demo: down must have exactly script, sha256',
    'lab demo: verify must have exactly script, sha256',
  ] });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('readLabs reports an unreadable regular manifest as a read failure', { skip: process.getuid === undefined || process.getuid() === 0 }, () => {
  const { ws } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = readFileSync(file, 'utf8');
  chmodSync(file, 0o000);
  try {
    assert.throws(() => readLabs(ws), {
      code: 'LAB_MANIFEST_INVALID',
      problems: ['labs/labs.json cannot be read'],
    });
  } finally { chmodSync(file, 0o600); }
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('lessonLab uses the first matching pin even when it has no value', () => {
  const lab = lessonLab('<section data-block="lab" data-lab="demo"><data><data class="lab-pin"><data class="lab-pin" value="second"></section>');
  assert.equal(lab.pin, '');
});

test('labRefusal returns no lab for an inherited manifest property', async () => {
  const { labRefusal } = await import('../bin/lib/labs.ts');
  const { ws } = labWorkspace();
  const file = join(ws, 'labs', 'labs.json');
  const raw = readFileSync(file, 'utf8');
  assert.deepEqual(labRefusal(ws, 'run', 'constructor', {}), [404, 'no lab']);
  assert.equal(existsSync(join(ws, 'up-ran')), false);
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('labEnv passes through empty strings and omits undefined entries', async () => {
  const { labEnv } = await import('../bin/lib/labs.ts');
  assert.deepEqual(labEnv({ PATH: '', HOME: undefined, LAB_TOKEN: 'abcdefgh' }, { env: ['LAB_TOKEN'] }),
    { PATH: '', LAB_TOKEN: 'abcdefgh' });
});

test('the runner reports a synchronous spawn validation error with its Node error code', { timeout: 3000 }, async () => {
  const { labRunner } = await import('../bin/lib/lab-runner.ts');
  const { ws } = labWorkspace();
  const runner = labRunner(ws, { env: { PATH: 'bad\0path' }, log: () => {} });
  const res = { writeHead() {}, on() {} };
  const line = await new Promise((resolve) => {
    res.end = resolve;
    assert.equal(runner.post('run', 'demo', res), undefined);
  });
  assert.equal(line, 'lab: could not start: ERR_INVALID_ARG_VALUE\n');
  assert.equal(existsSync(join(ws, 'up-ran')), false);
});

function diagnosticLab() {
  const fixture = runWs({ up: '#!/bin/sh\nexit 0\n', verify: '#!/bin/sh\necho \'FAIL result: {"diagnosis":"Expected 42; found 13.","hint":"Multiply by six."}\'\nexit 1\n' });
  const { ws } = fixture;
  const manifestFile = join(ws, 'labs', 'labs.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const requirements = 'labs/requirements.json';
  writeFileSync(join(ws, requirements), JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'Save 42', read: 'model', records: [] }] }));
  manifest.labs.demo.verify = { ...manifest.labs.demo.verify, checkerVersion: 2, requirements };
  writeFileSync(manifestFile, JSON.stringify(manifest));
  writeLesson(ws, '0001-lab', 'demo', sha(JSON.stringify(['demo', manifest.labs.demo])));
  return fixture;
}

test('lab verify metadata retains a contained requirement definition and protocol version', () => {
  const { ws } = diagnosticLab();
  assert.equal(readLabs(ws).labs.demo.verify.checkerVersion, 2);
  assert.equal(readLabs(ws).labs.demo.verify.requirements, 'labs/requirements.json');
});

test('diagnostic lab verify reports diagnosis with hints withheld', { timeout: 10000 }, async t => {
  const { ws } = diagnosticLab();
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Constraints\n- Hints: on request\n');
  const output = await runReply(t, ws, 'verify');
  assert.match(output, /  diagnosis: Expected 42; found 13\./);
  assert.doesNotMatch(output, /  hint: Multiply/);
  assert.match(output, /lab: verify fail/);
});

test('diagnostic lab verify rejects exit zero without result lines and changes no files', { timeout: 10000 }, async t => {
  const { ws } = diagnosticLab();
  const manifestFile = join(ws, 'labs', 'labs.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const body = '#!/bin/sh\necho log only\n';
  writeFileSync(join(ws, manifest.labs.demo.verify.script), body);
  manifest.labs.demo.verify.sha256 = sha(body);
  writeFileSync(manifestFile, JSON.stringify(manifest));
  writeLesson(ws, '0001-lab', 'demo', sha(JSON.stringify(['demo', manifest.labs.demo])));
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  const output = await runReply(t, ws, 'verify');
  assert.match(output, /CHECKER_OUTPUT_INVALID/);
  assert.doesNotMatch(output, /lab: verify pass/);
  assert.deepEqual(snapshot(), before);
});

test('lab requirement definitions cannot follow a link outside the workspace', () => {
  const { ws } = diagnosticLab();
  const outside = tempDir('rv-lab-requirements-outside-');
  const bytes = '{"version":1}';
  writeFileSync(join(outside, 'requirements.json'), bytes);
  unlinkSync(join(ws, 'labs', 'requirements.json'));
  symlinkSync(join(outside, 'requirements.json'), join(ws, 'labs', 'requirements.json'));
  const before = readdirSync(outside).map(name => [name, readFileSync(join(outside, name))]);
  assert.throws(() => readLabs(ws), /requirements/);
  assert.deepEqual(readdirSync(outside).map(name => [name, readFileSync(join(outside, name))]), before);
});

test('format 2 lab lint requires diagnostic verify metadata', () => {
  const { ws } = runWs({ up: '#!/bin/sh\nexit 0\n', verify: '#!/bin/sh\nexit 0\n' });
  const file = join(ws, 'lessons', '0001-lab.html');
  writeFileSync(file, readFileSync(file, 'utf8').replace('<body ', '<body data-lesson-format="2" '));
  const vault = fixtureVault(); made.push(vault);
  const findings = lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: SCHEMA });
  assert.ok(findings.some(row => row.code === 'LAB_VERIFY_DIAGNOSIS' && !row.warning));
});

test('format 2 lab verify cannot fall back to exit-code-only verification', { timeout: 10000 }, async t => {
  const { ws } = runWs({ up: '#!/bin/sh\nexit 0\n', verify: '#!/bin/sh\necho legacy\n' });
  const page = join(ws, 'lessons', '0001-lab.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('<body ', '<body data-lesson-format="2" '));
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  const output = await runReply(t, ws, 'verify');
  assert.match(output, /CHECKER_OUTPUT_INVALID/);
  assert.doesNotMatch(output, /lab: verify pass/);
  assert.deepEqual(snapshot(), before);
});

test('format 2 lab lint requires captured failures from the current verify script', () => {
  const { ws } = diagnosticLab();
  const page = join(ws, 'lessons', '0001-lab.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('<body ', '<body data-lesson-format="2" '));
  const vault = fixtureVault(); made.push(vault);
  const findings = () => lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: SCHEMA }).filter(row => row.code === 'LAB_VERIFY_DIAGNOSIS');
  assert.ok(findings().length);
  mkdirSync(join(ws, 'evidence', '0001'), { recursive: true });
  writeFileSync(join(ws, 'evidence', '0001', 'verify-failures.json'), JSON.stringify({ checkerSha256: sha(readFileSync(join(ws, 'labs', 'verify.sh'))), runs: [{ code: 1, stdout: 'FAIL result: {"diagnosis":"Expected 42; found 13.","hint":""}\n' }] }));
  assert.deepEqual(findings(), []);
});

test('diagnostic lab verify keeps diagnosis when certification holds hints back', { timeout: 10000 }, async t => {
  const { ws } = diagnosticLab();
  writeFileSync(join(ws, '.teach-certify.json'), JSON.stringify({ id: 'c-20260101-100000', started: '2026-01-01T10:00:00.000Z', tasks: ['0001'], minutes: null, pass: null, hints: false }));
  const output = await runReply(t, ws, 'verify');
  assert.match(output, /  diagnosis: Expected 42; found 13\./);
  assert.doesNotMatch(output, /  hint:|hints:/);
});

test('diagnostic lab verify preserves the per-line output limit', { timeout: 10000 }, async t => {
  const { ws } = diagnosticLab();
  const manifestFile = join(ws, 'labs', 'labs.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const body = `#!/bin/sh\nprintf '%s\\n' 'FAIL result: ${JSON.stringify({ diagnosis: 'x'.repeat(65537), hint: '' })}'\nexit 1\n`;
  writeFileSync(join(ws, manifest.labs.demo.verify.script), body);
  manifest.labs.demo.verify.sha256 = sha(body);
  writeFileSync(manifestFile, JSON.stringify(manifest));
  writeLesson(ws, '0001-lab', 'demo', sha(JSON.stringify(['demo', manifest.labs.demo])));
  const output = await runReply(t, ws, 'verify');
  assert.match(output, /CHECKER_OUTPUT_INVALID/);
  assert.doesNotMatch(output, /x{100}/);
});

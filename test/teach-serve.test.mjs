// `teach serve`: host, origin, content-type, body-size and path limits (spec 12 "Serving and recording").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, writeFileSync, chmodSync, renameSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request, Server } from 'node:http';
import { connect } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fixtureVault, testEnv } from './helpers.mjs';
import { importAttempts, ATTEMPT_BODY_MAX } from '../bin/lib/teach.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { resultsFile } from '../skills/research-teach/assets/quiz.js';
import { footnoteCitations } from '../bin/lib/teach.ts';
import { markdownHtml } from '../bin/lib/teach-pages.ts';
import { loadTeachSchema } from '../bin/lib/schema.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach');
const SCHEMA = loadTeachSchema(ROOT);
const NOW = new Date('2026-10-26T09:00:00Z');

const copyFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-serve-'));
  cpSync(FIX, dir, { recursive: true });
  return dir;
};
const attempts = (ws) => readdirSync(join(ws, 'attempts')).length;

for (const [mode, options, helpers] of [
  ['without labs or terminal returns undefined helpers beside the server', {}, ['undefined', 'undefined', 'undefined', 'undefined']],
  ['with labs returns lab helpers beside the server', { labs: true }, ['function', 'function', 'undefined', 'undefined']],
  ['with terminal returns shell helpers beside the server', { terminal: true }, ['undefined', 'undefined', 'function', 'function']],
]) {
  test(`createServer ${mode}`, { timeout: 5000 }, (t) => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-server-')));
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const result = createServer(ws, { schema: SCHEMA, openToken: 'a'.repeat(64), ...options });
    const names = ['stopLabs', 'killLabs', 'stopShell', 'killShell'];
    assert.ok(result.server instanceof Server);
    assert.deepEqual(Object.keys(result).sort(), ['killLabs', 'killShell', 'server', 'stopLabs', 'stopShell']);
    assert.deepEqual(names.map((name) => typeof result[name]), helpers);
    assert.deepEqual(names.filter((name) => Object.hasOwn(result.server, name)), []);
  });
}

async function start(ws) {
  const { server } = createServer(ws, { schema: SCHEMA, now: () => NOW });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

// node:http rather than fetch: fetch will not send a caller-chosen Host header.
// `body` is a string; `chunked` sends it without a Content-Length.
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

const json = (port, body, headers = {}) => req(port, {
  method: 'POST', path: '/attempt', body,
  headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers },
});

for (const [kind, body] of [['null', 'null'], ['a number', '3'], ['a list', '[]'], ['text', '"try"']]) {
  test(`POST /attempt rejects ${kind} with its body-shape message and leaves attempts unchanged`, { timeout: 5000 }, async (t) => {
    const ws = realpathSync(copyFixture());
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const { server, port } = await start(ws);
    t.after(() => { server.closeAllConnections(); server.close(); });
    const dir = join(ws, 'attempts');
    const snapshot = () => readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]);
    const before = snapshot();
    const { status, text } = await json(port, body);
    assert.deepEqual([status, text], [400, 'body must be {"lesson": "<id>", "answers": [integers]}\n']);
    assert.deepEqual(snapshot(), before);
  });
}

for (const [kind, body, lines] of [
  ['malformed JSON', '{', ['file: not JSON']],
  ...[['null', 'null'], ['a number', '3'], ['a list', '[]'], ['text', '"try"']].map(([kind, body]) => [kind, body, [
    'file: keys must be exactly format, version, workspace, attempts',
    'file: format undefined is not "research-vault-attempts"',
    'file: version undefined is not 1',
    'file: workspace undefined is not this workspace\'s "learn-ws"',
    'file: attempts is not a non-empty array',
  ]]),
]) {
  test(`importAttempts reports ${kind} without creating an attempts directory`, (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-import-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ws = join(dir, 'learn-ws');
    mkdirSync(ws);
    assert.deepEqual(importAttempts(ws, body, { schema: SCHEMA, now: NOW }), { code: 1, lines });
    assert.deepEqual(readdirSync(ws), []);
  });
}

test('serves a lesson and the glossary; returns 404 for NOTES.md, a record, an attempt and ../ escape', async () => {
  const ws = copyFixture();
  // Every refused path exists on disk, so a 404 means refused, not missing.
  writeFileSync(join(ws, 'NOTES.md'), '# Notes\n\nSuccess looks like a private note.\n');
  writeFileSync(join(ws, '.teach-serve.json'), '{"port":1,"pid":1}\n');
  writeFileSync(join(ws, 'lessons', '.hidden.html'), '<p>Success looks like a dotfile</p>\n');
  const { server, port } = await start(ws);
  try {
    const served = {
      '/lessons/0001-good.html': 'text/html; charset=utf-8',
      '/GLOSSARY.md': 'text/markdown; charset=utf-8',
      '/reference/good.html': 'text/html; charset=utf-8',
    };
    const hidden = [
      '/NOTES.md', '/MISSION.md', '/learning-records/0001-known.md', '/attempts/a-20260101-120000-0001.md',
      '/lessons/../MISSION.md', '/lessons/%2e%2e/MISSION.md', '/lessons/..%2fMISSION.md', '/../../etc/passwd',
      '/evidence/0001/PLAN.md', '/lessons', '/lessons/', '/lessons/0001-good.html%00.png', '/.teach-serve.json',
      '/lessons/.hidden.html',
    ];
    let ok = 0;
    for (const [p, type] of Object.entries(served)) {
      const r = await req(port, { path: p });
      console.log(`GET ${p} -> ${r.status}`);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['content-type'], type);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      if (p === '/lessons/0001-good.html') assert.equal(r.text, footnoteCitations(readFileSync(join(ws, 'lessons', '0001-good.html'), 'utf8')), 'a lesson is served with its citations rendered as footnotes');
      ok++;
    }
    let notFound = 0;
    for (const p of hidden) {
      const r = await req(port, { path: p });
      console.log(`GET ${p} -> ${r.status}`);
      assert.equal(r.status, 404, p);
      assert.ok(!r.text.includes('Success looks like') && !r.text.includes('type: attempt'), p);
      notFound++;
    }
    const root = await req(port, { path: '/' });
    console.log(`GET / -> ${root.status} ${JSON.stringify(root.text)}`);
    assert.equal(root.status, 200);
    assert.equal(root.headers['content-type'], 'text/html; charset=utf-8');
    for (const p of ['/lessons/0001-good.html', '/lessons/0002-bad.html', '/lessons/0003-review-good.html', '/reference/good.html']) assert.ok(root.text.includes(`href="${p}"`), p);
    assert.ok(root.text.includes('What fx returns'), 'index links carry the lesson title');
    assert.ok(!root.text.includes('Success looks like') && !root.text.includes('learning-records') && !root.text.includes('.hidden'));
    const idx = await req(port, { path: '/lessons.json' });
    assert.equal(idx.headers['content-type'], 'application/json');
    const parsed = JSON.parse(idx.text);
    assert.deepEqual(parsed.lessons.map((l) => l.id), ['0001-good', '0002-bad', '0003-review-good', '0004-tool-fxctl', '0005-diagnose-fx', '0006-project-fx', '0007-task-fx']);
    assert.equal(parsed.lessons[0].title, 'What fx returns');
    assert.equal(parsed.lines, 9);
    assert.deepEqual(parsed.lessons[4], { id: '0005-diagnose-fx', title: 'Reading what fx printed', path: '/lessons/0005-diagnose-fx.html', line: 8, shape: 'diagnose', project: 'Project: Predict, then run' });
    assert.deepEqual(parsed.reference.map((r) => r.path), ['/reference/good.html']);
    const page = await req(port, { path: '/lessons/0001-good.html' });
    assert.ok(page.text.includes('class="cite" href="#src-2026-01-01-fx-doc" title="2026-01-01-fx-doc">[1]</a>'), 'inline citations render as numbered footnotes');
    assert.ok(page.text.includes('id="src-2026-01-01-fx-doc">[1] 2026-01-01-fx-doc</a>'), 'the sources block carries the anchor id and number');
    assert.ok(!/<a data-cite="2026-01-01-fx-snippet">2026-01-01-fx-snippet<\/a>/.test(page.text), 'no raw id link text outside the sources block');
    const prog = await req(port, { path: '/progress' });
    assert.equal(prog.status, 200);
    assert.equal(prog.headers['content-type'], 'text/html; charset=utf-8');
    assert.ok(prog.text.includes('<b>2/3</b>') && prog.text.includes('2026-01-01') && prog.text.includes('href="/lessons/0001-good.html"'), 'progress page shows the attempt');
    const progJson = JSON.parse((await req(port, { path: '/progress.json' })).text);
    assert.equal(progJson.attempts, 1);
    assert.equal(progJson.lessons.find((l) => l.id === '0001-good').best.score, 2);
    const bad = await req(port, { path: '/lessons/%E0%A4%A' });
    console.log(`GET /lessons/%E0%A4%A -> ${bad.status}`);
    assert.equal(bad.status, 400);
    const head = await req(port, { method: 'HEAD', path: '/lessons/0001-good.html' });
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    const put = await req(port, { method: 'PUT', path: '/lessons/0001-good.html', body: 'x' });
    console.log(`PUT -> ${put.status}`);
    assert.equal(put.status, 405);
    console.log(`served ${ok}/${Object.keys(served).length}, refused ${notFound}/${hidden.length}`);
  } finally {
    server.close();
  }
});

test('every request without the exact Host is 403, GET included', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const good = await req(port, { path: '/lessons/0001-good.html' });
    console.log(`Host 127.0.0.1:${port} GET -> ${good.status}`);
    assert.equal(good.status, 200);
    const before = attempts(ws);
    for (const host of [`localhost:${port}`, 'evil.example', '127.0.0.1', `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.evil`, undefined]) {
      const g = await req(port, { path: '/lessons/0001-good.html', headers: { Host: host } });
      const p = await json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1] }), { Host: host });
      console.log(`Host ${host} GET -> ${g.status}, POST -> ${p.status}`);
      assert.equal(g.status, 403);
      assert.equal(p.status, 403);
      assert.ok(!g.text.includes('<html'));
    }
    console.log(`attempts before ${before}, after ${attempts(ws)}`);
    assert.equal(attempts(ws), before);
  } finally {
    server.close();
  }
});

test('POST /attempt with a valid body writes exactly one attempt and replies id, score, total, wrong', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const before = attempts(ws);
    const r = await json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 1, 1] }), {
      'Content-Type': 'application/json; charset=utf-8',
    });
    console.log(`POST valid -> ${r.status} ${r.text}`);
    console.log(`attempts before ${before}, after ${attempts(ws)}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(r.text), { id: 'a-20261026-090000-0003', score: 2, total: 3, wrong: [1] });
    assert.equal(attempts(ws), before + 1);
    const text = readFileSync(join(ws, 'attempts', 'a-20261026-090000-0003.md'), 'utf8');
    assert.match(text, /lesson: 0003-review-good/);
    assert.match(text, /wrong: \[1\]/);
  } finally {
    server.close();
  }
});

test('POST /attempt rejects foreign Origin, wrong Content-Type, oversized body (413 or 403 per spec: 403), malformed JSON (400), unknown lesson (400), out-of-range answers (400), and writes zero files', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const valid = JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1] });
    const big = JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1], pad: 'x'.repeat(ATTEMPT_BODY_MAX) });
    const cases = [
      ['foreign Origin', 403, () => json(port, valid, { Origin: 'http://evil.example' })],
      ['localhost Origin', 403, () => json(port, valid, { Origin: `http://localhost:${port}` })],
      ['no Origin', 403, () => json(port, valid, { Origin: undefined })],
      ['text/plain', 403, () => json(port, valid, { 'Content-Type': 'text/plain' })],
      ['form', 403, () => json(port, valid, { 'Content-Type': 'application/x-www-form-urlencoded' })],
      ['no Content-Type', 403, () => json(port, valid, { 'Content-Type': undefined })],
      ['oversized, Content-Length', 403, () => json(port, big)],
      ['oversized, chunked', 403, () => req(port, {
        method: 'POST', path: '/attempt', body: big, chunked: true,
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      })],
      ['wrong path', 404, () => req(port, { method: 'POST', path: '/attempts', body: valid,
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' } })],
      ['wrong method', 405, () => req(port, { method: 'PUT', path: '/attempt', body: valid,
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' } })],
      ['malformed JSON', 400, () => json(port, '{"lesson": "0003-review-good", "answers": [0, 2,')],
      ['array body', 400, () => json(port, '[]')],
      ['answers not an array', 400, () => json(port, JSON.stringify({ lesson: '0003-review-good', answers: '0,2,1' }))],
      ['unknown lesson', 400, () => json(port, JSON.stringify({ lesson: '0009-nope', answers: [0, 2, 1] }))],
      ['lesson path escape', 400, () => json(port, JSON.stringify({ lesson: '../MISSION', answers: [0] }))],
      ['out-of-range answer', 400, () => json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 9] }))],
      ['too few answers', 400, () => json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 2] }))],
      ['non-integer answer', 400, () => json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1.5] }))],
    ];
    const before = attempts(ws);
    for (const [name, want, send] of cases) {
      const r = await send();
      console.log(`${name} -> ${r.status}${r.error ? ` (${r.error})` : ''} ${r.text ?? ''}`.trim());
      assert.equal(r.status, want, name);
    }
    console.log(`attempts before ${before}, after ${attempts(ws)}`);
    assert.equal(attempts(ws), before);
    // Positive control: the same server, the same valid body, writes one.
    const ok = await json(port, valid);
    console.log(`control -> ${ok.status}; attempts ${attempts(ws)}`);
    assert.equal(ok.status, 200);
    assert.equal(attempts(ws), before + 1);
  } finally {
    server.close();
  }
});

async function rejectedAttempt(t, lesson, answers) {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const snapshot = () => readdirSync(join(ws, 'attempts')).sort().map((file) => [file, readFileSync(join(ws, 'attempts', file))]);
  const before = snapshot();
  const { server, port } = await start(ws);
  try {
    const r = await req(port, {
      method: 'POST', path: '/attempt', body: JSON.stringify({ lesson, answers }), signal: AbortSignal.timeout(5000),
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    });
    assert.deepEqual(snapshot(), before);
    return r;
  } finally {
    server.close();
  }
}

test('POST /attempt reports an invalid lesson id with 400 and the validation message', { timeout: 10000 }, async (t) => {
  const r = await rejectedAttempt(t, '../MISSION', [0]);
  assert.equal(r.status, 400);
  assert.equal(r.text, 'invalid lesson id: ../MISSION\n');
});

test('POST /attempt reports a missing lesson with 400 and the validation message', { timeout: 10000 }, async (t) => {
  const r = await rejectedAttempt(t, '0009-nope', [0]);
  assert.equal(r.status, 400);
  assert.equal(r.text, 'no lesson: 0009-nope\n');
});

test('POST /attempt reports out-of-range answers with 400 and the validation message', { timeout: 10000 }, async (t) => {
  const r = await rejectedAttempt(t, '0003-review-good', [0, 2, 9]);
  assert.equal(r.status, 400);
  assert.equal(r.text, 'answers must be one in-range integer per quiz item (3 items)\n');
});

// Spec 48 Tests item 2, on a workspace built here: two lessons with quizzes, the directory named learn-ws (its key).
const quizLesson = (ws, id, correct) => writeFileSync(join(ws, 'lessons', `${id}.html`),
  `<!doctype html><html><head><title>${id}</title></head><body><h1>${id}</h1>\n<section data-block="quiz"><script type="application/json" data-quiz>${
    JSON.stringify({ items: correct.map((c, i) => ({ q: `q${i}`, options: ['a', 'b', 'c'], correct: c, why: ['1', '2', '3'] })) })}</script></section></body></html>\n`);
function importWorkspace() {
  const ws = join(mkdtempSync(join(tmpdir(), 'rv-teach-import-')), 'learn-ws');
  mkdirSync(join(ws, 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\n## Success looks like\n\n- One\n');
  quizLesson(ws, '0001-one', [0, 1]);
  quizLesson(ws, '0002-two', [2, 2, 0]);
  return ws;
}
// Issue 79 D2: with no Reminders: bullet, /progress.json carries reviewDue null.
test('GET /progress.json carries reviewDue null when the mission asks for no reminders (issue 79 D2)', async () => {
  const { server, port } = await start(importWorkspace());
  try {
    const r = await req(port, { path: '/progress.json' });
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('"reviewDue":null'), r.text);
  } finally { server.close(); }
});

const AT = '2026-10-26T20:57:00.690Z';
const importCli = (file, ws) => spawnSync(process.execPath, [BIN, 'teach', 'attempt', 'import', file, ws], { env: testEnv(), encoding: 'utf8' });
const files = (ws) => (existsSync(join(ws, 'attempts')) ? readdirSync(join(ws, 'attempts')).sort() : []);
const resultsAt = (ws, name, text) => { const f = join(dirname(ws), name); writeFileSync(f, text); return f; };

function importReadFixture(t) {
  const ws = realpathSync(importWorkspace());
  t.after(() => rmSync(dirname(ws), { recursive: true, force: true }));
  const file = join(dirname(ws), 'results.json');
  return {
    file, ws,
    read: (...nodeArgs) => spawnSync(process.execPath, [...nodeArgs, BIN, 'teach', 'attempt', 'import', file, ws], {
      cwd: ws, env: testEnv(), encoding: 'utf8', timeout: 5000,
    }),
    snapshot: () => readdirSync(ws, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, entry.isDirectory() ? null : readFileSync(path)];
      }).sort(([a], [b]) => a.localeCompare(b)),
  };
}

function paddedResults(bytes) {
  const json = resultsFile('learn-ws', [{ lesson: '0001-one', answers: [0, 0], at: '2020-01-02T03:04:05.000Z', total: 2, wrong: [1] }]);
  return ' '.repeat(bytes - Buffer.byteLength(json)) + json;
}

function traceResultsReads(file) {
  const preload = join(dirname(file), 'short-reads.mjs');
  const trace = join(dirname(file), 'results-reads.json');
  // Cap reads of this file so a regular file cannot satisfy the CLI's full read in one call.
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { openSync, readSync, closeSync, writeFileSync } = fs;
    const resultsFds = new Set();
    const record = { opens: 0, bytesRead: 0, closes: 0 };
    fs.openSync = (path, ...args) => {
      const fd = openSync(path, ...args);
      if (path === ${JSON.stringify(file)}) {
        resultsFds.add(fd);
        record.opens++;
      }
      return fd;
    };
    fs.readSync = (fd, ...args) => {
      if (!resultsFds.has(fd)) return readSync(fd, ...args);
      const [buffer, offset, length, position] = args;
      const n = readSync(fd, buffer, offset, Math.min(length, 524288), position);
      record.bytesRead += n;
      return n;
    };
    fs.closeSync = (fd) => {
      closeSync(fd);
      if (resultsFds.delete(fd)) record.closes++;
    };
    syncBuiltinESMExports();
    process.once('exit', () => writeFileSync(${JSON.stringify(trace)}, JSON.stringify(record)));
  `);
  return { preload: pathToFileURL(preload).href, trace };
}

test('teach attempt import records results from exactly 1 MiB across short reads', (t) => {
  const { file, ws, read } = importReadFixture(t);
  writeFileSync(file, paddedResults(1_048_576));
  const { preload } = traceResultsReads(file);
  const r = read('--import', preload);
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'recorded a-20200102-030405-0001: 1/2\n', '']);
  assert.deepEqual(files(ws), ['a-20200102-030405-0001.md']);
});

test('teach attempt import refuses a results file one byte over 1 MiB without writing', (t) => {
  const { file, read, snapshot } = importReadFixture(t);
  writeFileSync(file, paddedResults(1_048_577));
  const before = snapshot();
  const r = read();
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach attempt import: ${file} is over 1 MiB\n`]);
  assert.deepEqual(snapshot(), before);
});

test('teach attempt import opens a 3 MiB results file once, reads 1 MiB plus one byte and closes it before refusing it without writing', (t) => {
  const { file, read, snapshot } = importReadFixture(t);
  writeFileSync(file, paddedResults(3 * 1024 * 1024));
  const { preload, trace } = traceResultsReads(file);
  const before = snapshot();
  const r = read('--import', preload);
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach attempt import: ${file} is over 1 MiB\n`]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(JSON.parse(readFileSync(trace, 'utf8')), { opens: 1, bytesRead: 1_048_577, closes: 1 });
});

test('teach attempt import reports EISDIR for a results directory without writing', (t) => {
  const { file, read, snapshot } = importReadFixture(t);
  mkdirSync(file);
  const before = snapshot();
  const r = read();
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach attempt import: cannot read ${file} (EISDIR)\n`]);
  assert.deepEqual(snapshot(), before);
});

test('teach attempt import reports EACCES for an oversized unreadable file without writing', {
  skip: process.getuid === undefined || process.getuid() === 0,
}, (t) => {
  const { file, read, snapshot } = importReadFixture(t);
  writeFileSync(file, ' '.repeat(1024 * 1024 + 1));
  chmodSync(file, 0);
  const before = snapshot();
  const r = read();
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach attempt import: cannot read ${file} (EACCES)\n`]);
  assert.deepEqual(snapshot(), before);
});

test('teach attempt import refuses a FIFO with no writer without waiting or writing', (t) => {
  const { file, read, snapshot } = importReadFixture(t);
  const fifo = spawnSync('mkfifo', [file], { env: testEnv(), encoding: 'utf8', timeout: 5000 });
  if (fifo.error?.code === 'ENOENT') { t.skip('mkfifo is unavailable'); return; }
  assert.ifError(fifo.error);
  assert.equal(fifo.status, 0, fifo.stderr);
  const before = snapshot();
  const r = read();
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach attempt import: cannot read ${file} (not a regular file)\n`]);
  assert.deepEqual(snapshot(), before);
});

function collisionWorkspace(t, taskFields = '') {
  const ws = realpathSync(importWorkspace());
  t.after(() => rmSync(dirname(ws), { recursive: true, force: true }));
  mkdirSync(join(ws, 'attempts'));
  writeFileSync(join(ws, 'attempts', 'a-20261026-205700-0001.md'),
    `---\ntype: attempt\ndate: 2026-10-26\nlesson: 0001-one\ntotal: 2\nwrong: [1]\nrecords: []\n${taskFields}---\n`);
  return ws;
}

const importOne = (ws) => importAttempts(ws, resultsFile('learn-ws', [
  { lesson: '0001-one', answers: [0, 0], at: AT, total: 2, wrong: [1] },
]), { schema: SCHEMA, now: new Date(AT) });

test('importAttempts records a quiz at suffix -2 when a task attempt holds its base id', (t) => {
  const ws = collisionWorkspace(t, 'tested: []\n');
  assert.deepEqual(importOne(ws), { code: 0, lines: ['recorded a-20261026-205700-0001-2: 1/2'] });
  assert.deepEqual(files(ws), ['a-20261026-205700-0001-2.md', 'a-20261026-205700-0001.md']);
});

test('importAttempts skips a second import when a task holds the base id and the quiz holds suffix -2', (t) => {
  const ws = collisionWorkspace(t, 'tested: []\n');
  importOne(ws);
  assert.deepEqual(importOne(ws), { code: 0, lines: ['skipped a-20261026-205700-0001: already recorded'] });
  assert.deepEqual(files(ws), ['a-20261026-205700-0001-2.md', 'a-20261026-205700-0001.md']);
});

test('importAttempts still skips a quiz when a quiz attempt holds its base id', (t) => {
  const ws = collisionWorkspace(t);
  assert.deepEqual(importOne(ws), { code: 0, lines: ['skipped a-20261026-205700-0001: already recorded'] });
  assert.deepEqual(files(ws), ['a-20261026-205700-0001.md']);
});

test('importAttempts records at suffix -3 when tasks hold the base id and suffix -2, then skips a repeat', (t) => {
  const ws = collisionWorkspace(t, 'tested: []\n');
  cpSync(join(ws, 'attempts', 'a-20261026-205700-0001.md'), join(ws, 'attempts', 'a-20261026-205700-0001-2.md'));
  const expected = ['a-20261026-205700-0001-2.md', 'a-20261026-205700-0001-3.md', 'a-20261026-205700-0001.md'];
  assert.deepEqual(importOne(ws), { code: 0, lines: ['recorded a-20261026-205700-0001-3: 1/2'] });
  assert.deepEqual(files(ws), expected);
  assert.deepEqual(importOne(ws), { code: 0, lines: ['skipped a-20261026-205700-0001: already recorded'] });
  assert.deepEqual(files(ws), expected);
});

test('importAttempts skips a quiz when the base attempt has unparseable frontmatter', (t) => {
  const ws = collisionWorkspace(t);
  const base = join(ws, 'attempts', 'a-20261026-205700-0001.md');
  const malformed = '---\n: : [\n---\n';
  writeFileSync(base, malformed);
  assert.deepEqual(importOne(ws), { code: 0, lines: ['skipped a-20261026-205700-0001: already recorded'] });
  assert.deepEqual(files(ws), ['a-20261026-205700-0001.md']);
  assert.equal(readFileSync(base, 'utf8'), malformed);
});

test('teach attempt import writes what POST /attempt writes at the same clock, skips a second import, and reports changed lessons (spec 48)', async () => {
  const ws = importWorkspace();
  const one = { lesson: '0001-one', answers: [0, 0], at: AT, total: 2, wrong: [1] };
  const two = { lesson: '0002-two', answers: [2, 2, 1], at: '2026-10-26T21:00:05.001Z', total: 3, wrong: [2] };
  const r = importCli(resultsAt(ws, 'r.json', resultsFile('learn-ws', [one, two])), ws);
  console.log(r.stdout);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'recorded a-20261026-205700-0001: 1/2\nrecorded a-20261026-210005-0002: 2/3\n');
  assert.equal(r.status, 0);

  // The same answers posted to teach serve with its clock fixed at `at` write the same bytes.
  const ws2 = importWorkspace();
  const { server } = createServer(ws2, { schema: SCHEMA, now: () => new Date(AT) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const p = await json(server.address().port, JSON.stringify({ lesson: one.lesson, answers: one.answers }));
    assert.equal(p.status, 200);
  } finally { server.close(); }
  assert.deepEqual(files(ws2), ['a-20261026-205700-0001.md']);
  assert.equal(readFileSync(join(ws, 'attempts', 'a-20261026-205700-0001.md'), 'utf8'), readFileSync(join(ws2, 'attempts', 'a-20261026-205700-0001.md'), 'utf8'));

  // A second import of the same file writes nothing.
  const again = importCli(join(dirname(ws), 'r.json'), ws);
  assert.equal(again.stdout, 'skipped a-20261026-205700-0001: already recorded\nskipped a-20261026-210005-0002: already recorded\n');
  assert.equal(again.status, 0);
  assert.equal(files(ws).length, 2);

  // atSecond(a, s): a copy of the attempt at second s of 2026-10-25T22:00. An answer out of range for the current lesson: changed, the other attempt written, exit 1.
  const atSecond = (a, s) => ({ ...a, at: `2026-10-25T22:00:0${s}.000Z` });
  const out = importCli(resultsAt(ws, 'out.json', resultsFile('learn-ws', [atSecond({ ...one, answers: [0, 9] }, 1), atSecond(two, 2)])), ws);
  assert.equal(out.stdout, 'changed 0001-one: browser 1/2, now -/2\nrecorded a-20261025-220002-0002: 2/3\n');
  assert.equal(out.status, 1);

  // A changed quiz (item 1's answer is now 0): changed with both scores, the other attempt written, exit 1.
  quizLesson(ws, '0001-one', [0, 0]);
  const ch = importCli(resultsAt(ws, 'ch.json', resultsFile('learn-ws', [atSecond(one, 3), atSecond(two, 4)])), ws);
  assert.equal(ch.stdout, 'changed 0001-one: browser 1/2, now 2/2\nrecorded a-20261025-220004-0002: 2/3\n');
  assert.equal(ch.status, 1);
  assert.equal(files(ws).length, 4);

  // Structural errors write nothing: a non-integer answer, another workspace, a later `at`, extra keys, not JSON.
  const n = files(ws).length;
  const refused = [
    [resultsFile('learn-ws', [atSecond(two, 5), atSecond({ ...one, answers: [0, 1.5] }, 6)]), 'attempt 2: answers is not an array of non-negative integers\n'],
    [resultsFile('other-ws', [atSecond(two, 7)]), 'file: workspace "other-ws" is not this workspace\'s "learn-ws"\n'],
    [resultsFile('learn-ws', [{ ...two, at: '2999-01-01T00:00:00.000Z' }]), 'attempt 1: at "2999-01-01T00:00:00.000Z" is later than this machine\'s clock\n'],
    [JSON.stringify({ format: 'research-vault-attempts', version: 1, workspace: 'learn-ws', attempts: [{ ...atSecond(two, 8), x: 1 }], note: '' }),
      'file: keys must be exactly format, version, workspace, attempts\nattempt 1: keys must be exactly lesson, answers, at, total, wrong\n'],
    // Version 2 is supported now; keep this case on an unsupported version.
    [JSON.stringify({ format: 'research-vault-attempts', version: 3, workspace: 'learn-ws', attempts: [] }),
      'file: version 3 is not 1\nfile: attempts is not a non-empty array\n'],
    [resultsFile('learn-ws', [{ ...atSecond(two, 9), lesson: '0009-gone' }, { ...atSecond(two, 9), lesson: '<b>', at: 'yesterday' }]),
      'attempt 1: no lesson "0009-gone"\nattempt 2: lesson "<b>" is not a lesson id\nattempt 2: at "yesterday" is not a toISOString time\n'],
    ['{"format": ', 'file: not JSON\n'],
  ];
  for (const [text, want] of refused) {
    const x = importCli(resultsAt(ws, 'bad.json', text), ws);
    assert.equal(x.stdout, want);
    assert.equal(x.status, 1);
  }
  assert.equal(files(ws).length, n);

  // Exit 2: no file argument, a file that cannot be read, a file over 1 MiB.
  assert.equal(spawnSync(process.execPath, [BIN, 'teach', 'attempt', 'import'], { env: testEnv(), encoding: 'utf8', cwd: ws }).status, 2);
  const missing = importCli(join(dirname(ws), 'nope.json'), ws);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^teach attempt import: cannot read .*nope\.json \(ENOENT\)\n$/);
  const big = importCli(resultsAt(ws, 'big.json', ' '.repeat(1024 * 1024 + 1)), ws);
  assert.equal(big.status, 2);
  assert.match(big.stderr, /is over 1 MiB\n$/);
  assert.equal(files(ws).length, n);
});

// Review of spec 48 commit 1: every attempt is decided before the first write, a value too deep to print is named,
// a lesson with no quiz that parses is a changed lesson, and characters JSON.stringify leaves raw are escaped.
test('teach attempt import: a deeply nested value, a lesson with no quiz that parses, and escaped characters (spec 48)', () => {
  const ws = importWorkspace();
  const good = { lesson: '0001-one', answers: [0, 1], at: '2026-10-25T10:00:00.000Z', total: 2, wrong: [] };
  const deep = '['.repeat(200000) + ']'.repeat(200000);
  const head = '{"format":"research-vault-attempts","version":1,"workspace":';
  const deepWrong = `${head}"learn-ws","attempts":[${JSON.stringify(good)},{"lesson":"0002-two","answers":[2,2,0],"at":"2026-10-25T10:00:01.000Z","total":3,"wrong":${deep}}]}`;
  const r = importCli(resultsAt(ws, 'deep.json', deepWrong), ws);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'recorded a-20261025-100000-0001: 2/2\nchanged 0002-two: browser 2/3, now 3/3\n');
  assert.equal(r.status, 1);
  assert.deepEqual(files(ws), ['a-20261025-100000-0001.md']);
  const deepWs = importCli(resultsAt(ws, 'deepws.json', `${head}${deep},"attempts":[]}`), ws);
  assert.equal(deepWs.stdout, 'file: workspace an array is not this workspace\'s "learn-ws"\nfile: attempts is not a non-empty array\n');
  assert.equal(deepWs.status, 1);

  // A lesson whose quiz block is gone, and one whose quiz JSON no longer parses: changed, now -/0, the rest written.
  writeFileSync(join(ws, 'lessons', '0003-gone.html'), '<!doctype html><html><body><p>No quiz now.</p></body></html>\n');
  writeFileSync(join(ws, 'lessons', '0004-broken.html'), '<html><body><section data-block="quiz"><script type="application/json" data-quiz>{nope</script></section></body></html>\n');
  const noQuiz = importCli(resultsAt(ws, 'noquiz.json', resultsFile('learn-ws', [
    { lesson: '0003-gone', answers: [0], at: '2026-10-25T10:00:02.000Z', total: 1, wrong: [] },
    { lesson: '0004-broken', answers: [0], at: '2026-10-25T10:00:03.000Z', total: 1, wrong: [0] },
    { ...good, at: '2026-10-25T10:00:04.000Z' },
  ])), ws);
  assert.equal(noQuiz.stdout, 'changed 0003-gone: browser 1/1, now -/0\nchanged 0004-broken: browser 0/1, now -/0\nrecorded a-20261025-100004-0001: 2/2\n');
  assert.equal(noQuiz.status, 1);
  assert.equal(files(ws).length, 2);

  // JSON.stringify escapes the quote and ESC; DEL, C1 controls, bidi marks and U+2028 come out as \uXXXX too.
  const esc = importCli(resultsAt(ws, 'esc.json', resultsFile('ws\u001b"\u007f\u009b\u200e\u202e\u2028\u2066x', [good])), ws);
  assert.equal(esc.stdout, 'file: workspace "ws\\u001b\\"\\u007f\\u009b\\u200e\\u202e\\u2028\\u2066x" is not this workspace\'s "learn-ws"\n');
  assert.equal(files(ws).length, 2);
});

test('serve writes and removes .teach-serve.json', async () => {
  const ws = copyFixture();
  const file = join(ws, '.teach-serve.json');
  const child = spawn(process.execPath, [BIN, 'teach', 'serve', ws], {
    env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault() }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { stdout += c; if (stdout.includes('\n')) resolve(); });
    child.on('exit', (code) => reject(new Error(`serve exited ${code} before serving`)));
  });
  const m = stdout.match(/^serving (.+) at http:\/\/127\.0\.0\.1:(\d+)\/\n$/);
  console.log(stdout.trim());
  assert.ok(m, stdout);
  assert.equal(m[1], ws);
  const info = JSON.parse(readFileSync(file, 'utf8'));
  console.log(`.teach-serve.json ${JSON.stringify(info)}`);
  assert.deepEqual(info, { port: Number(m[2]), pid: child.pid });
  const r = await req(info.port, { path: '/GLOSSARY.md' });
  assert.equal(r.status, 200);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  console.log(`exit ${code}; file present after exit: ${existsSync(file)}`);
  assert.equal(code, 0);
  assert.equal(existsSync(file), false);
});

test('GET /assets/reading.html serves the copied reading page as html without footnoting, and 404s when the workspace lacks it (spec 38)', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const missing = await req(port, { path: '/assets/reading.html' });
    assert.equal(missing.status, 404);
    mkdirSync(join(ws, 'assets'), { recursive: true });
    cpSync(join(ROOT, 'skills', 'research-teach', 'assets', 'reading.html'), join(ws, 'assets', 'reading.html'));
    const r = await req(port, { path: '/assets/reading.html' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(r.text.replace(/<nav class="lesson-nav">.*?<\/nav>/, ''), readFileSync(join(ws, 'assets', 'reading.html'), 'utf8'), 'served as it is, not footnoted, apart from the navigation bar');
  } finally { server.close(); }
});

test('every html page teach serve returns carries the navigation bar or loads quiz.js (issue 61)', async () => {
  const ws = copyFixture();
  mkdirSync(join(ws, 'assets'), { recursive: true });
  cpSync(join(ROOT, 'skills', 'research-teach', 'assets', 'reading.html'), join(ws, 'assets', 'reading.html'));
  const { server, port } = await start(ws);
  try {
    const { lessons, reference } = JSON.parse((await req(port, { path: '/lessons.json' })).text);
    const paths = ['/', '/progress', '/assets/reading.html', ...[...lessons, ...reference].map((e) => e.path)];
    for (const path of paths) {
      const r = await req(port, { path });
      assert.equal(r.status, 200, path);
      const bars = (r.text.match(/class="lesson-nav"/g) ?? []).length;
      assert.equal(bars, /<script[^>]*quiz\.js/.test(r.text) ? 0 : 1, path);
    }
  } finally { server.close(); }
});

// Issue 66 part 2: GET / shows the workspace README above the lesson index, escaped, and is unchanged without one.
test('GET / renders README.md above the lesson index with its HTML escaped, and is unchanged without one (issue 66)', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const before = (await req(port, { path: '/' })).text;
    assert.ok(!before.includes('data-block="readme"'));
    writeFileSync(join(ws, 'README.md'), [
      '# Reading the fixture function', '', '## Lesson map', '| Group | Lessons | What it builds |', '|---|---|---|',
      '| Project: Predict, then run | 0001-good, 0003-review-good (review) | Predicting what a function prints |', '',
      'A <script>alert(1)</script> tag, [a bad link](javascript:alert(1)) and [the index](#top).', '',
    ].join('\n'));
    const r = await req(port, { path: '/' });
    assert.equal(r.status, 200);
    const at = (s) => { const i = r.text.indexOf(s); assert.ok(i !== -1, s); return i; };
    assert.ok(at('<h1>Reading the fixture function</h1>') < at('<td>0001-good, 0003-review-good (review)</td>'));
    assert.ok(at('<td>0001-good, 0003-review-good (review)</td>') < at('<h2>Lessons</h2>'));
    assert.ok(at('<h2>Lessons</h2>') < at('<section data-block="index">'));
    at('A &lt;script&gt;alert(1)&lt;/script&gt; tag');
    at('<a href="#top">the index</a>');
    assert.ok(!r.text.includes('<script>alert') && !r.text.includes('href="javascript'));
    assert.equal(r.text.replace(/<section data-block="readme">[\s\S]*?<\/section>\n/, '').replace('<h2>Lessons</h2>', '<h1>Lessons</h1>').replace(/<(\/?)h3>/g, '<$1h2>'), before, 'only the README section is added, and Lessons and the project headings go one level under its title');
    // A symlinked README.md is not followed, and an unreadable one gives the page with no README.
    renameSync(join(ws, 'README.md'), join(ws, 'target.md'));
    symlinkSync(join(ws, 'target.md'), join(ws, 'README.md'));
    assert.equal((await req(port, { path: '/' })).text, before, 'symlink');
    if (process.getuid?.() !== 0) {
      renameSync(join(ws, 'target.md'), join(ws, 'README.md'));
      chmodSync(join(ws, 'README.md'), 0);
      const u = await req(port, { path: '/' });
      assert.equal(u.status, 200);
      assert.equal(u.text, before, 'unreadable');
    }
  } finally { server.close(); }
});

test('markdownHtml: headings, lists, fenced and inline code, tables and links, every character escaped (issue 66)', () => {
  assert.equal(markdownHtml([
    '### Small', 'one', 'two', '', '- a `<b>`', '- [x](https://example.com/?a=1&b=2)', '', '```sh', '<i>raw</i>', '```',
    '| h | i |', '|---|---|', '| [r](lessons/0001-good.html) | [m](mailto:a@b.c) |', '[d](data:text/html,x) [c](\x01javascript:alert(1))',
  ].join('\n')), [
    '<h3>Small</h3>', '<p>one two</p>',
    '<ul><li>a <code>&lt;b&gt;</code></li><li><a href="https://example.com/?a=1&amp;b=2">x</a></li></ul>',
    '<pre><code>&lt;i&gt;raw&lt;/i&gt;</code></pre>',
    '<table><thead><tr><th>h</th><th>i</th></tr></thead><tbody><tr><td><a href="lessons/0001-good.html">r</a></td><td>[m](mailto:a@b.c)</td></tr></tbody></table>',
    '<p>[d](data:text/html,x) [c](\x01javascript:alert(1))</p>',
  ].join('\n'));
});

// Stage C, P15.
test('markdownHtml renders lines starting with a number and a full stop as one ordered list', () => {
  assert.equal(markdownHtml(['Before.', '1. Run `teach serve`.', '2. Open <the> address.', '10. Read.', '', '- a bullet'].join('\n')), [
    '<p>Before.</p>', '<ol><li>Run <code>teach serve</code>.</li><li>Open &lt;the&gt; address.</li><li>Read.</li></ol>', '<ul><li>a bullet</li></ul>',
  ].join('\n'));
});

// Stage C, P16.
test('GET / has exactly one h1: the README\'s title with Lessons an h2 under it, and Lessons when no README gives one', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const headings = async () => [...(await req(port, { path: '/' })).text.matchAll(/<h[12]>(?:[^<]|<a [^>]*>|<\/a>)*<\/h[12]>/g)].map((m) => m[0]).filter((h) => h.startsWith('<h1>') || h.includes('Lessons'));
    assert.deepEqual(await headings(), ['<h1>Lessons</h1>']);
    writeFileSync(join(ws, 'README.md'), '# Reading the fixture function\n\n## What this is for\nPredicting.\n');
    assert.deepEqual(await headings(), ['<h1>Reading the fixture function</h1>', '<h2>Lessons</h2>']);
    writeFileSync(join(ws, 'README.md'), '## What this is for\nPredicting.\n');
    assert.deepEqual(await headings(), ['<h1>Lessons</h1>']);
  } finally { server.close(); }
});

// Stage C, P14.
test('GET / shows a lesson\'s latest recorded attempt beside its link, and nothing beside a lesson with none', async () => {
  const ws = copyFixture();
  const { server, port } = await start(ws);
  try {
    const items = async () => Object.fromEntries([...(await req(port, { path: '/' })).text.matchAll(/<li><a href="\/lessons\/([^"]+)\.html">.*?<\/li>/g)].map((m) => [m[1], m[0].match(/<span class="lesson-latest">(.*?)<\/span>/)?.[1]]));
    const before = await items();
    assert.equal(before['0001-good'], 'latest: 2/3 on 2026-01-01');
    assert.equal(before['0003-review-good'], undefined);
    assert.equal((await json(port, JSON.stringify({ lesson: '0003-review-good', answers: [0, 1, 1] }), { 'Content-Type': 'application/json' })).status, 200);
    assert.equal((await items())['0003-review-good'], 'latest: 2/3 on 2026-10-26');
  } finally { server.close(); }
});

// Spec 49 D4: `teach serve --labs` prints the lab address once, after the serving line, and nowhere else.
test('teach serve --labs prints the lab address once, reusable; .teach-serve.json and pages never hold t; an invalid labs.json exits 2', async () => {
  const ws = copyFixture();
  const file = join(ws, '.teach-serve.json');
  const overrides = { RESEARCH_VAULT_PATH: fixtureVault() };
  const child = spawn(process.execPath, [BIN, 'teach', 'serve', '--labs', ws], { env: testEnv(overrides), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { stdout += c; if (stdout.split('\n').length > 2) resolve(); });
    child.on('exit', (code) => reject(new Error(`serve exited ${code} before serving`)));
  });
  try {
    const m = /^serving .+ at http:\/\/127\.0\.0\.1:(\d+)\/\nlabs: open http:\/\/127\.0\.0\.1:\1\/labs\/open\?t=([0-9a-f]{64})\n$/.exec(stdout);
    console.log(stdout.replace(/t=[0-9a-f]{64}/, 't=<64 hex>').trim());
    assert.ok(m, stdout);
    const [, port, t] = m;
    const saved = readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(saved), { port: Number(port), pid: child.pid });
    assert.ok(!saved.includes(t));
    for (const p of ['/', '/lessons/0001-good.html', '/lessons.json', '/progress']) assert.ok(!(await req(Number(port), { path: p })).text.includes(t), p);
    const first = await req(Number(port), { path: `/labs/open?t=${t}` });
    const second = await req(Number(port), { path: `/labs/open?t=${t}` });
    assert.deepEqual([first.status, second.status, second.headers['set-cookie']], [303, 303, first.headers['set-cookie']]);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  mkdirSync(join(ws, 'labs'));
  writeFileSync(join(ws, 'labs', 'labs.json'), '{"version": 2}');
  const bad = spawnSync(process.execPath, [BIN, 'teach', 'serve', '--labs', ws], { env: testEnv(overrides), encoding: 'utf8', timeout: 10000 });
  console.log(`invalid labs.json: exit ${bad.status} ${JSON.stringify(bad.stderr)}`);
  assert.deepEqual([bad.status, bad.stdout, bad.stderr], [2, '', 'teach serve: labs/labs.json is invalid; run teach lint\n']);
  assert.equal(existsSync(file), false);
});

// Start the CLI `teach serve` (no --labs) on `ws` and wait for its serving line; the port is the one it prints.
// The child is stopped when test `t` ends, whether it passed, failed or timed out.
async function serveCli(t, ws) {
  const child = spawn(process.execPath, [BIN, 'teach', 'serve', ws], {
    env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault() }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => stopCli(child));
  let stdout = '';
  child.stdout.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { stdout += c; if (stdout.includes('\n')) resolve(); });
    child.on('exit', (code) => reject(new Error(`serve exited ${code} before serving`)));
  });
  const m = /^serving .+ at http:\/\/127\.0\.0\.1:(\d+)\/\n$/.exec(stdout);
  assert.ok(m, stdout);
  return { child, port: Number(m[1]) };
}
const stopCli = async (child) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await once(child, 'exit');
};

test('teach serve quotes a multiline workspace path on its first stdout line', {
  skip: process.platform === 'win32' && 'Windows does not allow line breaks in filenames', timeout: 10000,
}, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-serve-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'course\nserving x');
  try { mkdirSync(ws); } catch (err) {
    if (!['EINVAL', 'ENOTSUP'].includes(err.code)) throw err;
    return t.skip(`filesystem refused the directory name (${err.code})`);
  }
  cpSync(FIX, ws, { recursive: true });
  const child = spawn(process.execPath, [BIN, 'teach', 'serve', ws], {
    env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault(join(root, 'vault')) }), stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const firstLine = new Promise((resolve) => {
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const lf = stdout.indexOf('\n');
      if (lf !== -1) resolve(stdout.slice(0, lf + 1));
    });
  });
  try {
    const line = await Promise.race([firstLine, closed.then(() => undefined)]);
    assert.notEqual(line, undefined, stderr || 'serve exited before printing a line');
    const prefix = `serving "${root}/course\\nserving x" [path escaped] at http://127.0.0.1:`;
    assert.match(line, new RegExp('^' + RegExp.escape(prefix) + '\\d+/\\n$'));
    child.kill('SIGTERM');
    const [code] = await closed;
    assert.equal(code, 0, stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed.catch(() => {});
  }
});

// 'connected', or the code of the error that refused the connection.
const connects = (host, port) => new Promise((resolve) => {
  const s = connect({ host, port });
  const done = (r) => { s.destroy(); resolve(r); };
  s.once('connect', () => done('connected'));
  s.once('error', (e) => done(e.code));
  s.setTimeout(2000, () => done('timeout'));
});

// SECURITY.md, Lesson server, "Loopback only": the CLI path binds 127.0.0.1, which the in-process tests above choose themselves.
// 127.0.0.2 is probed too, so a machine with loopback only still has an address to refuse: on Linux a 127.0.0.1
// listener refuses it and a 0.0.0.0 listener takes it; on macOS, where lo0 carries 127.0.0.1 alone, it times out.
test('the CLI teach serve takes a connection on 127.0.0.1 and none on 127.0.0.2, ::1 or this machine\'s other addresses', { timeout: 30000 }, async (t) => {
  const { port } = await serveCli(t, copyFixture());
  assert.equal(await connects('127.0.0.1', port), 'connected');
  const others = ['127.0.0.2', '::1', ...Object.values(networkInterfaces()).flat()
    .filter((a) => !a.internal && !a.address.toLowerCase().startsWith('fe80')).map((a) => a.address)];
  for (const host of others) {
    const r = await connects(host, port);
    console.log(`connect ${host}:${port} -> ${r}`);
    assert.notEqual(r, 'connected', host);
  }
});

// SECURITY.md, Lesson server, "Its other write": on SIGINT, not only SIGTERM, the state file is removed without --labs.
test('teach serve without --labs removes .teach-serve.json and exits 0 on SIGINT', { skip: process.platform === 'win32' && 'POSIX signals', timeout: 20000 }, async (t) => {
  const ws = copyFixture();
  const file = join(ws, '.teach-serve.json');
  const { child } = await serveCli(t, ws);
  assert.equal(existsSync(file), true);
  child.kill('SIGINT');
  const [code, signal] = await once(child, 'exit');
  console.log(`SIGINT: exit ${code} signal ${signal}; file present after exit: ${existsSync(file)}`);
  assert.deepEqual([code, signal, existsSync(file)], [0, null, false]);
});

// SECURITY.md, Lesson server, "Static reads from an allowlist": without --labs or --terminal, each listed route answers,
// and everything else is 404, labs/labs.json among them. Each request has a time limit of its own.
test('the route list without --labs or --terminal: each listed route answers as SECURITY.md says, and unlisted paths are 404', { timeout: 60000 }, async (t) => {
  const ws = copyFixture();
  mkdirSync(join(ws, 'brand'));
  writeFileSync(join(ws, 'brand', 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  mkdirSync(join(ws, 'labs'));
  writeFileSync(join(ws, 'labs', 'labs.json'), '{"version":1,"labs":{}}\n');
  const { server, port } = await start(ws);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (opts) => req(port, { ...opts, signal: AbortSignal.timeout(5000) });
  const post = (path, body) => send({ method: 'POST', path, body,
    headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' } });
  const html = 'text/html; charset=utf-8';
  const listed = [
    ['GET /', () => send({ path: '/' }), html],
    ['GET /lessons.json', () => send({ path: '/lessons.json' }), 'application/json'],
    ['GET /progress', () => send({ path: '/progress' }), html],
    ['GET /progress.json', () => send({ path: '/progress.json' }), 'application/json'],
    ['GET /lessons/0001-good.html', () => send({ path: '/lessons/0001-good.html' }), html],
    ['HEAD /lessons/0001-good.html', () => send({ method: 'HEAD', path: '/lessons/0001-good.html' }), html],
    ['GET /reference/good.html', () => send({ path: '/reference/good.html' }), html],
    ['GET /assets/fxctl.cast', () => send({ path: '/assets/fxctl.cast' })],
    ['GET /brand/mark.svg', () => send({ path: '/brand/mark.svg' })],
    ['GET /GLOSSARY.md', () => send({ path: '/GLOSSARY.md' }), 'text/markdown; charset=utf-8'],
    ['POST /attempt', () => post('/attempt', JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1] })), 'application/json'],
  ];
  for (const [label, run, type] of listed) {
    const r = await run();
    console.log(`${label} -> ${r.status} ${r.headers?.['content-type']}`);
    assert.equal(r.status, 200, label);
    if (type) assert.equal(r.headers['content-type'], type, label);
    if (type === 'application/json') JSON.parse(r.text);
  }
  const body = JSON.stringify({ lesson: '0003-review-good', answers: [0, 2, 1] });
  const unlisted = [
    ['GET /x', () => send({ path: '/x' })],
    ['GET /progress.jsonx', () => send({ path: '/progress.jsonx' })],
    ['GET /progress/', () => send({ path: '/progress/' })],
    ['GET /lessons.json/x', () => send({ path: '/lessons.json/x' })],
    ['GET /../MISSION.md', () => send({ path: '/../MISSION.md' })],
    ['GET /MISSION.md', () => send({ path: '/MISSION.md' })],
    ['GET /dividers/1.html', () => send({ path: '/dividers/1.html' })],
    ['GET /labs/labs.json', () => send({ path: '/labs/labs.json' })],
    ['GET /labs/open', () => send({ path: `/labs/open?t=${'0'.repeat(64)}` })],
    ['GET /term/stream', () => send({ path: '/term/stream?lesson=0001-good' })],
    ['GET /terminal/terminal.mjs', () => send({ path: '/terminal/terminal.mjs' })],
    ['POST /progress', () => post('/progress', body)],
    ['POST /progress.json', () => post('/progress.json', body)],
    ['POST /', () => post('/', body)],
    ['POST /lab/run', () => post('/lab/run', '{"lab":"demo"}')],
    ['POST /term/input', () => post('/term/input?lesson=0001-good', '{"data":"x"}')],
  ];
  const before = attempts(ws);
  for (const [label, run] of unlisted) {
    const r = await run();
    console.log(`${label} -> ${r.status}`);
    assert.equal(r.status, 404, label);
  }
  assert.equal(attempts(ws), before, 'no unlisted route wrote an attempt');
});

test('S-18: GET /progress puts no markup from an attempt file\'s wrong list on the page', { timeout: 20000 }, async () => {
  const ws = copyFixture();
  writeFileSync(join(ws, 'attempts', 'a-20260102-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: ["<b id=s18>"]\nrecords: []\n---\n');
  const { server, port } = await start(ws);
  try {
    const r = await req(port, { path: '/progress', signal: AbortSignal.timeout(5000) });
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes('<b id=s18'), 'the value is not markup on the page');
    // The fixture's own attempt is still the one attempt shown, and the page ends whole.
    assert.ok(r.text.includes('<td><a href="/lessons/0001-good.html">What fx returns</a></td><td>1</td><td><b>2/3</b> <small>2026-01-01</small></td>'));
    assert.ok(r.text.includes('<li><small>2026-01-01</small> <a href="/lessons/0001-good.html">What fx returns</a>: <b>2/3</b> <small>(missed item 2)</small></li></ol></section>\n</body></html>\n'));
    assert.ok(r.text.includes('<p>1 attempt; '));
  } finally {
    server.close();
  }
});

import { PassThrough } from 'node:stream';
function statePage(ws) {
  mkdirSync(join(ws, 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'lessons', '0001-state.html'), '<body data-lesson-format="2"><section data-segment id="s-one"><div data-block="quiz"><script type="application/json" data-quiz>{"items":[{"id":"q-one","role":"final","q":"One?","options":["a","b","c"],"correct":0,"why":["yes","no","no"]}]}</script></div></section></body>');
}
// Dispatch through the real HTTP callback without binding a port; transport is covered below.
function stateDispatch(ws) {
  const { server } = createServer(ws, { schema: SCHEMA });
  server.address = () => ({ port: 12345 });
  return (method, path, payload, headers = {}) => new Promise(resolve => {
    const incoming = new PassThrough(); incoming.method = method; incoming.url = path;
    incoming.headers = { host: '127.0.0.1:12345', origin: 'http://127.0.0.1:12345', 'content-type': 'application/json', ...headers };
    const response = { on() {}, headers: {}, setHeader(name, value) { this.headers[name] = value; }, writeHead(status, headers) { this.status = status; this.headers = { ...this.headers, ...headers }; }, end(body) { resolve({ status: this.status, headers: this.headers, text: String(body ?? '') }); } };
    server.emit('request', incoming, response); incoming.end(payload === undefined ? '' : JSON.stringify(payload));
  });
}
function stateServerWorkspace(t) {
  const ws = mkdtempSync(join(tmpdir(), 'rv-state-server-')); t.after(() => rmSync(ws, { recursive: true, force: true })); statePage(ws); return ws;
}
test('lesson-state routes serialize concurrent operations and return current state on conflict', { timeout: 5000 }, async t => {
  const ws = stateServerWorkspace(t), dispatch = stateDispatch(ws);
  const loaded = await dispatch('GET', '/lesson-state?lesson=0001-state');
  assert.equal(loaded.status, 200); const state = JSON.parse(loaded.text);
  const body = { lesson: '0001-state', revision: state.revision, contentRevision: state.contentRevision, operation: { kind: 'questions', id: 'q-one', entry: { state: 'answered', answer: 0 } } };
  const replies = await Promise.all([dispatch('POST', '/lesson-state', body), dispatch('POST', '/lesson-state', body)]);
  assert.deepEqual(replies.map(reply => reply.status), [200, 409]);
  assert.deepEqual(JSON.parse(replies[1].text), JSON.parse(replies[0].text));
});
function stateServerBytes(ws) {
  return readdirSync(ws, { recursive: true }).sort().map(name => {
    try { return [name, readFileSync(join(ws, name)).toString('hex')]; } catch (error) { if (error.code === 'EISDIR') return [name, 'directory']; throw error; }
  });
}
async function savedServerState(t) {
  const ws = stateServerWorkspace(t), dispatch = stateDispatch(ws);
  const loaded = await dispatch('GET', '/lesson-state?lesson=0001-state'); assert.equal(loaded.status, 200);
  const state = JSON.parse(loaded.text);
  const body = { lesson: '0001-state', revision: state.revision, contentRevision: state.contentRevision, operation: { kind: 'questions', id: 'q-one', entry: { state: 'skipped' } } };
  assert.equal((await dispatch('POST', '/lesson-state', body)).status, 200);
  return { ws, dispatch, body: { ...body, revision: 1 } };
}
test('lesson-state rejects a foreign origin without changing workspace bytes', { timeout: 5000 }, async t => {
  const { ws, dispatch, body } = await savedServerState(t), before = stateServerBytes(ws);
  assert.equal((await dispatch('POST', '/lesson-state', body, { origin: 'http://elsewhere' })).status, 403);
  assert.deepEqual(stateServerBytes(ws), before);
});
test('lesson-state rejects an unknown question id without changing workspace bytes', { timeout: 5000 }, async t => {
  const { ws, dispatch, body } = await savedServerState(t), before = stateServerBytes(ws);
  assert.equal((await dispatch('POST', '/lesson-state', { ...body, operation: { ...body.operation, id: 'missing' } })).status, 400);
  assert.deepEqual(stateServerBytes(ws), before);
});
test('lesson-state returns 500 for unreadable JSON and preserves stored bytes', { timeout: 5000 }, async t => {
  const { ws, dispatch, body } = await savedServerState(t);
  writeFileSync(join(ws, '.teach-state', 'lessons', '0001-state.json'), '{bad');
  const before = stateServerBytes(ws);
  assert.equal((await dispatch('GET', '/lesson-state?lesson=0001-state')).status, 500);
  assert.equal((await dispatch('POST', '/lesson-state', body)).status, 500);
  assert.deepEqual(stateServerBytes(ws), before);
});
test('lesson-state reload on a restarted server at another port restores answers', { timeout: 5000 }, async t => {
  const ws = stateServerWorkspace(t);
  const first = await start(ws); t.after(() => first.server.close());
  const loaded = await req(first.port, { path: '/lesson-state?lesson=0001-state' }); assert.equal(loaded.status, 200);
  const state = JSON.parse(loaded.text);
  const body = { lesson: '0001-state', revision: state.revision, contentRevision: state.contentRevision, operation: { kind: 'questions', id: 'q-one', entry: { state: 'answered', answer: 0 } } };
  const saved = await req(first.port, { method: 'POST', path: '/lesson-state', headers: { Origin: `http://127.0.0.1:${first.port}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(saved.status, 200);
  // Start the replacement before closing the first to guarantee a distinct address.
  const second = await start(ws); t.after(() => second.server.close()); first.server.close();
  assert.notEqual(first.port, second.port);
  const resumed = await req(second.port, { path: '/lesson-state?lesson=0001-state' });
  assert.deepEqual(JSON.parse(resumed.text), JSON.parse(saved.text));
});

test('lesson-state reads forbid caching so a reload obtains current workspace state', { timeout: 5000 }, async t => {
  const dispatch = stateDispatch(stateServerWorkspace(t));
  const reply = await dispatch('GET', '/lesson-state?lesson=0001-state');
  assert.equal(reply.status, 200); assert.equal(reply.headers['Cache-Control'], 'no-store');
});

test('lesson-state failures screen system errors and malformed linked definitions without changing bytes', { timeout: 5000 }, async t => {
  const { ws, dispatch, body } = await savedServerState(t);
  const page = join(ws, 'lessons', '0001-state.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('<div data-block', '<li data-step id="st-run" data-check="result">Run</li><div data-block'));
  const evidence = join(ws, 'evidence', '0001'); mkdirSync(evidence, { recursive: true });
  for (const definition of ['{"requirements":[{"id":"result"}]}', '{bad']) {
    writeFileSync(join(evidence, 'requirements.json'), definition);
    const before = stateServerBytes(ws);
    for (const method of ['GET', 'POST']) {
      const reply = await dispatch(method, method === 'GET' ? '/lesson-state?lesson=0001-state' : '/lesson-state', method === 'POST' ? body : undefined);
      assert.equal(reply.status, 500);
      assert.equal(reply.text.includes(ws), false);
      assert.doesNotMatch(reply.text, /ENOENT|no such file|SyntaxError|JSON at position/);
      assert.equal(reply.text, '.teach-state/: cannot read or write lesson state\n');
    }
    assert.deepEqual(stateServerBytes(ws), before);
  }
});

test('attempt failures screen lesson read errors without writing', { timeout: 5000 }, async t => {
  const ws = stateServerWorkspace(t), dispatch = stateDispatch(ws);
  const page = join(ws, 'lessons', '0001-state.html');
  rmSync(page); mkdirSync(page);
  const before = stateServerBytes(ws);
  const reply = await dispatch('POST', '/attempt', { lesson: '0001-state', answers: {} });
  assert.equal(reply.status, 500);
  assert.equal(reply.text.includes(ws), false);
  assert.equal(reply.text, 'attempts/: cannot read lesson or write attempt\n');
  assert.deepEqual(stateServerBytes(ws), before);
});

test('markdownHtml renders command fence metadata as escaped linked command and result elements', () => {
  assert.equal(markdownHtml('```sh command=readme-run\nfxctl <input>\n```\n```text expect=readme-run\nNo output.\n```'),
    '<pre><code id="readme-run" data-command aria-describedby="expect-readme-run">fxctl &lt;input&gt;</code></pre>\n<pre id="expect-readme-run" data-expect="readme-run">No output.</pre>');
  assert.equal(markdownHtml('```sh command=blank incomplete\ntool ____\n```\n```text expect=blank\nOne object.\n```\n```js code\n<a>\n```\n```text output\n$ transcript\n```'),
    '<pre><code id="blank" data-command="incomplete" aria-describedby="expect-blank">tool ____</code></pre>\n<pre id="expect-blank" data-expect="blank">One object.</pre>\n<pre data-code><code>&lt;a&gt;</code></pre>\n<pre data-output><code>$ transcript</code></pre>');
});


test('lesson-state stores a navigated segment and returns it from a fresh server', { timeout: 5000 }, async t => {
  const ws = stateServerWorkspace(t);
  const page = join(ws, 'lessons/0001-state.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('</body>', '<section data-segment id="s-two"></section></body>'));
  const dispatch = stateDispatch(ws);
  let state = JSON.parse((await dispatch('GET', '/lesson-state?lesson=0001-state')).text);
  for (const segment of ['s-two', 's-one', 's-two']) {
    const reply = await dispatch('POST', '/lesson-state', { lesson: '0001-state', revision: state.revision,
      contentRevision: state.contentRevision, operation: { kind: 'position', id: null, entry: { segment } } });
    assert.equal(reply.status, 200);
    state = JSON.parse(reply.text);
    assert.deepEqual(state.position, { segment });
    const stored = JSON.parse(readFileSync(join(ws, '.teach-state/lessons/0001-state.json'), 'utf8'));
    assert.deepEqual(stored.position, { segment });
    const reloaded = await stateDispatch(ws)('GET', '/lesson-state?lesson=0001-state');
    assert.equal(reloaded.status, 200);
    assert.deepEqual(JSON.parse(reloaded.text).position, { segment });
  }
});

// `teach serve`: course routes and the loopback boundary. Attempt import still has its own CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request } from 'node:http';
import { connect } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fixtureVault, testEnv, vaultSnapshot } from './helpers.mjs';
import { importAttempts } from '../bin/lib/teach.ts';
import { resultsFile } from '../skills/research-teach/assets/quiz.js';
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

// Start the CLI `teach serve` (no --labs) on `ws` and wait for its serving line; the port is the one it prints.
// The child is stopped when test `t` ends, whether it passed, failed or timed out.
async function serveCli(t, ws) {
  const child = spawn(process.execPath, [BIN, 'teach', 'serve', ws], {
    env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault() }), stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, killSignal: 'SIGKILL',
  });
  t.after(() => stopCli(child));
  let stdout = '', stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { stdout += c; if (stdout.includes('\n')) resolve(); });
    child.on('exit', (code) => reject(new Error(`serve exited ${code} before serving`)));
  });
  const m = /^serving .+ at http:\/\/127\.0\.0\.1:(\d+)\/\n$/.exec(stdout);
  assert.ok(m, stdout);
  return { child, port: Number(m[1]), streams: () => ({ stdout, stderr }) };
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


// A course of one course page, an asset and a glossary. Every refused path below exists on disk, so a 404 means refused.
function shortCourse(t) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-serve-')));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  for (const folder of ['short', 'assets', 'lessons', 'drafts', 'reference', 'brand', 'labs', 'learning-records']) mkdirSync(join(ws, folder));
  writeFileSync(join(ws, 'MISSION.md'), '# Mission: x\n');
  writeFileSync(join(ws, 'GLOSSARY.md'), '# Glossary\n');
  writeFileSync(join(ws, 'NOTES.md'), 'private\n');
  writeFileSync(join(ws, '.teach-serve.json'), '{"port":1,"pid":1}\n');
  writeFileSync(join(ws, 'short', 'index.html'), '<!DOCTYPE html><title>Course</title>');
  writeFileSync(join(ws, 'assets', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  for (const file of ['lessons/0001-old.html', 'drafts/0002-old.html', 'reference/old.html', 'brand/mark.svg', 'labs/labs.json', 'learning-records/0001-r.md']) writeFileSync(join(ws, file), 'private\n');
  return ws;
}
async function served(t, ws) {
  const { port } = await serveCli(t, ws);
  return (options) => req(port, { ...options, signal: AbortSignal.timeout(5000) });
}

test('teach serve answers each route that SECURITY.md lists', { timeout: 10000 }, async (t) => {
  const send = await served(t, shortCourse(t));
  for (const [path, type] of [['/short/index.html', 'text/html; charset=utf-8'], ['/assets/a.svg', 'image/svg+xml'], ['/GLOSSARY.md', 'text/markdown; charset=utf-8']]) {
    const { status, headers } = await send({ path });
    assert.deepEqual([status, headers['content-type'], headers['x-content-type-options']], [200, type, 'nosniff'], path);
  }
});

test('teach serve sends no page of the removed long format and no other file of the workspace', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  const send = await served(t, ws);
  const before = vaultSnapshot(ws);
  for (const path of ['/lessons/0001-old.html', '/drafts/0002-old.html', '/reference/old.html', '/brand/mark.svg', '/labs/labs.json', '/NOTES.md', '/MISSION.md', '/learning-records/0001-r.md', '/.teach-serve.json',
    '/assets/../MISSION.md', '/assets/%2e%2e/MISSION.md', '/assets/..%2fMISSION.md', '/assets', '/assets/a.svg%00.png', '/progress', '/lessons.json', '/labs/open']) {
    assert.deepEqual(await send({ path }).then(({ status, text }) => [status, text]), [404, 'not found\n'], path);
  }
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach serve names the next command at / while there is no course page', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  rmSync(join(ws, 'short', 'index.html'));
  const { status, text } = await (await served(t, ws))({ path: '/' });
  assert.deepEqual([status, text], [404, 'no course page; run teach course <workspace>\n']);
});

test('teach serve refuses every method but GET and HEAD and writes nothing', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  const { port } = await serveCli(t, ws);
  const send = (options) => req(port, { ...options, signal: AbortSignal.timeout(5000) });
  const before = vaultSnapshot(ws);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'TRACE']) {
    const response = await send({ method, path: '/attempt', body: '{}' });
    assert.deepEqual([response.status, response.text], [405, 'method not allowed\n'], method);
  }
  const response = await new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(5000, () => socket.destroy(new Error('CONNECT response timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    let text = '';
    socket.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
    socket.on('end', () => resolve(text));
  });
  assert.match(response, /^HTTP\/1\.1 405 /);
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach serve refuses a request without the exact Host', { timeout: 10000 }, async (t) => {
  const { port } = await serveCli(t, shortCourse(t));
  for (const host of [`localhost:${port}`, 'evil.example', '127.0.0.1', `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.evil`, undefined]) {
    const { status, text } = await req(port, { path: '/short/index.html', headers: { Host: host }, signal: AbortSignal.timeout(5000) });
    assert.deepEqual([status, text], [403, 'forbidden\n'], String(host));
  }
});


test('teach serve sends raw HTML from assets/', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  const html = '<html><body><p>Asset</p></body></html>\n';
  writeFileSync(join(ws, 'assets', 'plain.html'), html);
  const result = await (await served(t, ws))({ path: '/assets/plain.html' });
  assert.deepEqual([result.status, result.text], [200, html]);
});

test('teach serve HEAD sends headers with an empty body', { timeout: 10000 }, async (t) => {
  const { port } = await serveCli(t, shortCourse(t));
  const { status, text, headers } = await req(port, { method: 'HEAD', path: '/assets/a.svg', signal: AbortSignal.timeout(5000) });
  assert.deepEqual([status, text, headers['content-type']], [200, '', 'image/svg+xml']);
});

test('teach serve checks the exact Host before refusing POST', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  const { port } = await serveCli(t, ws);
  const before = vaultSnapshot(ws);
  const { status, text } = await req(port, {
    method: 'POST', path: '/attempt', headers: { Host: 'foreign.example' }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.deepEqual([status, text], [403, 'forbidden\n']);
  assert.deepEqual(vaultSnapshot(ws), before);
});

const NOTICE = 'the long lesson format was removed: teach no longer checks, serves or exports these pages. Move pages that a learning record names to parked/ under the same file name; you can delete the others\n';

test('teach serve sends the long lesson notice once per folder to stderr in old and mixed workspaces', { timeout: 20000 }, async (t) => {
  for (const course of [false, true]) {
    const ws = shortCourse(t);
    if (!course) rmSync(join(ws, 'short', 'index.html'));
    const { child, port, streams } = await serveCli(t, ws);
    await stopCli(child);
    assert.deepEqual(streams(), { stdout: `serving ${ws} at http://127.0.0.1:${port}/\n`, stderr: NOTICE.repeat(2) });
  }
});

test('teach serve leaves out recordings and retired assets and still sends the course picture', { timeout: 10000 }, async (t) => {
  const ws = shortCourse(t);
  const retired = ['sample.CAST', 'asciinema-player.min.js', 'Asciinema-player.css', 'Quiz.js', 'lesson.css', 'reading.html'];
  for (const name of retired) writeFileSync(join(ws, 'assets', name), 'retired bytes');
  const pic = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  writeFileSync(join(ws, 'assets', 'pic.svg'), pic);
  const send = await served(t, ws);
  for (const name of retired) {
    const { status, text } = await send({ path: '/assets/' + name });
    assert.deepEqual([status, text], [404, 'not found\n'], name);
  }
  const { status, text } = await send({ path: '/assets/pic.svg' });
  assert.deepEqual([status, text], [200, pic]);
});

test('teach serve takes the mixed workspace root to the course page', { timeout: 10000 }, async (t) => {
  const send = await served(t, shortCourse(t));
  const { status, headers, text } = await send({ path: '/' });
  assert.deepEqual([status, headers.location, text], [303, '/short/index.html', '']);
});

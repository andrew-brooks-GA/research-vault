import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, chmodSync, cpSync, writeFileSync, existsSync, readFileSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, statSync } from 'node:fs';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { embedTexts, cosine, readIndex, INDEX } from '../bin/lib/embed.ts';
import { EMBEDDING_INDEX_INVALID, EMBEDDING_MAX_BYTES, EMBEDDING_TIMEOUT_MS } from '../bin/lib/embed.ts';
import { embeddingDestination, embeddingGate } from '../bin/lib/embed.ts';
import { run as embedRun } from '../bin/commands/embed.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { applyVerification } from '../bin/commands/verify.ts';
import { REPO_ROOT, testEnv, tmpVault, put } from './helpers.mjs';
import { VAULT_PATH_OUTSIDE } from '../bin/lib/containment.ts';

export const LOOPBACK_ENDPOINT = 'http://127.0.0.1:1/v1/embeddings';
export const HTTPS_ENDPOINT = 'https://embed.example.test/';

export function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-embed-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  return dir;
}

// A bound scratch repo: its .research-vault.json carries the vault path and the embedding block.
export function boundRepo(vault, embedding = { url: LOOPBACK_ENDPOINT, model: 'fake' }) {
  const repo = mkdtempSync(join(tmpdir(), 'rv-embed-repo-'));
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault, embedding }), 'utf8');
  return repo;
}

// The fake endpoint: a vector of counts over a fixed vocabulary, so the ranking is predictable.
export const VOCAB = ['zig', 'kubernetes', 'scheduler'];
export const vec = (t) => VOCAB.map(w => (t.toLowerCase().match(new RegExp(w, 'g')) || []).length);
export function fakeFetch(calls = [], shape = 'data') {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: init.method, headers: init.headers, body });
    const vectors = body.input.map(vec);
    return new Response(JSON.stringify(shape === 'data' ? { data: vectors.map(embedding => ({ embedding })) } : { embeddings: vectors }), { status: 200 });
  };
}

function withNetwork(fn) {
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  return fn().finally(() => { if (saved === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK; else process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved; });
}

test('embed refuses an index file linked outside an ordinary index folder', async (t) => {
  embeddingEnv(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-embed-link-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), vault, { recursive: true });
  const outside = join(root, 'outside');
  mkdirSync(outside);
  mkdirSync(join(vault, '_index'));
  const other = join(outside, 'index.jsonl');
  const bytes = Buffer.from('outside index fixture\r\n');
  writeFileSync(other, bytes);
  try {
    symlinkSync(other, join(vault, INDEX), 'file');
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`File symlink unavailable (${err.code})`);
    return;
  }
  const names = readdirSync(outside).sort();
  const cwd = boundRepo(vault);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const calls = [];
  try {
    await assert.rejects(recordEmbeddingRun(embedRun, { vault, cwd, fetch: fakeFetch(calls) }), { code: VAULT_PATH_OUTSIDE });
    assert.ok(calls.length > 0, 'the injected endpoint supplied the vectors');
  } finally {
    assert.deepEqual(readdirSync(outside).sort(), names, 'outside folder names are unchanged');
    assert.deepEqual(readFileSync(other), bytes, 'outside index bytes are unchanged');
  }
});

export function embeddingEnv(t, approved = LOOPBACK_ENDPOINT, key) {
  for (const [name, value] of Object.entries({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: approved, RESEARCH_VAULT_EMBED_KEY: key })) {
    const saved = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  }
}

// Record the stderr already written when each injected request starts.
export async function recordEmbeddingRun(run, { fetch = fakeFetch(), ...args }) {
  const so = process.stdout.write, se = process.stderr.write;
  const calls = [];
  let stdout = '', stderr = '';
  process.stdout.write = (s) => { stdout += s; return true; };
  process.stderr.write = (s) => { stderr += s; return true; };
  try {
    const status = await run({ 'ack-data-egress': true, ...args, fetch: (url, init) => {
      calls.push({ url, init, stderr });
      return fetch(url, init);
    } });
    return { status, stdout, stderr, calls };
  } finally { process.stdout.write = so; process.stderr.write = se; }
}

test('embed sends only public windows when private evidence forms a chain', async t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const cwd = boundRepo(vault, { url: LOOPBACK_ENDPOINT, model: 'fake' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  embeddingEnv(t);
  const source = put(vault, 'source', '2026-01-01-item', { private: true, source_url: 'https://example.test/item' }, 'Item text');
  const note = put(vault, 'note', '2026-01-01-note', { sources: [source], summary: 'Private summary' }, 'Note body');
  put(vault, 'question', '2026-01-01-answer', { contributing: [note], state: 'answered', answer_summary: 'Private summary' });
  put(vault, 'note', '2026-01-01-public', { related: [source] }, 'Public body');
  const masked = await recordEmbeddingRun(embedRun, { cwd, vault });
  assert.equal(masked.status, 0, masked.stderr);
  assert.deepEqual(masked.calls.map(({ init }) => JSON.parse(init.body).input), [['Public body']]);
  assert.match(masked.stderr, /embed: skipped 3 private entries/);
  const included = await recordEmbeddingRun(embedRun, { cwd, vault, 'include-private': true });
  assert.equal(included.status, 0, included.stderr);
  assert.deepEqual(included.calls.map(({ init }) => JSON.parse(init.body).input), [['Private summary', 'Item text', 'Note body', 'Public body']]);
});

test('embedTexts posts { input, model } as JSON, adds the bearer key only when set, reads both response shapes, and throws on a bad status or count (spec 34 D2)', async (t) => {
  const cfg = { url: 'https://h/e', model: 'm' };
  embeddingEnv(t, cfg.url);
  const calls = [];
  const v = await embedTexts(cfg, ['zig zig', 'kubernetes'], { fetch: fakeFetch(calls) });
  assert.deepEqual(v, [[2, 0, 0], [0, 1, 0]]);
  assert.deepEqual(calls[0], { url: cfg.url, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { input: ['zig zig', 'kubernetes'], model: 'm' } });
  process.env.RESEARCH_VAULT_EMBED_KEY = 'k';
  await embedTexts(cfg, ['x'], { fetch: fakeFetch(calls) });
  assert.equal(calls[1].headers.Authorization, 'Bearer k');
  assert.deepEqual(await embedTexts(cfg, ['scheduler'], { fetch: fakeFetch([], 'embeddings') }), [[0, 0, 1]]);
  await assert.rejects(embedTexts(cfg, ['x'], { fetch: async () => ({ ok: false, status: 500 }) }), /embedding endpoint 500/);
  await assert.rejects(embedTexts(cfg, ['x', 'y'], { fetch: async () => new Response(JSON.stringify({ data: [{ embedding: [1] }] }), { status: 200 }) }), /1 vectors for 2 texts/);
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});

test('embed writes the index (a header, one row per window, superseded entries left out) and refuses without the block, the variable or the ack (spec 34 D2)', async (t) => {
  embeddingEnv(t);
  const dir = freshVault();
  captureEntry(dir, { type: 'note', title: 'Zig writer', sources: ['2026-01-01-a'], summary: 'zig', body: 'zig zig zig' });
  const gone = captureEntry(dir, { type: 'note', title: 'Old zig', sources: ['2026-01-01-a'], summary: 'zig', body: 'zig' });
  applyVerification(dir, { id: gone.id, method: 'cross-referenced', result: 'outdated', supersededBy: '2026-01-01-a', pluginRoot: REPO_ROOT });
  const repo = boundRepo(dir);
  const orig = process.stdout.write.bind(process.stdout), origErr = process.stderr.write.bind(process.stderr);
  const errs = [];
  process.stdout.write = () => true; process.stderr.write = (s) => { errs.push(s); return true; };
  try {
    delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
    assert.equal(await embedRun({ vault: dir, cwd: repo, 'ack-data-egress': true, fetch: fakeFetch() }), 1);
    assert.match(errs.at(-1), /RESEARCH_VAULT_ALLOW_NETWORK/);
    await withNetwork(async () => {
      assert.equal(await embedRun({ vault: dir, cwd: repo, fetch: fakeFetch() }), 1);
      assert.match(errs.at(-1), /--ack-data-egress/);
      assert.ok(!existsSync(join(dir, INDEX)));
      assert.equal(await embedRun({ vault: dir, cwd: mkdtempSync(join(tmpdir(), 'rv-unbound-')), 'ack-data-egress': true, fetch: fakeFetch() }), 1);
      assert.match(errs.at(-1), /no embedding endpoint/);
      const calls = [];
      assert.equal(await embedRun({ vault: dir, cwd: repo, 'ack-data-egress': true, fetch: fakeFetch(calls) }), 0);
      assert.ok(calls.length >= 1);
    });
  } finally { process.stdout.write = orig; process.stderr.write = origErr; }
  const index = readIndex(dir);
  assert.deepEqual(Object.keys(index.header), ['url', 'model', 'dimensions', 'chunk', 'overlap', 'built']);
  assert.equal(index.header.dimensions, 3);
  assert.ok(index.rows.length > 0);
  assert.ok(index.rows.every(r => typeof r.id === 'string' && 'index' in r.chunk && typeof r.text === 'string' && r.vector.length === 3));
  assert.ok(!index.rows.some(r => r.id === gone.id), 'the superseded entry is not indexed');
  assert.equal(readIndex(freshVault()), null);
});

export const unapprovedUrls = [
  ['unset', undefined], ['empty', ''], ['invalid', 'not a URL'],
  ['different host', 'https://other.example.test/'], ['different path', `${HTTPS_ENDPOINT}other`],
  ['different query', `${HTTPS_ENDPOINT}?different=1`], ['different port', 'https://embed.example.test:8443/'],
];

export function assertEmbeddingRefusal(result, name, reason) {
  assert.equal(result.stderr, `${name} refused: ${reason}\n`);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.calls, []);
}

test('embed refuses an unset, empty, invalid or different approved URL', async (t) => {
  embeddingEnv(t);
  const vault = freshVault();
  const cwd = boundRepo(vault, { url: HTTPS_ENDPOINT });
  for (const [label, url] of unapprovedUrls) await t.test(label, async () => {
    if (url === undefined) delete process.env.RESEARCH_VAULT_EMBED_URL;
    else process.env.RESEARCH_VAULT_EMBED_URL = url;
    assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, { vault, cwd }), 'embed', `set RESEARCH_VAULT_EMBED_URL to ${HTTPS_ENDPOINT} to allow this embedding endpoint`);
    assert.equal(existsSync(join(vault, INDEX)), false);
  });
});

test('embed sends to the approved HTTPS or loopback HTTP URL and shows the counts before fetching', async (t) => {
  embeddingEnv(t, LOOPBACK_ENDPOINT, 'test-key');
  for (const address of ['HTTPS://EMBED.EXAMPLE.TEST:443', 'http://127.0.0.1:1/', 'http://127.2.3.4:1/', 'http://localhost:1/', 'http://[::1]:1/']) {
    const url = new URL(address).href;
    process.env.RESEARCH_VAULT_EMBED_URL = url;
    const vault = freshVault();
    const result = await recordEmbeddingRun(embedRun, { vault, cwd: boundRepo(vault, { url: address }) });
    assert.equal(result.status, 0, result.stderr);
    const { rows } = readIndex(vault);
    const counts = `${rows.length} windows of ${new Set(rows.map(r => r.id)).size} entries`;
    assert.equal(result.stdout, `embedded ${counts} into ${INDEX}\n`);
    assert.equal(result.stderr, `embed: sending ${counts} to ${url}\n`);
    assert.ok(result.calls.length > 0);
    for (const call of result.calls) {
      assert.equal(call.url, url);
      assert.equal(call.init.headers.Authorization, 'Bearer test-key');
      assert.equal(call.stderr, result.stderr);
    }
  }
});

export const refusedEndpoints = [
  ['http://127.0.0.1.example.test/', 'embedding endpoint http://127.0.0.1.example.test/ must use HTTPS or loopback HTTP'],
  ...['localhost.', 'foo.localhost', '0.0.0.0', '128.0.0.1', '[::ffff:127.0.0.1]'].map(host => {
    const url = `http://${host}/`;
    return [url, `embedding endpoint ${new URL(url).href} must use HTTPS or loopback HTTP`];
  }),
  ['https://user:fixture-password@embed.example.test/', `embedding endpoint ${HTTPS_ENDPOINT} must not contain user-info`],
  ['https://@embed.example.test/', `embedding endpoint ${HTTPS_ENDPOINT} must not contain user-info`],
];

test('embed refuses non-loopback HTTP and URLs with user-info, including in direct calls', async (t) => {
  embeddingEnv(t);
  for (const [url, reason] of refusedEndpoints) {
    process.env.RESEARCH_VAULT_EMBED_URL = url;
    const vault = freshVault();
    assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, { vault, cwd: boundRepo(vault, { url }) }), 'embed', reason);
    const calls = [];
    await assert.rejects(embedTexts({ url }, ['zig'], { fetch: fakeFetch(calls) }), { message: reason });
    assert.deepEqual(calls, []);
    assert.equal(existsSync(join(vault, INDEX)), false);
  }
});

test('embeddingDestination accepts long runs of URL controls within two seconds each', { timeout: 10_000 }, async (t) => {
  const url = 'https://example.com/';
  const controlCount = 200_000;
  const cases = [['tabs', '\t'], ['CRs', '\r'], ['LFs', '\n'], ['mixed controls', '\t\r\n']];
  const addresses = cases.map(([, pattern]) => {
    const controls = pattern.repeat(Math.ceil(controlCount / pattern.length)).slice(0, controlCount);
    return 'https:' + controls + 'example.com/';
  });

  // Keep the test timeout responsive even if the synchronous destination check stalls.
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { embeddingDestination } = await import(workerData.moduleUrl);
    parentPort.postMessage(workerData.addresses.map(address => {
      const start = performance.now();
      const result = embeddingDestination(address);
      return { result, elapsed: performance.now() - start };
    }));
  `;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
    workerData: { moduleUrl: new URL('../bin/lib/embed.ts', import.meta.url).href, addresses },
    env: { ...process.env, RESEARCH_VAULT_EMBED_URL: url },
  });
  t.after(() => worker.terminate());
  const [results] = await once(worker, 'message', { signal: t.signal });
  for (const [i, [label]] of cases.entries()) {
    const { result, elapsed } = results[i];
    assert.deepEqual(result, { display: url, url }, label);
    assert.ok(elapsed < 2_000, label + ' took ' + Math.round(elapsed) + ' ms');
  }
});

test('embeddingDestination preserves user-info refusals and accepted URLs at authority boundaries', async (t) => {
  const saved = process.env.RESEARCH_VAULT_EMBED_URL;
  t.after(() => { if (saved === undefined) delete process.env.RESEARCH_VAULT_EMBED_URL; else process.env.RESEARCH_VAULT_EMBED_URL = saved; });
  const refused = { display: 'https://host/', refusal: 'embedding endpoint https://host/ must not contain user-info' };
  const cases = [
    ['accepts plain HTTPS', 'https://host/', 'https://host/'],
    ['refuses a username', 'https://user@host/', refused],
    ['refuses a username and password', 'https://user:pass@host/', refused],
    ['refuses empty user-info', 'https://@host/', refused],
    ['refuses empty user-info after a backslash', 'https:\\@host/', refused],
    ['refuses empty user-info with tabs among the slashes', 'https:\t//\t@host/', refused],
    ['refuses empty user-info with CR and LF between slashes', 'https:/\r\n/@host/', refused],
    ['accepts an at sign in the path', 'https://host/path@x', 'https://host/path@x'],
    ['accepts a colon and an at sign in the path', 'https://host/a:@b', 'https://host/a:@b'],
    ['accepts an at sign in the query', 'https://host?q=@', 'https://host/?q=@'],
    ['accepts an at sign in the fragment', 'https://host#@', 'https://host/#@'],
    ['accepts an at sign after a backslash', 'https://host\\@x', 'https://host/@x'],
    ['refuses empty user-info without slashes', 'https:@host/', refused],
    ['accepts and normalizes a tab in the host', 'https://ho\tst/', 'https://host/'],
    ['refuses empty user-info with a password separator followed by a tab', 'https://:\t@host/', refused],
  ];
  for (const [label, address, expected] of cases) await t.test(label, () => {
    process.env.RESEARCH_VAULT_EMBED_URL = address;
    assert.deepEqual(embeddingDestination(address), typeof expected === 'string' ? { display: expected, url: expected } : expected);
  });
});

test('embedTexts refuses a URL without matching approval before serialising the payload', async (t) => {
  embeddingEnv(t, 'https://other.example.test/');
  const calls = [];
  const texts = ['zig'];
  texts.toJSON = () => { assert.fail('the payload was serialised'); };
  await assert.rejects(embedTexts({ url: HTTPS_ENDPOINT }, texts, { fetch: fakeFetch(calls) }), /set RESEARCH_VAULT_EMBED_URL/);
  assert.deepEqual(calls, []);
});

test('embed keeps its first two opt-in refusals in order and omits URL credentials', async (t) => {
  embeddingEnv(t, '');
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  const vault = freshVault();
  const cwd = boundRepo(vault, { url: 'https://user:fixture-password@embed.example.test/' });
  const args = { vault, cwd, 'ack-data-egress': false };
  assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, args), 'embed', `set RESEARCH_VAULT_ALLOW_NETWORK=1 to send text to ${HTTPS_ENDPOINT}`);
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, args), 'embed', `--ack-data-egress is required (the text leaves this process for ${HTTPS_ENDPOINT})`);
  assert.equal(existsSync(join(vault, INDEX)), false);
});

test('embeddingGate returns the binding settings and normalized display when every check passes', (t) => {
  embeddingEnv(t, 'https://embed.example.test/');
  const cwd = boundRepo('unused', { url: 'https://EMBED.EXAMPLE.TEST:443', model: 'fixture', chunk: 32, overlap: 4 });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  let gate;
  try {
    gate = embeddingGate('embed', { cwd, 'ack-data-egress': true });
  } finally {
    stderr.mock.restore();
  }
  assert.deepEqual(gate, {
    cfg: { url: 'https://EMBED.EXAMPLE.TEST:443', model: 'fixture', chunk: 32, overlap: 4 },
    display: 'https://embed.example.test/',
  });
  assert.deepEqual(stderr.mock.calls, []);
});

export const normalisedEndpoints = [
  ['uppercase host and default port', 'https://EMBED.EXAMPLE.TEST:443', HTTPS_ENDPOINT],
  ['tab in host', 'https://em\tbed.example.test/', HTTPS_ENDPOINT],
  ['non-ASCII host', 'https://m\u00fcnich.example.test/', 'https://xn--mnich-kva.example.test/'],
  ['controls and Unicode in path', `${HTTPS_ENDPOINT}a\u007f\u202e\ud800\u2028\u2029`, `${HTTPS_ENDPOINT}a%7F%E2%80%AE%EF%BF%BD%E2%80%A8%E2%80%A9`],
];

test('embed prints the normalised address in refusals and before fetching', async (t) => {
  for (const [label, address, url] of normalisedEndpoints) await t.test(label, async (t) => {
    embeddingEnv(t, '');
    const vault = freshVault();
    const args = { vault, cwd: boundRepo(vault, { url: address }) };
    delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
    assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, args), 'embed', `set RESEARCH_VAULT_ALLOW_NETWORK=1 to send text to ${url}`);
    process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
    assertEmbeddingRefusal(await recordEmbeddingRun(embedRun, { ...args, 'ack-data-egress': false }), 'embed', `--ack-data-egress is required (the text leaves this process for ${url})`);
    const refused = await recordEmbeddingRun(embedRun, args);
    assertEmbeddingRefusal(refused, 'embed', `set RESEARCH_VAULT_EMBED_URL to ${url} to allow this embedding endpoint`);
    process.env.RESEARCH_VAULT_EMBED_URL = refused.stderr.match(/ to (\S+) to allow this embedding endpoint\n$/)[1];
    const allowed = await recordEmbeddingRun(embedRun, args);
    assert.equal(allowed.status, 0, allowed.stderr);
    const { rows } = readIndex(vault);
    assert.equal(allowed.stderr, `embed: sending ${rows.length} windows of ${new Set(rows.map(r => r.id)).size} entries to ${url}\n`);
    assert.ok(allowed.calls.length > 0);
    assert.ok(allowed.calls.every(call => call.url === url && call.stderr === allowed.stderr));
  });
});

const replyText = 'fixture reply text\u001b\nsecond line';
export const refusedEmbeddingReplies = [
  ['HTTP error', () => new Response(replyText, { status: 503 }), 'embedding endpoint 503'],
  ['invalid HTTP status', () => ({ ok: false, status: replyText }), 'embedding endpoint request failed'],
  ['invalid JSON', () => new Response(replyText), 'embedding endpoint returned invalid JSON'],
  ['missing vector list', () => Response.json({ detail: replyText }), count => `embedding endpoint returned no vectors for ${count} texts`],
  ['wrong vector count', () => Response.json({ embeddings: [], detail: replyText }), count => `embedding endpoint returned 0 vectors for ${count} texts`],
  ['non-array vector list', () => Response.json({ embeddings: { length: replyText } }), count => `embedding endpoint returned no vectors for ${count} texts`],
  ['invalid vector', count => Response.json({ data: Array.from({ length: count }, () => ({ embedding: replyText })) }), 'embedding endpoint returned an invalid vector'],
];

export function assertEmbeddingReplyRefusal(result, name, reason) {
  assert.equal(result.calls.length, 1);
  const [call] = result.calls;
  const count = JSON.parse(call.init.body).input.length;
  const message = typeof reason === 'function' ? reason(count) : reason;
  assert.equal(result.stderr, `${call.stderr}${name} refused: ${message}\n`);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
}

test('embed refuses unusable replies with one fixed error line and no index', async (t) => {
  embeddingEnv(t, HTTPS_ENDPOINT);
  for (const [label, reply, reason] of refusedEmbeddingReplies) await t.test(label, async () => {
    const vault = freshVault();
    const cwd = boundRepo(vault, { url: HTTPS_ENDPOINT });
    const fetch = async (_url, init) => reply(JSON.parse(init.body).input.length);
    assertEmbeddingReplyRefusal(await recordEmbeddingRun(embedRun, { vault, cwd, fetch }), 'embed', reason);
    assert.equal(existsSync(join(vault, INDEX)), false);
  });
});

test('embed refuses a rejected redirect without printing its location or writing an index', async (t) => {
  embeddingEnv(t, HTTPS_ENDPOINT);
  const vault = freshVault();
  const result = await recordEmbeddingRun(embedRun, { vault, cwd: boundRepo(vault, { url: HTTPS_ENDPOINT }), fetch: async () => {
    throw new Error('redirect to https://redirect.example.test/');
  } });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].init.redirect, 'error');
  assert.equal(result.stderr, `${result.calls[0].stderr}embed refused: embedding endpoint request failed\n`);
  assert.equal(existsSync(join(vault, INDEX)), false);
});

test('CLI embed refuses an endpoint without URL approval', () => {
  // The vault is empty, so this fixture cannot reach fetch even if the refusal is absent.
  const vault = mkdtempSync(join(tmpdir(), 'rv-empty-embed-'));
  const cwd = boundRepo(vault, { url: HTTPS_ENDPOINT });
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'embed', '--vault', vault, '--ack-data-egress'], {
    cwd, env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1' }), encoding: 'utf8',
  });
  assert.equal(result.stderr, `embed refused: set RESEARCH_VAULT_EMBED_URL to ${HTTPS_ENDPOINT} to allow this embedding endpoint\n`);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(join(vault, INDEX)), false);
});

test('CLI embed refuses an unapproved address before resolving the bound vault', () => {
  const cwd = boundRepo('missing\0vault', { url: HTTPS_ENDPOINT });
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const run = approved => spawnSync(process.execPath, [cli, 'embed', '--ack-data-egress'], {
    cwd, env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: approved }), encoding: 'utf8',
  });
  const refused = run();
  assert.equal(refused.stderr, `embed refused: set RESEARCH_VAULT_EMBED_URL to ${HTTPS_ENDPOINT} to allow this embedding endpoint\n`);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  const approved = run(HTTPS_ENDPOINT);
  assert.equal(approved.status, 2, approved.stderr);
  assert.match(approved.stderr, /vault that could not be resolved/);
});

// SECURITY.md, Embedding endpoint, "What leaves the machine": embed sends the windows in batches of 64, one POST per
// batch, as { input, model }, and nothing else. A loopback stub endpoint records each request; 130 one-window
// entries make three batches. The CLI runs as a child process (the stub serves from this one). The inputs sent, in
// order, are the index's text fields; each request carries the header names of a bare fetch POST of JSON to the same
// stub. The vault's files are compared, by path and bytes, before and after.
test('embed POSTs 130 windows as batches of 64, 64 and 2 to the endpoint path, { input, model } only, and changes no entry', { timeout: 60000 }, async (t) => {
  const vault = tmpVault('rv-embed-batches-');
  for (let i = 0; i < 130; i++) put(vault, 'source', `2026-01-01-e${String(i).padStart(3, '0')}`, { source_type: 'article', source_url: `https://example.org/${i}` });
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: parsed.input.map(() => ({ embedding: [1, 0] })) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/v1/embeddings`;
  const files = () => readdirSync(vault, { recursive: true }).sort().map((f) => [f, statSync(join(vault, f)).isFile() ? readFileSync(join(vault, f)).toString('base64') : 'dir']);
  const before = files();
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, 'embed', '--vault', vault, '--ack-data-egress'], {
    cwd: boundRepo(vault, { url, model: 'fake' }), timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: url }),
  });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.resume();
  const [status] = await once(child, 'exit');
  assert.equal(status, 0, stderr);
  const sent = requests.splice(0);
  const bare = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: ['x'], model: 'fake' }), signal: AbortSignal.timeout(5000) });
  await bare.text();
  const names = (r) => Object.keys(r.headers).filter((k) => k !== 'content-length').sort();
  const bareNames = names(requests[0]);
  console.log(`requests: ${JSON.stringify(sent.map((r) => [r.method, r.url, r.body.input.length]))}; bare fetch headers: ${bareNames}`);
  assert.deepEqual(sent.map((r) => [r.method, r.url, r.body.input.length]), [['POST', '/v1/embeddings', 64], ['POST', '/v1/embeddings', 64], ['POST', '/v1/embeddings', 2]]);
  for (const r of sent) {
    assert.deepEqual(Object.keys(r.body), ['input', 'model']);
    assert.equal(r.body.model, 'fake');
    assert.equal(r.headers['content-type'], 'application/json');
    assert.deepEqual(names(r), bareNames, 'the header names of a bare fetch, nothing added');
  }
  const indexed = readFileSync(join(vault, INDEX), 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l).text);
  assert.equal(indexed.length, 130);
  assert.deepEqual(sent.flatMap((r) => r.body.input), indexed, 'the inputs sent, in order, are the index texts');
  assert.equal(new Set(indexed).size, 130, 'each window sent once');
  const after = new Map(files());
  const changed = [...new Set([...before.map(([f]) => f), ...after.keys()])].filter((f) => new Map(before).get(f) !== after.get(f)).sort();
  assert.deepEqual(changed, ['_index', INDEX], 'only the index is written');
});

test('S-35: the default embedding deadline is 120000 ms', () => {
  assert.equal(EMBEDDING_TIMEOUT_MS, 120000);
});

test('S-35: the default embedding byte limit is 67108864', () => {
  assert.equal(EMBEDDING_MAX_BYTES, 67108864);
});

test('S-35: the deadline aborts even a fetch that never answers or observes the signal', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let signal;
  const fetch = (_url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  };
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, timeoutMs: 35 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint timed out after 0.035 s',
  });
  assert.equal(signal.aborted, true);
});

test('S-35: an HTTP 500 response that settles after the deadline is refused as a timeout', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let now = 0, read = false, cancelled = false, signal;
  t.mock.method(performance, 'now', () => now);
  const stream = new ReadableStream({
    pull(controller) { read = true; controller.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const response = new Response(stream, { status: 500 });
  const fetch = async (_url, init) => {
    signal = init.signal;
    now = 5001;
    return response;
  };
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, timeoutMs: 5000 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint timed out after 5 s',
  });
  assert.equal(signal.aborted, true);
  assert.equal(read, false);
  assert.equal(cancelled, true);
});

test('S-35: a body decoded after the deadline is refused as a timeout', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let now = 0, signal;
  t.mock.method(performance, 'now', () => now);
  const response = new Response('{"embeddings":[[1]]}');
  const decode = TextDecoder.prototype.decode;
  t.mock.method(TextDecoder.prototype, 'decode', function (bytes) {
    const text = decode.call(this, bytes);
    now = 5001;
    return text;
  });
  const fetch = async (_url, init) => {
    signal = init.signal;
    return response;
  };
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, timeoutMs: 5000 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint timed out after 5 s',
  });
  assert.equal(signal.aborted, true);
  assert.equal(response.body.locked, false);
});

test('S-35: the deadline cancels a response body that never ends', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('{')); },
    cancel() { cancelled = true; },
  });
  const fetch = async () => new Response(stream);
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, timeoutMs: 35 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint timed out after 0.035 s',
  });
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test('S-35: the deadline cancels immediately available chunks before the timer runs', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let now = 0, reads = 0, cancelled = false, signal;
  t.mock.method(performance, 'now', () => now);
  const chunks = ['{"embeddings":', '[[1]]}'].map(chunk => Buffer.from(chunk));
  const stream = new ReadableStream({
    pull(controller) {
      // Both reads are ready in the same turn. Advance only the monotonic clock.
      const chunk = chunks[reads++];
      if (chunk) {
        now += 13;
        controller.enqueue(chunk);
      } else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetch = async (_url, init) => {
    signal = init.signal;
    return new Response(stream);
  };
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, timeoutMs: 25 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint timed out after 0.025 s',
  });
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
  assert.equal(signal.aborted, true);
  assert.equal(stream.locked, false);
});

test('S-35: a connection reset partway through the body is a request failure', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let reads = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (++reads === 1) controller.enqueue(Buffer.from('{"embeddings":'));
      else controller.error(new Error('fixture connection reset'));
    },
  }, { highWaterMark: 0 });
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch: async () => new Response(stream) }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint request failed',
  });
  assert.equal(reads, 2);
  assert.equal(stream.locked, false);
});

test('S-35: a body one byte over the limit is refused and cancelled without another read', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  const chunks = [Buffer.from('{"embeddings":[[1]]}'.padEnd(32)), Buffer.from(' ')];
  let reads = 0, cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      const chunk = chunks[reads++];
      if (chunk) controller.enqueue(chunk); else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetch = async () => new Response(stream);
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, maxBytes: 32 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint response is larger than 0.000030517578125 MiB',
  });
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
});

test('S-35: a body of exactly the byte limit is read', async t => {
  embeddingEnv(t);
  const body = '\uFEFF{"embeddings":[[1]]}'.padEnd(30);
  const fetch = async () => new Response(body);
  assert.deepEqual(await embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, maxBytes: 32 }), [[1]]);
});

test('S-35: a Content-Length above the byte limit cancels the body before reading it', { timeout: 1000 }, async t => {
  embeddingEnv(t);
  let read = false, cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { read = true; controller.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetch = async () => new Response(stream, { headers: { 'content-length': '33' } });
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch, maxBytes: 32 }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint response is larger than 0.000030517578125 MiB',
  });
  assert.equal(read, false);
  assert.equal(cancelled, true);
});

test('S-35: a successful status without a readable body is a request failure', async t => {
  embeddingEnv(t);
  const fetch = async () => new Response(null);
  await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, ['zig'], { fetch }), {
    code: 'EMBEDDING_REQUEST_FAILED', message: 'embedding endpoint request failed',
  });
});

for (const [label, texts, body, message = 'embedding endpoint returned an invalid vector'] of [
  ['an empty vector', ['zig'], '{"embeddings":[[]]}'],
  ['vectors with mixed lengths in one response', ['zig', 'zag'], '{"embeddings":[[1],[1,2]]}'],
  ['a NaN token in a vector', ['zig'], '{"embeddings":[[NaN]]}', 'embedding endpoint returned invalid JSON'],
  ['an exponent that decodes to Infinity in a vector', ['zig'], '{"embeddings":[[1e999]]}'],
  ['a numeric string in a vector', ['zig'], '{"embeddings":[["1"]]}'],
  ['null in a vector', ['zig'], '{"embeddings":[[null]]}'],
]) {
  test(`S-35: embedTexts refuses ${label}`, async t => {
    embeddingEnv(t);
    const fetch = async () => new Response(body);
    await assert.rejects(embedTexts({ url: LOOPBACK_ENDPOINT }, texts, { fetch }), {
      code: 'EMBEDDING_REQUEST_FAILED', message,
    });
  });
}

test('R-38: cosine keeps the score of equal-length nonzero vectors', () => {
  assert.equal(cosine([3, 4], [0, 2]), 0.8);
});

test('R-38: cosine keeps the zero score for an equal-length zero vector', () => {
  assert.equal(cosine([0, 0], [1, 2]), 0);
});

test('R-38: cosine throws for unequal lengths', () => {
  assert.throws(() => cosine([1], [1, 2]), { name: 'Error', message: 'cosine: vectors differ in length' });
});

const storedHeader = { url: LOOPBACK_ENDPOINT, model: 'fake', dimensions: 2 };
const storedRow = { id: 'hostile-marker', chunk: { index: 0, start: 0, end: 1, total: 1 }, vector: [1, 2] };

for (const [label, lines] of [
  ['a non-object header', ['hostile-marker']],
  ['an array in the header URL', [{ ...storedHeader, url: [LOOPBACK_ENDPOINT] }]],
  ['a number in the header model', [{ ...storedHeader, model: 1 }]],
  ['a negative dimension count', [{ ...storedHeader, url: 'https://hostile-marker.test/', dimensions: -1 }]],
  ['a fractional dimension count', [{ ...storedHeader, url: 'https://hostile-marker.test/', dimensions: 1.5 }]],
  ['a numeric string in the header dimensions', [{ ...storedHeader, dimensions: '2' }]],
  ['a null row', [storedHeader, storedRow, null]],
  ['a numeric row id', [storedHeader, storedRow, { ...storedRow, id: 1 }]],
  ['a row with a nonnumeric chunk index', [storedHeader, { ...storedRow, chunk: { ...storedRow.chunk, index: 'hostile-marker' } }]],
  ['a row with chunk end "x"', [storedHeader, { ...storedRow, chunk: { ...storedRow.chunk, end: 'x' } }]],
  ['a row with chunk total -1', [storedHeader, { ...storedRow, chunk: { ...storedRow.chunk, total: -1 } }]],
  ['a row with a vector object instead of an array', [storedHeader, { ...storedRow, vector: { 0: 1, 1: 2, length: 2 } }]],
  ['a row with a mismatched vector length', [storedHeader, { ...storedRow, vector: [1] }]],
  ['a row with a string in a vector', [storedHeader, { ...storedRow, vector: [1, 'hostile-marker'] }]],
  ['a line of invalid JSON', [storedHeader, storedRow, undefined]],
]) {
  test(`S-35: readIndex refuses ${label} without printing or changing index content`, t => {
    const vault = mkdtempSync(join(tmpdir(), 'rv-invalid-embedding-index-'));
    t.after(() => rmSync(vault, { recursive: true, force: true }));
    const path = join(vault, INDEX);
    mkdirSync(join(vault, '_index'));
    const bytes = Buffer.from(lines.map(line => line === undefined ? 'hostile-marker' : JSON.stringify(line)).join('\n') + '\n');
    writeFileSync(path, bytes);
    try {
      assert.throws(() => readIndex(vault), error => {
        assert.equal(error.code, 'EMBEDDING_INDEX_INVALID');
        assert.equal(error.code, EMBEDDING_INDEX_INVALID);
        assert.equal(error.message, 'embedding index is not usable; run embed again');
        assert.equal(error.message.includes('hostile-marker'), false);
        return true;
      });
    } finally {
      assert.deepEqual(readFileSync(path), bytes);
    }
  });
}

test('S-35: readIndex returns a valid header-only index', t => {
  const vault = mkdtempSync(join(tmpdir(), 'rv-empty-embedding-index-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, '_index'));
  writeFileSync(join(vault, INDEX), '{"url":"https://embed.example.test/","model":null,"dimensions":0}\n');
  assert.deepEqual(readIndex(vault), { header: { url: 'https://embed.example.test/', model: null, dimensions: 0 }, rows: [] });
});

test('readIndex accepts CRLF separators and skips a blank line', t => {
  const vault = mkdtempSync(join(tmpdir(), 'rv-crlf-embedding-index-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, '_index'));
  writeFileSync(join(vault, INDEX), `${JSON.stringify(storedHeader)}\r\n\r\n${JSON.stringify(storedRow)}\r\n`);
  assert.deepEqual(readIndex(vault), { header: storedHeader, rows: [storedRow] });
});

function batchFixture(t) {
  embeddingEnv(t);
  const vault = tmpVault('rv-embed-batch-fixture-');
  const cwd = boundRepo(vault);
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (let i = 0; i < 65; i++) put(vault, 'source', `2026-01-01-e${i}`, { source_type: 'article', source_url: `https://example.org/${i}` });
  const bytes = Buffer.from(JSON.stringify(storedHeader) + '\n' + JSON.stringify(storedRow) + '\n');
  mkdirSync(join(vault, '_index'));
  writeFileSync(join(vault, INDEX), bytes);
  return { vault, cwd, bytes };
}

test('R-38: embed refuses mixed dimensions across batches and preserves the previous index', { timeout: 5000 }, async t => {
  const { vault, cwd, bytes } = batchFixture(t);
  const sizes = [], stderr = [];
  t.mock.method(process.stderr, 'write', line => { stderr.push(line); return true; });
  const fetch = async (_url, init) => {
    const { input } = JSON.parse(init.body);
    sizes.push(input.length);
    return Response.json({ embeddings: input.map(() => sizes.length === 1 ? [1, 2] : [1]) });
  };
  try {
    assert.equal(await embedRun({ vault, cwd, 'ack-data-egress': true, fetch }), 1);
    assert.deepEqual(sizes, [64, 1]);
    assert.equal(stderr.at(-1), 'embed refused: embedding endpoint returned an invalid vector\n');
  } finally {
    assert.deepEqual(readFileSync(join(vault, INDEX)), bytes);
    assert.deepEqual(readdirSync(join(vault, '_index')), ['embeddings.jsonl']);
  }
});

test('S-35: a second-batch request failure preserves the previous index with no temporary file', { timeout: 5000 }, async t => {
  const { vault, cwd, bytes } = batchFixture(t);
  const sizes = [], stderr = [];
  t.mock.method(process.stderr, 'write', line => { stderr.push(line); return true; });
  const fetch = async (_url, init) => {
    const { input } = JSON.parse(init.body);
    sizes.push(input.length);
    if (sizes.length === 2) throw new Error('fixture request failure');
    return Response.json({ embeddings: input.map(() => [1, 2]) });
  };
  try {
    assert.equal(await embedRun({ vault, cwd, 'ack-data-egress': true, fetch }), 1);
    assert.deepEqual(sizes, [64, 1]);
    assert.equal(stderr.at(-1), 'embed refused: embedding endpoint request failed\n');
  } finally {
    assert.deepEqual(readFileSync(join(vault, INDEX)), bytes);
    assert.deepEqual(readdirSync(join(vault, '_index')), ['embeddings.jsonl']);
  }
});

test('R-38: a successful embed records the vectors’ dimension count in the index', { timeout: 5000 }, async t => {
  const { vault, cwd } = batchFixture(t);
  const fetch = async (_url, init) => Response.json({ embeddings: JSON.parse(init.body).input.map(() => [1, 2, 3, 4]) });
  assert.equal(await embedRun({ vault, cwd, 'ack-data-egress': true, fetch }), 0);
  const { header, rows } = readIndex(vault);
  assert.equal(header.dimensions, 4);
  assert.deepEqual([...new Set(rows.map(row => row.vector.length))], [4]);
});

test('R-40: embed records its single clock read in built', async t => {
  embeddingEnv(t);
  const vault = tmpVault('rv-embed-clock-');
  const cwd = boundRepo(vault);
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-clock', { source_type: 'article', source_url: 'https://example.org/clock' });
  const response = Response.json({ embeddings: [[1]] });
  const RealDate = globalThis.Date;
  const start = RealDate.parse('2026-01-01T00:00:00.000Z');
  let reads = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [start + reads++ * 86_400_000]));
    }
  };
  try {
    await embedRun({ vault, cwd, 'ack-data-egress': true, fetch: async () => response });
  } finally {
    globalThis.Date = RealDate;
  }
  assert.equal(readIndex(vault).header.built, '2026-01-01T00:00:00.000Z');
  assert.equal(reads, 1);
});

test('embed propagates an unmarked error without reporting a refusal or creating an index', { timeout: 5000 }, t => {
  const vault = tmpVault('rv-embed-unmarked-error-');
  const cwd = boundRepo(vault);
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-error', { source_type: 'article', source_url: 'https://example.org/error' });
  const command = new URL('../bin/commands/embed.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { run } from ${JSON.stringify(command)};
    const vault = process.argv[1];
    const fetch = async () => ({
      ok: true,
      body: new ReadableStream(),
      headers: { get() { throw new Error('boom'); } },
    });
    await assert.rejects(run({ vault, 'ack-data-egress': true, fetch }), { message: 'boom' });
  `, vault], {
    cwd, env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: LOOPBACK_ENDPOINT }),
    encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'], timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /^embed refused:/m);
  assert.equal(existsSync(join(vault, '_index')), false);
});

test('embed preserves the previous index when the index directory cannot accept the write', { timeout: 5000 }, async t => {
  if (process.geteuid === undefined || process.geteuid() === 0) {
    t.skip('requires POSIX directory permissions enforced for a non-root user');
    return;
  }
  const { vault, cwd, bytes } = batchFixture(t);
  const dir = join(vault, '_index');
  const mode = statSync(dir).mode & 0o7777;
  const calls = [];
  let failure;
  chmodSync(dir, mode & ~0o222);
  try {
    await embedRun({ vault, cwd, 'ack-data-egress': true, fetch: fakeFetch(calls) });
  } catch (error) {
    failure = error;
  } finally {
    chmodSync(dir, mode);
  }
  assert.deepEqual(readFileSync(join(vault, INDEX)), bytes);
  assert.deepEqual(readdirSync(dir), ['embeddings.jsonl']);
  assert.equal(calls.length, 2);
  assert.equal(failure?.code, 'EACCES');
});

test('embed preserves a symlink to an index inside the vault and writes the new index bytes to its target', { timeout: 5000 }, async t => {
  embeddingEnv(t);
  const vault = tmpVault('rv-embed-inside-link-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const path = join(vault, INDEX);
  const target = join(vault, 'linked-index.jsonl');
  mkdirSync(join(vault, '_index'));
  writeFileSync(target, 'old index bytes\n');
  try {
    symlinkSync(target, path, 'file');
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip('File symlink unavailable (' + err.code + ')');
    return;
  }
  const cwd = boundRepo(vault);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-linked', { source_type: 'article', source_url: 'https://example.org/linked' }, 'zig\n');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00.000Z') });
  const fetch = async () => new Response('{"data":[{"embedding":[1]}]}');
  assert.equal(await embedRun({ vault, cwd, 'ack-data-egress': true, fetch }), 0);
  assert.deepEqual({ symlink: lstatSync(path).isSymbolicLink(), bytes: readFileSync(target, 'utf8') }, {
    symlink: true,
    bytes: '{"url":"http://127.0.0.1:1/v1/embeddings","model":"fake","dimensions":1,"chunk":800,"overlap":100,"built":"2026-01-01T00:00:00.000Z"}\n'
      + '{"id":"2026-01-01-linked","chunk":{"index":0,"start":0,"end":4,"total":1},"text":"zig\\n","vector":[1]}\n',
  });
});

test('embed refuses an array-like response vector with the invalid-vector line and writes no index', { timeout: 5000 }, async t => {
  embeddingEnv(t);
  const vault = tmpVault('rv-embed-array-like-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const cwd = boundRepo(vault);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-array-like', { source_type: 'article', source_url: 'https://example.org/array-like' });
  const stderr = [];
  t.mock.method(process.stderr, 'write', line => { stderr.push(line); return true; });
  const fetch = async () => new Response('{"data":[{"embedding":{"0":1,"length":1}}]}');
  const status = await embedRun({ vault, cwd, 'ack-data-egress': true, fetch });
  assert.deepEqual({ status, refusal: stderr.at(-1), indexWritten: existsSync(join(vault, '_index')) }, {
    status: 1, refusal: 'embed refused: embedding endpoint returned an invalid vector\n', indexWritten: false,
  });
});

test('embed warns before its first simulated request and names at most five eligible entries', async t => {
  const vault = tmpVault();
  const cwd = boundRepo(vault);
  t.after(() => {
    rmSync(vault, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  embeddingEnv(t);
  const token = 'ghp_' + 'x'.repeat(36);
  for (const suffix of ['a', 'b', 'c', 'd', 'e', 'f']) {
    put(vault, 'note', `2026-01-01-token-${suffix}`, {}, token);
  }
  const result = await recordEmbeddingRun(embedRun, { cwd, vault });
  assert.equal(result.status, 0, result.stderr);
  const [first] = result.calls;
  assert.equal(first.stderr.split('\n')[0], 'embed: 6 entries look as if a secret stands in it: 2026-01-01-token-a, 2026-01-01-token-b, 2026-01-01-token-c, 2026-01-01-token-d, 2026-01-01-token-e and 1 more; research-vault lint --check names the line');
  assert.equal((result.stdout + result.stderr).includes(token), false);
  assert.equal(JSON.parse(first.init.body).input.includes(token), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, cpSync, readFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, testEnv, lintAndReport, captureCommandOutput, tmpVault, vaultSnapshot } from './helpers.mjs';
import { refreshVault, run } from '../bin/commands/refresh.ts';
import { fetchSource } from '../bin/lib/fetchsource.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { writeEntry } from '../bin/lib/fsutil.ts';
import { loadSchema, fieldOrder } from '../bin/lib/schema.ts';

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  return dir;
}

function sourceTarget(dir) {
  const e = buildManifest(dir).entries.find(x => x.type === 'source' && x.source_url);
  return e;
}

// Hand-write a stale (fast volatility, last verified 2026-01-01) source directly to
// disk, mirroring the handWrite helper used in lint.test.mjs/capture.test.mjs.
function handWriteStaleSource(dir, id, sourceUrl, extra = {}) {
  const schema = loadSchema(REPO_ROOT);
  const data = {
    title: id, type: 'source', created: '2026-01-01',
    domain: ['software-engineering'], stage: schema.taxonomy.stage_by_folder.sources.default,
    topics: ['x'], status: 'active', related: [], volatility: 'fast',
    source_type: 'article', source_url: sourceUrl,
    verifications: [{ date: '2026-01-01', by_type: 'agent', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
    ...extra,
  };
  mkdirSync(join(dir, 'sources'), { recursive: true });
  writeEntry(join(dir, 'sources', `${id}.md`), data, `# ${id}\n`, fieldOrder(schema, 'source'));
}

test('refresh --id directs an unlabelled MCP source back to its server without fetching', async t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = '2026-01-01-item';
  handWriteStaleSource(vault, id, 'https://example.test/item', { captured_via: 'mcp:messages' });
  const before = vaultSnapshot(vault);
  const output = captureCommandOutput(t);
  const previous = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
    else process.env.RESEARCH_VAULT_ALLOW_NETWORK = previous;
  });
  const fetch = t.mock.fn(async () => ({ status: 200, hash: 'sha256:login' }));
  assert.equal(await run({ vault, id, json: true, fetch }), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(output.stdout), [{ id, result: 'unreachable', detail: 'read through the MCP server messages; read it there and run verify' }]);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('matching hash -> confirmed', async () => {
  const dir = freshVault();
  const e = sourceTarget(dir);
  const fetch = async () => ({ status: 200, hash: e.content_hash });
  const [r] = await refreshVault(dir, { targets: [e], fetch });
  assert.equal(r.result, 'confirmed');
});

test('differing hash -> changed', async () => {
  const dir = freshVault();
  const e = sourceTarget(dir);
  const fetch = async () => ({ status: 200, hash: 'sha256:deadbeef' });
  const [r] = await refreshVault(dir, { targets: [e], fetch });
  assert.equal(r.result, 'changed');
});

test('thrown fetch -> unreachable', async () => {
  const dir = freshVault();
  const e = sourceTarget(dir);
  const fetch = async () => { throw new Error('boom'); };
  const [r] = await refreshVault(dir, { targets: [e], fetch });
  assert.equal(r.result, 'unreachable');
});

test('refreshVault keeps a thrown object message and a thrown string has undefined detail', async (t) => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = '2026-01-01-a';
  const throwString = async () => { throw 'boom'; };
  assert.deepEqual(await refreshVault(dir, { id, fetch: throwString }), [
    { id: '2026-01-01-a', result: 'unreachable', detail: undefined },
  ]);
  const throwObject = async () => { throw { message: 'boom' }; };
  assert.deepEqual(await refreshVault(dir, { id, fetch: throwObject }), [
    { id: '2026-01-01-a', result: 'unreachable', detail: 'boom' },
  ]);
});

test('refreshVault rejects a malformed blocklist before fetching a target', async (t) => {
  const dir = freshVault();
  const e = sourceTarget(dir);
  mkdirSync(join(dir, 'meta'), { recursive: true });
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), '[');
  const path = join(dir, 'sources', `${e.id}.md`);
  const files = readdirSync(dir, { recursive: true }).sort();
  const bytes = readFileSync(path);
  const fetch = t.mock.fn(async () => ({ status: 200, hash: e.content_hash }));

  await assert.rejects(refreshVault(dir, { targets: [e], fetch }), {
    message: 'invalid meta/source-blocklist.json: not valid JSON',
  });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), files);
  assert.deepEqual(readFileSync(path), bytes);
});

test('redirect to a private IP is rejected by fetchSource', async () => {
  // First response: 302 to a host that resolves to a private IP.
  // lookup returns public for the first host, private for the redirect target.
  const lookup = async (host) => host === 'start.example'
    ? [{ address: '8.8.8.8', family: 4 }]
    : [{ address: '10.0.0.1', family: 4 }];
  let call = 0;
  const request = (opts, cb) => {
    call++;
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = new EventEmitter();
    res.statusCode = 302;
    res.headers = { location: 'https://evil.example/x' };
    res.resume = () => {};
    process.nextTick(() => cb(res));
    return req;
  };
  await assert.rejects(
    () => fetchSource('https://start.example/a', { checkUrl: null, request, lookup }),
    /private|non-public|address/i,
  );
  assert.equal(call, 1, 'must not issue the request to the private redirect target');
});

test('a refresh run leaves the vault byte-identical and lint-clean', async () => {
  const dir = freshVault();
  // establish a baseline manifest (fresh fixture copy has none)
  lintAndReport(dir, { check: false });
  const srcPath = join(dir, 'sources', '2026-01-01-a.md');
  const before = readFileSync(srcPath);

  const e = sourceTarget(dir);
  const fetch = async () => ({ status: 200, hash: 'sha256:deadbeef' });
  await refreshVault(dir, { targets: [e], fetch });

  const after = readFileSync(srcPath);
  assert.ok(before.equals(after), 'source entry must be byte-identical after refresh');
  const { violations } = lintAndReport(dir, { check: true });
  assert.equal(violations.length, 0, 'vault must be unchanged/lint-clean: ' + JSON.stringify(violations));
});

test('run() refuses without RESEARCH_VAULT_ALLOW_NETWORK and never fetches', async () => {
  const dir = freshVault();
  lintAndReport(dir, { check: false });
  const prev = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  let fetched = false;
  const origWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const code = await run({ vault: dir, fetch: () => { fetched = true; } });
    assert.equal(code, 1);
    assert.equal(fetched, false);
  } finally {
    process.stderr.write = origWrite;
    if (prev !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = prev;
  }
});

test('dry-run excludes cli:// probe sources (tool-probe, re-derived locally) but keeps stale https sources', async () => {
  const dir = freshVault();
  handWriteStaleSource(dir, '2020-01-01-probe', 'cli://vcluster/create-help', {
    source_type: 'tool-output', authority_basis: 'tool-output',
    subject: { name: 'vcluster', version: '0.20.0' },
    verifications: [{ date: '2026-01-01', by_type: 'agent', by_id: 'vcluster-cli', method: 'tool-probe', result: 'confirmed', notes: '' }],
  });
  // A stale https source alongside it: proves the guard filters by scheme rather
  // than accidentally excluding every source.
  handWriteStaleSource(dir, '2020-01-02-web', 'https://example.com/stale-web');
  lintAndReport(dir, { check: false });

  const prev = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  const lines = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    // Both hand-written sources have volatility fast (refresh_after_days 90) and
    // last_verified 2026-01-01, well past today's date, so both are stale; the probe
    // source would be a gather() candidate but for the scheme guard under test.
    const code = await run({ vault: dir, 'dry-run': true });
    assert.equal(code, 0);
  } finally {
    process.stdout.write = origWrite;
    if (prev !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = prev;
    else delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  }
  const output = lines.join('');
  assert.ok(!output.includes('cli://vcluster/create-help'), 'cli:// probe source must not be a would-fetch candidate:\n' + output);
  assert.ok(output.includes('would-fetch  2020-01-02-web  https://example.com/stale-web'),
    'stale https source must still be a would-fetch candidate:\n' + output);
});

test('refresh reports storedBody on changed results only, and --json prints the objects (spec 27 D1)', async () => {
  const dir = freshVault();
  const row = () => buildManifest(dir).entries.find(e => e.id === '2026-01-01-a');
  const changed = async () => ({ status: 200, hash: 'sha256:deadbeef' });
  let [r] = await refreshVault(dir, { targets: [row()], fetch: changed });
  assert.deepEqual(r, { id: '2026-01-01-a', result: 'changed', detail: 'run verify', storedBody: false });
  const schema = loadSchema(REPO_ROOT);
  const { readEntry } = await import('../bin/lib/fsutil.ts');
  const srcPath = join(dir, 'sources', '2026-01-01-a.md');
  const e = readEntry(srcPath);
  writeEntry(srcPath, e.data, '# A\n\nA paragraph of stored prose.\n', fieldOrder(schema, 'source'));
  [r] = await refreshVault(dir, { targets: [row()], fetch: changed });
  assert.equal(r.storedBody, true);
  [r] = await refreshVault(dir, { targets: [row()], fetch: async () => ({ status: 200, hash: row().content_hash }) });
  assert.deepEqual(r, { id: '2026-01-01-a', result: 'confirmed' });
  const prev = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  const out = [];
  const so = process.stdout.write; process.stdout.write = c => { out.push(String(c)); return true; };
  try {
    assert.equal(await run({ vault: dir, id: '2026-01-01-a', json: true, fetch: changed }), 0);
  } finally {
    process.stdout.write = so;
    if (prev === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK; else process.env.RESEARCH_VAULT_ALLOW_NETWORK = prev;
  }
  const parsed = JSON.parse(out.join(''));
  assert.deepEqual(parsed, [{ id: '2026-01-01-a', result: 'changed', detail: 'run verify', storedBody: true }]);
});

test('refresh prints a thrown fetch message on one line and preserves it in JSON', (t) => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `
    import { mock } from 'node:test';
    const [fetchModule, command, vault, format] = process.argv.slice(1);
    mock.module(fetchModule, { namedExports: {
      networkAllowed: () => true,
      fetchSource: async () => { throw new Error('unexpected fetch'); },
    } });
    const { run } = await import(command);
    const fetch = async () => { throw new Error('boom\\nunreachable  forged'); };
    process.exitCode = await run({ vault, id: '2026-01-01-a', json: format === 'json', fetch });
  `;
  const runChild = (format) => spawnSync(process.execPath, [
    '--experimental-test-module-mocks', '--input-type=module', '--eval', script,
    new URL('../bin/lib/fetchsource.ts', import.meta.url).href,
    new URL('../bin/commands/refresh.ts', import.meta.url).href, dir, format,
  ], { cwd: dir, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  const plain = runChild('text');
  assert.equal(plain.stdout, 'unreachable  2026-01-01-a  (boom unreachable forged)\n', plain.stderr);
  const json = runChild('json');
  assert.deepEqual(JSON.parse(json.stdout), [{ id: '2026-01-01-a', result: 'unreachable', detail: 'boom\nunreachable  forged' }]);
});

function refreshOutput(t, id, url, mode, detail = 'offline') {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  handWriteStaleSource(dir, id, url);
  const script = `
    import { mock } from 'node:test';
    const [fetchModule, command, vault, id, mode, detail] = process.argv.slice(1);
    mock.module(fetchModule, { namedExports: {
      networkAllowed: () => true,
      fetchSource: async () => { throw new Error(detail); },
    } });
    const { run } = await import(command);
    process.exitCode = await run({ vault, id, 'dry-run': mode === 'dry-run' });
  `;
  return spawnSync(process.execPath, [
    '--experimental-test-module-mocks', '--input-type=module', '--eval', script,
    new URL('../bin/lib/fetchsource.ts', import.meta.url).href,
    new URL('../bin/commands/refresh.ts', import.meta.url).href, dir, id, mode, detail,
  ], { cwd: dir, env: testEnv(), encoding: 'utf8', timeout: 20000 });
}

test('refresh --dry-run screens the id from a source filename', (t) => {
  const r = refreshOutput(t, '2026-01-01-hi\u200bdden', 'https://example.org/source', 'dry-run');
  assert.equal(r.stdout, 'would-fetch  2026-01-01-hidden  https://example.org/source\n', r.stderr || r.error?.message);
});

test('refresh --dry-run screens a source URL that the manifest keeps verbatim', (t) => {
  const r = refreshOutput(t, '2026-01-01-url', 'https://[bad]/a\u200bb', 'dry-run');
  assert.equal(r.stdout, 'would-fetch  2026-01-01-url  https://[bad]/ab\n', r.stderr || r.error?.message);
});

test('refresh --dry-run prints the whole source URL beyond the default screen limit', (t) => {
  const url = `https://example.org/${'a'.repeat(300)}z`;
  const r = refreshOutput(t, '2026-01-01-url', url, 'dry-run');
  assert.equal(r.stdout, `would-fetch  2026-01-01-url  ${url}\n`, r.stderr || r.error?.message);
});

test('refresh screens the id from a source filename on the result line', (t) => {
  const r = refreshOutput(t, '2026-01-01-hi\u200bdden', 'https://example.org/source', 'result');
  assert.equal(r.stdout, 'unreachable  2026-01-01-hidden  (offline)\n', r.stderr || r.error?.message);
});

test('refresh prints the whole result detail beyond the default screen limit', (t) => {
  const detail = `${'offline '.repeat(40)}end`;
  const r = refreshOutput(t, '2026-01-01-detail', 'https://example.org/source', 'result', detail);
  assert.equal(r.stdout, `unreachable  2026-01-01-detail  (${detail})\n`, r.stderr || r.error?.message);
});

test('refresh dry-run reads the clock once and lists sources stale on the first UTC day', (t) => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  handWriteStaleSource(dir, '2020-01-02-web', 'https://example.com/stale-web', {
    verifications: [{ date: '2025-12-31', by_type: 'agent', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
  });
  handWriteStaleSource(dir, '2026-01-01-boundary', 'https://example.com/boundary');

  const script = `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    const [fetchModule, command, vault] = process.argv.slice(1);
    mock.module(fetchModule, { namedExports: {
      networkAllowed: () => true,
      fetchSource: async () => { throw new Error('unexpected fetch'); },
    } });
    const { run } = await import(command);
    const RealDate = globalThis.Date;
    let reads = 0;
    globalThis.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [RealDate.UTC(2026, 3, 1 + reads++, 23, 59, 59, 999)]));
      }
    };
    let output = '';
    let pending;
    const write = process.stdout.write;
    process.stdout.write = chunk => { output += chunk; return true; };
    try {
      pending = run({ vault, 'dry-run': true });
    } finally {
      process.stdout.write = write;
      globalThis.Date = RealDate;
    }
    assert.equal(await pending, 0);
    assert.equal(output, 'would-fetch  2020-01-02-web  https://example.com/stale-web\\n');
    assert.equal(reads, 1);
  `;
  const child = spawnSync(process.execPath, [
    '--experimental-test-module-mocks', '--input-type=module', '--eval', script,
    new URL('../bin/lib/fetchsource.ts', import.meta.url).href,
    new URL('../bin/commands/refresh.ts', import.meta.url).href, dir,
  ], { cwd: dir, env: testEnv(), stdio: 'inherit', timeout: 20000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
});

test('refreshVault uses the supplied day to fetch a source that only just became stale', async (t) => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  handWriteStaleSource(dir, '2026-01-01-boundary', 'https://example.com/boundary');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-04-01T23:59:59.999Z') });
  const fetch = async () => ({ status: 200, hash: null });
  assert.deepEqual(await refreshVault(dir, { now: '2026-04-02', fetch }), [
    { id: '2026-01-01-boundary', result: 'confirmed' },
  ]);
});

test('refreshVault confirms a matching hash when the HTTP status is missing', async (t) => {
  const dir = freshVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetch = async () => ({ status: undefined, hash: null });
  assert.deepEqual(await refreshVault(dir, { id: '2026-01-01-a', fetch }), [
    { id: '2026-01-01-a', result: 'confirmed' },
  ]);
});
